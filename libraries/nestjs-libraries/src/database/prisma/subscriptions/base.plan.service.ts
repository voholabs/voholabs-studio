import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import Stripe from 'stripe';
import {
  BASE,
  PostAllowanceUsage,
  WalletService,
} from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.service';
import {
  WalletBillingService,
  walletPaymentsEnabled,
} from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.billing.service';
import { walletAlert } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.alert';
import {
  AccessOrganization,
  BASE_PROVIDER,
  BASE_PROVIDERS,
  BASE_WINDOW_PROVIDER,
  canUseApp,
  HOUR_MS,
  cardExemption,
  cardNeededFrom,
  isActiveSubscription,
  isWindowSubscription,
  paywallEnabled,
  paywallPath,
  planStateOf,
  TRIAL_END_LEAD_MS,
  trialMaxChannels,
  trialPostsPerMonth,
  WINDOW_CHECKOUT_OPEN_MS,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';
import { BasePlanRepository } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/base.plan.repository';

// The base plan: the app itself, paid monthly or yearly through Stripe, with a
// Stripe trial for a new workspace. It runs on the wallet's Stripe account
// (same keys, same webhook endpoint) but on a Stripe customer of its own per
// workspace (Organization.baseCustomerId): Stripe keeps one currency per
// customer, and the base plan's currency is not the wallet's. Every number comes from
// BillingSetting (BASE); without them the base plan is not offered. The
// Subscription row is what the access gate reads; this service writes it from
// the Stripe subscription.
//
// One card pays for one workspace: the fingerprint of every card that pays for
// a base subscription is claimed for its workspace (SubscriptionCard), checked
// on every sync. Plus and top-ups live on the wallet's customer and are not
// checked.

const SERVICE = 'studio';
const KIND = 'base';
// Channels on a row that has no channel cap.
const UNCAPPED_CHANNELS = 1000000;
// The provider of a row no base subscription drives (the column's default).
const PLAIN_PROVIDER = 'stripe';


// Stripe statuses of a subscription in good standing (the row is open).
const GOOD_STATUSES = ['trialing', 'active'];
// A payment failed and Stripe is still collecting it: the row is closed, and a
// new card brings it back.
const UNPAID_STATUSES = ['past_due', 'unpaid', 'incomplete'];
// Not ended: a second subscription is never bought on top.
const OPEN_STATUSES = [...GOOD_STATUSES, ...UNPAID_STATUSES];

export type BasePlanInterval = 'month' | 'year';
export type BasePlanRefusal = 'card_in_use' | 'no_card';
const REFUSALS: string[] = ['card_in_use', 'no_card'];

export interface BasePlanOffer {
  currency: string;
  // The whole payment, in the smallest unit of the currency.
  monthly: number;
  yearly: number;
  // Days of the trial a new workspace gets (0: no trial).
  trialDays: number;
  // The caps while the trial runs.
  trialLimits: { channels: number; postsPerMonth: number };
  // Posts the paid plan includes each month on the channels charged per post
  // (`providers`, e.g. x), and how many of them may carry a link. Past them
  // each post is paid from the wallet. Null when no channel is charged per
  // post.
  includedPosts: {
    providers: string[];
    postsPerMonth: number;
    linkPostsPerMonth: number;
  } | null;
}

export interface BasePlanSubscriptionState {
  status: string;
  interval: BasePlanInterval | null;
  nextChargeAt: string | null;
  // Set when the subscription will not renew: access ends then.
  cancelsAt: string | null;
  paymentFailed: boolean;
}

export interface BasePlanState {
  state: ReturnType<typeof planStateOf>;
  blocked: boolean;
  // The end of the trial, or of a window (with or without a card).
  endsAt: string | null;
  offer: BasePlanOffer | null;
  trialEligible: boolean;
  subscription: BasePlanSubscriptionState | null;
  refused: BasePlanRefusal | null;
  // A free window whose subscription is set up: the card is on file and the
  // first payment is taken when the window ends.
  windowSubscribed: boolean;
  // When a Checkout started now takes its first payment, if not at Checkout:
  // the end of the free window. Null when it is taken at Checkout (or after
  // a trial).
  firstChargeAt: string | null;
  // When a free window without a card stops opening the app, while the rule
  // is held back to a later moment (WINDOW_CARD_REQUIRED_FROM). Null
  // otherwise.
  cardNeededFrom: string | null;
  // What the posts the paid plan includes have used this month, per channel
  // charged per post. Empty when the plan includes none.
  includedPostsUsed: PostAllowanceUsage[];
}

export interface BasePlanSyncResult {
  refused?: BasePlanRefusal;
}

export class BasePlanUnavailableError extends Error {}

// Checkout refused because a base subscription that has not ended is on
// record (on, or a failed payment Stripe is still collecting).
export class BasePlanExistsError extends BasePlanUnavailableError {}

export const cardInUseMessage = () =>
  'This card is already used by another Voholabs Studio account. Use a different card, or contact support.';

export const noCardMessage = () =>
  'The plan can only be paid with a card. Use a card, or contact support.';

export const refusalMessage = (refused?: BasePlanRefusal | null) =>
  refused === 'card_in_use'
    ? cardInUseMessage()
    : refused === 'no_card'
    ? noCardMessage()
    : undefined;

export const basePaymentFailedMessage = () =>
  'Your plan payment failed. Update your card to carry on; there is no need to subscribe again.';

const includedMessage = () =>
  'This workspace already has a plan that includes Studio.';

const plusIncludedMessage = () =>
  'Studio is included with your Plus subscription.';

const noPlanMessage = () => 'This workspace has no plan to change.';

// A setting as a whole number of at least `min`, or undefined.
const wholeNumber = (value: string | undefined, min: number) => {
  const n = Number(value);
  return value !== undefined &&
    value.trim() !== '' &&
    Number.isInteger(n) &&
    n >= min
    ? n
    : undefined;
};

const idOf = (value: string | { id: string } | null | undefined) =>
  typeof value === 'string' ? value : value?.id;

const isBase = (metadata?: Stripe.Metadata | null) =>
  metadata?.service === SERVICE && metadata?.kind === KIND;

const iso = (unixSeconds?: number | null) =>
  unixSeconds ? new Date(unixSeconds * 1000).toISOString() : null;

const errorText = (err: unknown) => (err instanceof Error ? err.message : err);

// A subscription the card rule cancelled: it never counted as a trial.
const refusedBy = (subscription: Stripe.Subscription) => {
  const comment = subscription.cancellation_details?.comment || '';
  return subscription.status === 'canceled' && REFUSALS.includes(comment)
    ? (comment as BasePlanRefusal)
    : undefined;
};

type PlanOrganization = NonNullable<
  Awaited<ReturnType<BasePlanRepository['organization']>>
>;

const accessOf = (org: PlanOrganization): AccessOrganization => ({
  subscription: org.subscription,
  wallet: org.wallet,
});

// The id of the base subscription the workspace's row is driven by, if any.
const recordedId = (org?: PlanOrganization | null) =>
  BASE_PROVIDERS.includes(org?.subscription?.provider || '') &&
  org?.subscription?.identifier
    ? org.subscription.identifier
    : null;

// The end of a free window without a subscription (open, or waiting for its
// card), when it is far enough ahead for a Checkout started now to wait for
// it: the first payment is taken then. Null otherwise (the first payment is
// taken at Checkout).
const windowChargeAt = (org: PlanOrganization) => {
  const end = org.subscription?.cancelAt;
  return ['window', 'card_needed'].includes(planStateOf(accessOf(org))) &&
    !recordedId(org) &&
    end &&
    end.getTime() - Date.now() >= TRIAL_END_LEAD_MS + WINDOW_CHECKOUT_OPEN_MS
    ? end
    : null;
};

// The fingerprint the card rule counts for a payment method: a card's own,
// never one held in a wallet (Apple Pay, Google Pay, Link and the rest carry
// `card.wallet`), whose device token has a fingerprint of its own.
const cardFingerprint = (method?: Stripe.PaymentMethod | null) =>
  method?.type === 'card' && !method.card?.wallet
    ? method.card?.fingerprint || undefined
    : undefined;

interface CardVerdict {
  id: string;
  fingerprint?: string;
  verdict: 'ok' | 'taken' | 'no_card';
}

@Injectable()
export class BasePlanService {
  private _logger = new Logger(BasePlanService.name);

  constructor(
    private _wallet: WalletService,
    private _billing: WalletBillingService,
    private _repository: BasePlanRepository
  ) {}

  // Every base plan setting, or null when one is missing (or wallet payments
  // are off): then the plan is not offered.
  private async terms() {
    if (!walletPaymentsEnabled()) {
      return null;
    }
    const settings = await this._wallet.settings();
    const monthly = wholeNumber(settings[BASE.monthlyPrice], 1);
    const yearly = wholeNumber(settings[BASE.annualPrice], 1);
    const currency = (settings[BASE.currency] || '').trim().toUpperCase();
    const trialDays = wholeNumber(settings[BASE.trialDays], 0);
    const slackHours = wholeNumber(settings[BASE.slackHours], 0);
    if (
      !monthly ||
      !yearly ||
      !/^[A-Z]{3}$/.test(currency) ||
      trialDays === undefined ||
      slackHours === undefined
    ) {
      return null;
    }
    return {
      currency,
      monthly,
      yearly,
      trialDays,
      slackHours,
      paymentMethodConfiguration:
        (settings[BASE.paymentMethodConfiguration] || '').trim() || undefined,
    };
  }

  // What the base plan costs, from the settings, or null when it is not
  // offered. Never throws.
  async offer(): Promise<BasePlanOffer | null> {
    try {
      const terms = await this.terms();
      if (!terms) {
        return null;
      }
      return {
        currency: terms.currency,
        monthly: terms.monthly,
        yearly: terms.yearly,
        trialDays: terms.trialDays,
        trialLimits: {
          channels: trialMaxChannels(),
          postsPerMonth: trialPostsPerMonth(),
        },
        includedPosts: await this.includedPostsOffer(),
      };
    } catch (err) {
      this._logger.error(`Base plan offer could not be read: ${errorText(err)}`);
      return null;
    }
  }

  // The posts the paid plan includes, for the offer.
  private async includedPostsOffer(): Promise<BasePlanOffer['includedPosts']> {
    const [providers, limits] = await Promise.all([
      this._wallet.postProviders(),
      this._wallet.includedPostLimits(),
    ]);
    return providers.length
      ? {
          providers,
          postsPerMonth: limits.posts,
          linkPostsPerMonth: limits.linkPosts,
        }
      : null;
  }

  // How long a trial or a paid span stays open past its end at Stripe.
  private async slackMs() {
    const settings = await this._wallet.settings();
    return (wholeNumber(settings[BASE.slackHours], 0) || 0) * HOUR_MS;
  }

  private async organization(organizationId: string) {
    const org = await this._repository.organization(organizationId);
    if (!org) {
      throw new BasePlanUnavailableError('Workspace not found.');
    }
    return org;
  }

  // The workspace's Stripe customer for the base plan, made once (its own,
  // never the wallet's).
  private async customerFor(
    org: PlanOrganization,
    email?: string,
    name?: string
  ) {
    if (org.baseCustomerId) {
      return org.baseCustomerId;
    }
    // The key carries the details, so a retry gets the same customer back and
    // a call with other details is a new request.
    const details = createHash('sha256')
      .update(JSON.stringify([email || null, name || null]))
      .digest('hex')
      .slice(0, 16);
    const customer = await this._billing.stripe.customers.create(
      {
        email,
        name,
        metadata: { service: SERVICE, kind: KIND, organizationId: org.id },
      },
      { idempotencyKey: `base-customer:${org.id}:${details}` }
    );
    if (await this._repository.setCustomer(org.id, customer.id)) {
      return customer.id;
    }
    // Another call kept its customer first: that one is the workspace's.
    return (await this.organization(org.id)).baseCustomerId || customer.id;
  }

  // The base subscriptions of a customer at Stripe, newest first.
  private async subscriptionsOf(customerId?: string | null) {
    if (!customerId?.startsWith('cus_')) {
      return [];
    }
    const list = await this._billing.stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 20,
    });
    return list.data.filter((s) => isBase(s.metadata));
  }

  // A trial only for a workspace that signed up on a TRIAL row, never started
  // a base subscription (the row's provider), and has none at Stripe either
  // (one the card rule cancelled does not count).
  private trialEligible(
    org: PlanOrganization,
    subscriptions: Stripe.Subscription[],
    trialDays: number
  ) {
    return (
      trialDays > 0 &&
      org.subscription?.subscriptionTier === 'TRIAL' &&
      !BASE_PROVIDERS.includes(org.subscription.provider || '') &&
      !subscriptions.some((s) => !refusedBy(s))
    );
  }

  // Everything the plan page and the settings block show. A subscription on
  // record is read again from Stripe and recorded (that heals a missed
  // webhook), and so is a newer one Stripe has in good standing that never
  // reached the row. `superAdmin` is the signed-in user's flag as read from
  // the database: the access gate lets a super admin through in their own
  // workspace, so the plan is not `blocked` for them either.
  async plan(
    organizationId: string,
    viewer: { superAdmin?: boolean } = {}
  ): Promise<BasePlanState> {
    const terms = await this.terms().catch((err) => {
      this._logger.error(`Base plan settings could not be read: ${errorText(err)}`);
      return null;
    });
    let org = await this.organization(organizationId);
    let live: Stripe.Subscription | null = null;
    let subscriptions: Stripe.Subscription[] = [];
    if (walletPaymentsEnabled()) {
      try {
        subscriptions = await this.subscriptionsOf(org.baseCustomerId);
        const latest = subscriptions[0];
        if (
          latest &&
          latest.id !== recordedId(org) &&
          GOOD_STATUSES.includes(latest.status)
        ) {
          await this.syncSubscription(latest.id);
          org = await this.organization(organizationId);
        }
        const id = recordedId(org);
        if (id) {
          live = await this.retrieve(id);
          await this.record(live);
          org = await this.organization(organizationId);
        }
      } catch (err) {
        this._logger.error(
          `Base plan of ${organizationId} could not be read from Stripe: ${errorText(
            err
          )}`
        );
      }
    }
    const access = accessOf(org);
    const state = planStateOf(access);
    const windowSubscribed = isWindowSubscription(access);
    const row = org.subscription;
    const slack = terms ? terms.slackHours * HOUR_MS : 0;
    const latest = subscriptions[0];
    const refused =
      latest && !['trial', 'paid'].includes(state) && latest.id !== recordedId(org)
        ? refusedBy(latest) || null
        : null;
    const chargeAt = terms ? windowChargeAt(org) : null;
    const cardFrom = cardNeededFrom(access);
    return {
      state,
      blocked: paywallEnabled() && !viewer.superAdmin && !canUseApp(access),
      endsAt:
        state === 'trial' || windowSubscribed
          ? iso(live?.trial_end) ||
            (row?.cancelAt
              ? new Date(row.cancelAt.getTime() - slack).toISOString()
              : null)
          : state === 'window' || state === 'card_needed'
          ? row?.cancelAt?.toISOString() || null
          : null,
      offer: await this.offer(),
      trialEligible: terms
        ? this.trialEligible(org, subscriptions, terms.trialDays)
        : false,
      subscription: live ? this.subscriptionState(live) : null,
      refused,
      windowSubscribed,
      firstChargeAt: chargeAt ? chargeAt.toISOString() : null,
      cardNeededFrom: cardFrom ? cardFrom.toISOString() : null,
      includedPostsUsed: await this._wallet
        .postAllowanceUsage(organizationId)
        .catch((err): PostAllowanceUsage[] => {
          this._logger.error(
            `Included posts of ${organizationId} could not be read: ${errorText(
              err
            )}`
          );
          return [];
        }),
    };
  }

  private subscriptionState(
    subscription: Stripe.Subscription
  ): BasePlanSubscriptionState {
    const item = subscription.items?.data?.[0];
    const interval = (item?.price?.recurring?.interval ||
      subscription.metadata?.interval) as BasePlanInterval | undefined;
    const periodEnd =
      subscription.status === 'trialing'
        ? subscription.trial_end
        : item?.current_period_end;
    const ending =
      !!subscription.cancel_at || subscription.cancel_at_period_end;
    return {
      status: subscription.status,
      interval: interval === 'month' || interval === 'year' ? interval : null,
      nextChargeAt:
        GOOD_STATUSES.includes(subscription.status) && !ending
          ? iso(periodEnd)
          : null,
      cancelsAt:
        GOOD_STATUSES.includes(subscription.status) && ending
          ? iso(subscription.cancel_at || periodEnd)
          : null,
      paymentFailed: UNPAID_STATUSES.includes(subscription.status),
    };
  }

  // Stripe Checkout in subscription mode, priced from the settings (no
  // prices kept in Stripe), cards only. A workspace that may have the trial
  // gets it, with the card taken now and the subscription cancelled at the
  // trial's end if no card is left. A free window far enough from its end
  // gets the card taken now and the first payment when the window ends (the
  // subscription's trial end, marked `window` in the metadata); it is not the
  // new workspace trial and has no caps.
  async createCheckout(params: {
    organizationId: string;
    email?: string;
    name?: string;
    interval: BasePlanInterval;
    returnUrl: string;
  }) {
    const terms = await this.terms();
    if (!terms) {
      throw new BasePlanUnavailableError('The plan is not available yet.');
    }
    const org = await this.organization(params.organizationId);
    const state = planStateOf(accessOf(org));
    if (state === 'included') {
      throw new BasePlanUnavailableError(includedMessage());
    }
    if (state === 'plus') {
      throw new BasePlanUnavailableError(plusIncludedMessage());
    }
    await this.assertNoOpenSubscription(org);
    // assertNoOpenSubscription records the subscription on record again,
    // which can put the plain window back, so the row is read again.
    const current = recordedId(org)
      ? await this.organization(params.organizationId)
      : org;
    const customer = await this.customerFor(current, params.email, params.name);
    const trial = this.trialEligible(
      current,
      await this.subscriptionsOf(customer),
      terms.trialDays
    );
    const chargeAt = trial ? null : windowChargeAt(current);
    const price = params.interval === 'year' ? terms.yearly : terms.monthly;

    // Read back by the webhooks and the browser's return.
    const metadata: Record<string, string> = {
      service: SERVICE,
      kind: KIND,
      organizationId: params.organizationId,
      interval: params.interval,
      price: String(price),
      currency: terms.currency,
      trial: trial ? '1' : '0',
      ...(chargeAt ? { window: '1' } : {}),
    };
    const session = await this._billing.stripe.checkout.sessions.create({
      mode: 'subscription',
      customer,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: terms.currency.toLowerCase(),
            unit_amount: price,
            recurring: { interval: params.interval },
            product_data: { name: 'Voholabs Studio' },
          },
        },
      ],
      payment_method_collection: 'always',
      // A promotion code can be entered on the payment page.
      allow_promotion_codes: true,
      // Cards only, so every payment method has a card fingerprint: the
      // configuration in the settings (card on, wallets and Link off), else
      // the card type alone with Link hidden.
      ...(terms.paymentMethodConfiguration
        ? { payment_method_configuration: terms.paymentMethodConfiguration }
        : {
            payment_method_types: ['card'],
            wallet_options: { link: { display: 'never' } },
          }),
      subscription_data: {
        metadata,
        ...(trial
          ? {
              trial_period_days: terms.trialDays,
              trial_settings: {
                end_behavior: { missing_payment_method: 'cancel' },
              },
            }
          : chargeAt
          ? {
              trial_end: Math.floor(chargeAt.getTime() / 1000),
              trial_settings: {
                end_behavior: { missing_payment_method: 'cancel' },
              },
            }
          : {}),
      },
      // Closed before the window comes within Stripe's 48 hours.
      ...(chargeAt
        ? {
            expires_at: Math.floor(
              (Date.now() + WINDOW_CHECKOUT_OPEN_MS) / 1000
            ),
          }
        : {}),
      metadata,
      success_url: `${params.returnUrl}?base=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${params.returnUrl}?base=cancelled`,
    });
    return { url: session.url };
  }

  // Refuses a second subscription while the one on record has not ended. It
  // is read again from Stripe (and recorded) first, so one that ended since is
  // no obstacle.
  private async assertNoOpenSubscription(org: PlanOrganization) {
    const id = recordedId(org);
    if (!id) {
      return;
    }
    const subscription = await this.retrieve(id);
    try {
      await this.record(subscription);
    } catch (err) {
      this._logger.error(
        `Base subscription ${id} could not be recorded again: ${errorText(err)}`
      );
    }
    if (!OPEN_STATUSES.includes(subscription.status)) {
      return;
    }
    throw new BasePlanExistsError(
      UNPAID_STATUSES.includes(subscription.status)
        ? basePaymentFailedMessage()
        : 'This workspace already has the plan.'
    );
  }

  // The browser came back from Checkout: record the subscription now (the
  // webhook may not have arrived yet). `found` is false when the session is
  // not this workspace's base plan checkout.
  async confirmCheckout(
    organizationId: string,
    sessionId: string
  ): Promise<{ found: boolean; refused?: BasePlanRefusal }> {
    const session = await this._billing.stripe.checkout.sessions.retrieve(
      sessionId
    );
    if (
      !isBase(session.metadata) ||
      session.metadata?.organizationId !== organizationId
    ) {
      return { found: false };
    }
    const subscriptionId = idOf(session.subscription);
    if (!subscriptionId) {
      return { found: true };
    }
    const { refused } = await this.syncSubscription(subscriptionId);
    return refused ? { found: true, refused } : { found: true };
  }

  // Ends the plan at the end of the trial or the paid span (access stays
  // until then), or takes that back. A free window's subscription, which
  // has charged nothing yet, is cancelled at once instead: the plain window
  // comes back with its date and waits for a card again.
  async setCancelled(organizationId: string, cancelled: boolean) {
    const org = await this.organization(organizationId);
    const id = recordedId(org);
    if (!id) {
      throw new BasePlanUnavailableError(noPlanMessage());
    }
    const subscription = await this.retrieve(id);
    if (!GOOD_STATUSES.includes(subscription.status)) {
      throw new BasePlanUnavailableError(noPlanMessage());
    }
    if (cancelled && isWindowSubscription(accessOf(org))) {
      await this._billing.stripe.subscriptions.cancel(id, {
        cancellation_details: { comment: 'window_cancelled' },
      });
      await this.syncSubscription(id);
      return;
    }
    await this._billing.stripe.subscriptions.update(id, {
      cancel_at_period_end: cancelled,
    });
    await this.syncSubscription(id);
  }

  // A Stripe billing portal session on the base plan's customer, straight to
  // updating the card (Stripe then collects a failed payment again).
  async billingPortal(organizationId: string) {
    const org = await this.organization(organizationId);
    if (!org.baseCustomerId?.startsWith('cus_') || !recordedId(org)) {
      throw new BasePlanUnavailableError(noPlanMessage());
    }
    const blocked = paywallEnabled() && !canUseApp(accessOf(org));
    const session = await this._billing.stripe.billingPortal.sessions.create({
      customer: org.baseCustomerId,
      return_url: `${process.env.FRONTEND_URL}${
        blocked ? paywallPath : '/settings'
      }`,
      flow_data: { type: 'payment_method_update' },
    });
    return { url: session.url };
  }

  // The workspace is being deleted: every base subscription of its base
  // customer that has not ended (a trial, the paid plan, a free window's, a
  // failed payment) is cancelled now, so nothing is charged. Nothing is
  // refunded. Throws when Stripe fails, so the deletion stops and can be
  // tried again.
  async cancelForDeletion(organizationId: string) {
    if (!walletPaymentsEnabled()) {
      return { cancelled: [] as string[] };
    }
    const org = await this._repository.organization(organizationId);
    const open = (await this.subscriptionsOf(org?.baseCustomerId)).filter(
      (subscription) => OPEN_STATUSES.includes(subscription.status)
    );
    for (const subscription of open) {
      await this._billing.stripe.subscriptions.cancel(subscription.id, {
        cancellation_details: { comment: 'account_deleted' },
      });
      this._logger.log(
        `Base subscription ${subscription.id} of ${organizationId} cancelled: the workspace is being deleted`
      );
    }
    return { cancelled: open.map((subscription) => subscription.id) };
  }

  // Gives up every card the workspace has claimed, so it can pay for another
  // workspace. Returns how many were released, or 'subscriptionOpen' (and
  // releases nothing) while a base subscription of the workspace has not
  // ended at Stripe: its card is claimed again on the next sync, and another
  // workspace taking it meanwhile would get this workspace's card refused.
  async releaseCards(
    organizationId: string
  ): Promise<{ released: number } | 'subscriptionOpen'> {
    if (walletPaymentsEnabled()) {
      const org = await this._repository.organization(organizationId);
      const open = (await this.subscriptionsOf(org?.baseCustomerId)).some(
        (subscription) => OPEN_STATUSES.includes(subscription.status)
      );
      if (open) {
        return 'subscriptionOpen';
      }
    }
    return { released: await this._repository.releaseCards(organizationId) };
  }

  // A base plan event from the wallet's Stripe webhook, or undefined when the
  // event is not about the base plan (Plus and top-ups handle the rest).
  // Never throws: a failure is logged and alerted, and the next event, the
  // browser's return or the plan page records the subscription again.
  async handleEvent(event: Stripe.Event): Promise<{ ok: true } | undefined> {
    try {
      if (event.type === 'customer.updated') {
        return await this.customerUpdated(event);
      }
      const subscriptionId = this.subscriptionOf(event);
      if (!subscriptionId) {
        return undefined;
      }
      try {
        await this.syncSubscription(subscriptionId);
      } catch (err) {
        await walletAlert(
          `Base plan event ${event.id} (${
            event.type
          }) for subscription ${subscriptionId} could not be recorded: ${errorText(
            err
          )}`
        );
      }
      return { ok: true };
    } catch (err) {
      await walletAlert(
        `Base plan event ${event.id} (${event.type}) could not be read: ${errorText(
          err
        )}`
      );
      return undefined;
    }
  }

  // The base customer's default card changed at Stripe (the billing portal
  // sets it): its subscription on record is recorded again, which runs the
  // card rule on the new card. Undefined for another customer.
  private async customerUpdated(event: Stripe.CustomerUpdatedEvent) {
    const customer = event.data.object;
    if (!isBase(customer.metadata)) {
      return undefined;
    }
    if (!event.data.previous_attributes?.invoice_settings) {
      return { ok: true as const };
    }
    try {
      const id = recordedId(
        await this._repository.organizationByCustomer(customer.id)
      );
      if (id) {
        await this.syncSubscription(id);
      }
    } catch (err) {
      await walletAlert(
        `Base plan event ${event.id} (customer.updated) for customer ${
          customer.id
        } could not be recorded: ${errorText(err)}`
      );
    }
    return { ok: true as const };
  }

  // The base subscription an event is about, if it is one.
  private subscriptionOf(event: Stripe.Event) {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        return session.mode === 'subscription' && isBase(session.metadata)
          ? idOf(session.subscription)
          : undefined;
      }
      case 'invoice.paid':
      case 'invoice.payment_failed': {
        const details = (event.data.object as Stripe.Invoice).parent
          ?.subscription_details;
        return details && isBase(details.metadata)
          ? idOf(details.subscription)
          : undefined;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        return isBase(subscription.metadata) ? subscription.id : undefined;
      }
    }
    return undefined;
  }

  private retrieve(subscriptionId: string) {
    return this._billing.stripe.subscriptions.retrieve(subscriptionId, {
      expand: ['latest_invoice'],
    });
  }

  // Records a base subscription as Stripe has it now (read fresh, so events
  // arriving out of order or twice change nothing). Returns the card rule's
  // refusal when it cancelled a new subscription.
  async syncSubscription(subscriptionId: string): Promise<BasePlanSyncResult> {
    return this.record(await this.retrieve(subscriptionId));
  }

  // The row a subscription drives:
  // - trialing          -> TRIAL, the trial caps, open until the trial's end
  // - trialing, window  -> BASE, no cap, open until the window's end (the
  //                        trial's end), BASE_WINDOW_PROVIDER
  // - active            -> BASE, no cap, open until the paid span's end
  // - a failed payment  -> tier as it was, closed now
  // - canceled          -> tier as it was, closed when it ended
  // - canceled, window, never charged -> the plain free window again, until
  //                        its end
  // (each end plus the slack hours, except the plain window's). Nothing is
  // written over a row that lets the workspace in without a card
  // (`cardExemption`: an active row of the legacy plan or one without an
  // end, i.e. a whitelist, Apex, an exemption), nor over another base
  // subscription still on. A subscription not on record
  // yet is recorded only in good standing, after the card rule; one on record
  // goes through the card rule while it is open (in good standing or unpaid).
  private async record(
    subscription: Stripe.Subscription
  ): Promise<BasePlanSyncResult> {
    const metadata = subscription.metadata || {};
    if (!isBase(metadata)) {
      return {};
    }
    const organizationId = metadata.organizationId;
    const org = organizationId
      ? await this._repository.organization(organizationId)
      : null;
    if (!org?.baseCustomerId || org.baseCustomerId !== idOf(subscription.customer)) {
      await walletAlert(
        `Base subscription ${subscription.id} (org ${organizationId}) does not match the workspace's Stripe customer. Nothing was recorded.`
      );
      return {};
    }
    const row = org.subscription;
    const onRecord = recordedId(org) === subscription.id;
    const good = GOOD_STATUSES.includes(subscription.status);

    if (row && cardExemption({ subscription: row })) {
      const message = `Base subscription ${subscription.id} of ${org.id} was not recorded: the workspace has a plan that includes it.`;
      if (good) {
        // Stripe keeps charging for it: a person cancels or refunds it.
        await walletAlert(`${message} It is still ${subscription.status} at Stripe.`);
      } else {
        this._logger.log(message);
      }
      return {};
    }
    if (!onRecord && recordedId(org) && isActiveSubscription(row)) {
      if (good) {
        await walletAlert(
          `Org ${org.id} has a second base subscription ${subscription.id} while ${recordedId(
            org
          )} is on. Refund and cancel one of them.`
        );
      }
      return {};
    }
    if (!onRecord && !good) {
      return {};
    }
    // The card rule runs for every open subscription on record, a failed
    // payment included: a card set in the billing portal to pay it is checked
    // and becomes the card Stripe collects with.
    if (good || (onRecord && UNPAID_STATUSES.includes(subscription.status))) {
      const refused = await this.checkCards(org, subscription, onRecord);
      if (refused) {
        return { refused };
      }
    }

    const slack = await this.slackMs();
    const item = subscription.items?.data?.[0];
    const interval = item?.price?.recurring?.interval || metadata.interval;
    const base = {
      period: interval === 'year' ? ('YEARLY' as const) : ('MONTHLY' as const),
      provider: BASE_PROVIDER,
      identifier: subscription.id,
    };
    const windowPlan = metadata.window === '1';
    // A trial that is a free window: the workspace keeps the window as it
    // was, without the trial caps.
    const capped = subscription.status === 'trialing' && !windowPlan;
    if (subscription.status === 'trialing' || subscription.status === 'active') {
      const end =
        subscription.status === 'trialing'
          ? subscription.trial_end
          : item?.current_period_end;
      if (!end) {
        await walletAlert(
          `Base subscription ${subscription.id} (org ${org.id}) has no end to record. Nothing was recorded.`
        );
        return {};
      }
      await this._repository.writeSubscription(org.id, {
        ...base,
        ...(subscription.status === 'trialing' && windowPlan
          ? { provider: BASE_WINDOW_PROVIDER }
          : {}),
        subscriptionTier: capped ? 'TRIAL' : 'BASE',
        totalChannels: capped ? trialMaxChannels() : UNCAPPED_CHANNELS,
        cancelAt: new Date(end * 1000 + slack),
      });
      return {};
    }
    // A window subscription that ended by the window's end was never
    // charged: the plain free window is put back with its date.
    if (
      windowPlan &&
      subscription.status === 'canceled' &&
      subscription.trial_end &&
      subscription.ended_at &&
      subscription.ended_at <= subscription.trial_end
    ) {
      await this._repository.writeSubscription(org.id, {
        ...base,
        provider: PLAIN_PROVIDER,
        subscriptionTier: 'BASE',
        totalChannels: UNCAPPED_CHANNELS,
        cancelAt: new Date(subscription.trial_end * 1000),
      });
      return {};
    }
    // On record and no longer in good standing: closed at once (a failed
    // payment) or when it ended, never later than the row already says.
    const endedAt =
      subscription.status === 'canceled' && subscription.ended_at
        ? subscription.ended_at * 1000
        : Date.now();
    const current = row?.cancelAt ? row.cancelAt.getTime() : endedAt;
    await this._repository.writeSubscription(org.id, {
      ...base,
      subscriptionTier: row?.subscriptionTier || 'BASE',
      totalChannels: row?.totalChannels || UNCAPPED_CHANNELS,
      cancelAt: new Date(Math.min(current, endedAt)),
    });
    return {};
  }

  // One card, one workspace. The cards paying for the subscription (its own
  // default and the customer's) must each be a card outside any wallet, with
  // a fingerprint that no other workspace has claimed; they are then claimed
  // for this one.
  // - A new subscription that fails is cancelled, its first payment refunded
  //   and its card detached: the refusal is returned and nothing recorded.
  // - On the subscription on record (a card changed in the billing portal),
  //   the refused card is detached and the workspace's claimed card made the
  //   default again; access is left as it is.
  private async checkCards(
    org: PlanOrganization,
    subscription: Stripe.Subscription,
    onRecord: boolean
  ): Promise<BasePlanRefusal | undefined> {
    const stripe = this._billing.stripe;
    const customer = await stripe.customers.retrieve(org.baseCustomerId!);
    const customerCard =
      'deleted' in customer && customer.deleted
        ? undefined
        : idOf(
            (customer as Stripe.Customer).invoice_settings
              ?.default_payment_method
          );
    const subscriptionCard = idOf(subscription.default_payment_method);
    const ids = [
      ...new Set([subscriptionCard, customerCard].filter((i): i is string => !!i)),
    ];
    if (!ids.length) {
      if (onRecord) {
        return undefined;
      }
      await this.refuse(org, subscription, 'no_card', []);
      return 'no_card';
    }

    const verdicts: CardVerdict[] = [];
    for (const id of ids) {
      const method = await stripe.paymentMethods.retrieve(id);
      const fingerprint = cardFingerprint(method);
      if (!fingerprint) {
        verdicts.push({ id, verdict: 'no_card' });
        continue;
      }
      const owner = await this._repository.cardOwner(fingerprint);
      verdicts.push({
        id,
        fingerprint,
        verdict: owner && owner !== org.id ? 'taken' : 'ok',
      });
    }
    if (verdicts.every((v) => v.verdict === 'ok')) {
      for (const v of verdicts) {
        if ((await this._repository.claimCard(v.fingerprint!, org.id)) === 'taken') {
          // Another workspace claimed it in the meantime.
          v.verdict = 'taken';
        }
      }
    }
    const refused = verdicts.filter((v) => v.verdict !== 'ok');
    if (!refused.length) {
      if (
        onRecord &&
        customerCard &&
        subscriptionCard &&
        customerCard !== subscriptionCard
      ) {
        await this.useCard(org.id, subscription.id, customerCard);
      }
      return undefined;
    }
    const reason: BasePlanRefusal = refused.some((v) => v.verdict === 'taken')
      ? 'card_in_use'
      : 'no_card';
    if (!onRecord) {
      await this.refuse(
        org,
        subscription,
        reason,
        refused.map((v) => v.id)
      );
      return reason;
    }
    await this.rejectChangedCards(
      org,
      subscription,
      refused.map((v) => v.id),
      reason
    );
    return undefined;
  }

  // The customer's new default card (set in the billing portal) also pays
  // for the subscription, so Stripe collects with it. Never throws.
  private async useCard(
    organizationId: string,
    subscriptionId: string,
    paymentMethodId: string
  ) {
    try {
      await this._billing.stripe.subscriptions.update(subscriptionId, {
        default_payment_method: paymentMethodId,
      });
    } catch (err) {
      await walletAlert(
        `Card ${paymentMethodId} could not be set on base subscription ${subscriptionId} (org ${organizationId}): ${errorText(
          err
        )}`
      );
    }
  }

  // A new subscription paid with a card that is refused: cancelled, its first
  // payment (if any) refunded in full, the refused cards detached. Each step
  // is alerted on failure, never thrown.
  private async refuse(
    org: PlanOrganization,
    subscription: Stripe.Subscription,
    reason: BasePlanRefusal,
    paymentMethodIds: string[]
  ) {
    const stripe = this._billing.stripe;
    this._logger.log(
      `Base subscription ${subscription.id} of ${org.id} refused: ${reason}`
    );
    if (!['canceled', 'incomplete_expired'].includes(subscription.status)) {
      try {
        // Keyed, so the webhook and the browser's return refusing the same
        // subscription at once cancel it once.
        await stripe.subscriptions.cancel(
          subscription.id,
          { cancellation_details: { comment: reason } },
          { idempotencyKey: `base-refuse:${subscription.id}:${reason}` }
        );
      } catch (err) {
        await walletAlert(
          `Base subscription ${subscription.id} (org ${org.id}) was refused (${reason}) but could not be cancelled: ${errorText(
            err
          )}. Cancel it in Stripe.`
        );
      }
    }
    try {
      await this.refundFirstPayment(org.id, subscription);
    } catch (err) {
      await walletAlert(
        `Base subscription ${subscription.id} (org ${org.id}) was refused (${reason}) but its first payment could not be refunded: ${errorText(
          err
        )}. Refund it in Stripe.`
      );
    }
    for (const id of paymentMethodIds) {
      try {
        await stripe.paymentMethods.detach(id);
      } catch (err) {
        this._logger.error(
          `Payment method ${id} of ${org.id} could not be detached: ${errorText(err)}`
        );
      }
    }
  }

  // Refunds in full whatever paid the subscription's first invoice. The key
  // is per invoice and payment, so a repeat refunds nothing more.
  private async refundFirstPayment(
    organizationId: string,
    subscription: Stripe.Subscription
  ) {
    const stripe = this._billing.stripe;
    const latest = subscription.latest_invoice;
    const invoice =
      typeof latest === 'string'
        ? await stripe.invoices.retrieve(latest)
        : latest;
    if (!invoice?.id || !(invoice.amount_paid > 0)) {
      return;
    }
    const payments = await stripe.invoicePayments.list({
      invoice: invoice.id,
      status: 'paid',
      limit: 10,
    });
    for (const payment of payments.data) {
      const intent = idOf(payment.payment?.payment_intent);
      const charge = idOf(payment.payment?.charge);
      if (!intent && !charge) {
        continue;
      }
      await stripe.refunds.create(
        {
          ...(intent ? { payment_intent: intent } : { charge }),
          metadata: { service: SERVICE, kind: KIND, organizationId },
        },
        { idempotencyKey: `base-refund:${invoice.id}:${intent || charge}` }
      );
    }
  }

  // A card changed on the subscription on record is refused: it is detached,
  // the workspace's claimed card becomes the default again when it is still
  // on the customer, and the workspace's admins and the alert channel are
  // told. Never throws.
  private async rejectChangedCards(
    org: PlanOrganization,
    subscription: Stripe.Subscription,
    paymentMethodIds: string[],
    reason: BasePlanRefusal
  ) {
    const stripe = this._billing.stripe;
    for (const id of paymentMethodIds) {
      try {
        await stripe.paymentMethods.detach(id);
      } catch (err) {
        this._logger.error(
          `Payment method ${id} of ${org.id} could not be detached: ${errorText(err)}`
        );
      }
    }
    let restored: string | undefined;
    try {
      const claimed = new Set(await this._repository.cardsOf(org.id));
      const cards = await stripe.paymentMethods.list({
        customer: org.baseCustomerId!,
        type: 'card',
        limit: 20,
      });
      restored = cards.data.find(
        (m) =>
          !paymentMethodIds.includes(m.id) &&
          claimed.has(cardFingerprint(m) || '')
      )?.id;
      if (restored) {
        await stripe.customers.update(org.baseCustomerId!, {
          invoice_settings: { default_payment_method: restored },
        });
        await stripe.subscriptions.update(subscription.id, {
          default_payment_method: restored,
        });
      }
    } catch (err) {
      await walletAlert(
        `The card of base subscription ${subscription.id} (org ${org.id}) could not be put back after a refused card: ${errorText(
          err
        )}`
      );
    }
    await this._wallet.notify(
      org.id,
      'Card not accepted',
      refusalMessage(reason)!,
      'fail'
    );
    await walletAlert(
      `A card added to base subscription ${subscription.id} (org ${org.id}) was refused (${reason}) and detached. ${
        restored ? `Card ${restored} is the default again.` : 'No claimed card is left on the customer.'
      }`
    );
  }
}
