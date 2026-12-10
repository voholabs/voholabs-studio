import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import type { Wallet } from '@prisma/client';

dayjs.extend(utc);

/**
 * Access / free trial.
 *
 * Everything runs on the existing Subscription row - a trial is simply a
 * whitelist entry that expires:
 *
 * - `cancelAt = null`        -> whitelisted forever (manual whitelist, and the
 *                               one-off backfill of the organizations that
 *                               existed before the trial shipped)
 * - `cancelAt` in the future -> free trial (or a time limited whitelist)
 * - `cancelAt` in the past   -> expired, the organization drops to the free
 *                               plan: scheduling stays, everything that costs
 *                               money to run (AI, the brief) is switched off
 *
 * Organizations without any row at all keep the previous behaviour: unlimited
 * when billing is not configured, blocked when it is. That keeps self hosted
 * installs working and makes a missed backfill fail open instead of locking
 * people out.
 *
 * Two tiers are the scheduler only, without the legacy paid features:
 *
 * - `TRIAL` -> a new workspace: before Checkout (row already expired) and while
 *              its Stripe trial runs. Capped at `trialMaxChannels()` accounts
 *              and `trialPostsPerMonth()` posts.
 * - `BASE`  -> the base plan: paid through Stripe (`provider` is
 *              `BASE_PROVIDER`), or a time limited window: free, without a
 *              card or with the card of the plan that starts when it ends
 *              (`BASE_WINDOW_PROVIDER`).
 *
 * Two questions are asked of a workspace, and kept apart:
 *
 * - `canUseApp` -> may the workspace use the product at all (app, public API,
 *                  MCP, publishing): an active row, or Plus active on the
 *                  wallet, and a card on file unless `cardExemption` lets it
 *                  through. Only enforced when `paywallEnabled()`.
 * - `hasAccess` -> does it have the legacy paid plan (AI without the wallet).
 *                  Read from the row only, never from Plus.
 */
// 0, the default, is no trial: a new organization starts on the free plan, and
// the row signup writes is already expired. Set it to give new organizations
// the paid features for a while first.
export const trialPeriodDays = () =>
  process.env.TRIAL_PERIOD_DAYS ? Number(process.env.TRIAL_PERIOD_DAYS) : 0;

export const paywallUrl = () =>
  process.env.PAYWALL_URL || 'https://voholabs.com';

export const billingEnabled = () =>
  !!process.env.STRIPE_PUBLISHABLE_KEY || !!process.env.STRIPE_SECRET_KEY;

// Whether a workspace that cannot use the app is turned away. Read from the
// environment so it needs no database, and unsetting it is the kill switch.
export const paywallEnabled = () => process.env.PAYWALL_ENFORCED === 'true';

// From when a workspace open by its row needs a card on file (`needsCard`).
// Unset, or not a date: from the moment the paywall is on. Set to a later
// moment, it holds the rule back until then. Read from the environment, like
// the paywall itself, because the access gate is synchronous.
export const windowCardRequiredFrom = () =>
  periodEndOf(process.env.WINDOW_CARD_REQUIRED_FROM);

// Tiers that are the scheduler only, never the legacy paid plan.
export const SCHEDULER_TIERS = ['TRIAL', 'BASE'];

// The provider of a row that a base plan Stripe subscription drives. Set on the
// first sync, so it also marks a workspace that has had its trial.
export const BASE_PROVIDER = 'studio-stripe';

// The provider of a free window row that a base plan Stripe subscription
// holds a card for: the subscription's first payment is taken when the window
// ends. The row stays a window (BASE, no caps, open until the window's end).
export const BASE_WINDOW_PROVIDER = 'studio-stripe-window';

// Every provider of a row a base plan Stripe subscription drives.
export const BASE_PROVIDERS = [BASE_PROVIDER, BASE_WINDOW_PROVIDER];

// The trial caps live with the pricing table, which the frontend also loads.
import { trialMaxChannels, trialPostsPerMonth } from './pricing';
export { trialMaxChannels, trialPostsPerMonth };

export interface AccessSubscription {
  deletedAt?: Date | string | null;
  cancelAt?: Date | string | null;
  subscriptionTier?: string;
  identifier?: string | null;
  provider?: string | null;
}

/**
 * A paying customer, as opposed to someone on the free trial.
 *
 * Both are stored the same way, as a whitelist with an expiry, because access
 * should stop either way once the date passes. The difference is what the date
 * means: a trial is counting down to a decision, whereas a paid window is just
 * how far ahead the last payment covers and moves forward every renewal.
 *
 * Only the countdown cares. `hasAccess` deliberately does not: a paid window
 * that has run out still has to hit the paywall, or a cancelled customer would
 * keep the product.
 */
export const PAID_IDENTIFIERS = ['apex-stripe'];

export const isPaidSubscription = (subscription?: AccessSubscription | null) =>
  !!subscription?.identifier &&
  PAID_IDENTIFIERS.includes(subscription.identifier);

// Stripe subscription statuses that keep Plus on (until the paid span ends).
// past_due and unpaid are a renewal that has not been paid, so they do not.
// Kept here, not in the wallet service, so this file loads no provider:
// repositories and middleware import it, and a provider loaded from here
// could come back to them half loaded.
export const PLUS_ACTIVE_STATUSES = ['active', 'trialing'];

// Whether a wallet has Plus now: a subscription in good standing, inside the
// span it paid for, and not on hold after a refund or dispute.
export const plusIsActive = (
  wallet:
    | Pick<
        Wallet,
        'plusSubscriptionId' | 'plusStatus' | 'plusPeriodEnd' | 'frozenAt'
      >
    | null
    | undefined,
  now = new Date()
) =>
  !!wallet?.plusSubscriptionId &&
  !wallet.frozenAt &&
  PLUS_ACTIVE_STATUSES.includes(wallet.plusStatus || '') &&
  !!wallet.plusPeriodEnd &&
  wallet.plusPeriodEnd.getTime() > now.getTime();

// The Plus fields of the wallet, for the loaders the access gate reads
// (`canUseApp`). Nothing else of the wallet is loaded with a workspace.
export const PLUS_WALLET_SELECT = {
  select: {
    plusSubscriptionId: true,
    plusStatus: true,
    plusPeriodEnd: true,
    frozenAt: true,
  },
} as const;

export interface AccessOrganization {
  subscription?: AccessSubscription | null;
  // The Plus fields of the wallet. A loader that leaves them out (or selects
  // only the id) reads as no Plus, so a missed select can only close the app,
  // never open it. The period end may come as a serialized date.
  wallet?: Partial<
    Omit<PlusFields, 'plusPeriodEnd'> &
      Pick<Wallet, 'id'> & { plusPeriodEnd: Date | string | null }
  > | null;
}

type PlusFields = Pick<
  Wallet,
  'plusSubscriptionId' | 'plusStatus' | 'plusPeriodEnd' | 'frozenAt'
>;

// The Plus period end as a Date, from a Date or a serialized date. Missing or
// not a date: null.
const periodEndOf = (value?: Date | string | null) => {
  if (!value) {
    return null;
  }
  const date = dayjs(value);
  return date.isValid() ? date.toDate() : null;
};

// `plusIsActive` reads a missing field as "not active", and so does a period
// end that is not a date. Never throws.
const plusActiveOn = (org?: AccessOrganization | null) => {
  const wallet = org?.wallet;
  if (!wallet) {
    return false;
  }
  return plusIsActive({
    plusSubscriptionId: wallet.plusSubscriptionId ?? null,
    plusStatus: wallet.plusStatus ?? null,
    plusPeriodEnd: periodEndOf(wallet.plusPeriodEnd),
    frozenAt: wallet.frozenAt ?? null,
  });
};

export const isActiveSubscription = (
  subscription?: AccessSubscription | null
) =>
  !!subscription &&
  !subscription.deletedAt &&
  (!subscription.cancelAt || dayjs(subscription.cancelAt).isAfter(dayjs()));

// The row alone: active, or no row on an install without billing.
const rowIsActive = (org?: AccessOrganization | null) =>
  org?.subscription ? isActiveSubscription(org.subscription) : !billingEnabled();

// What lets a workspace use the app without a card on file:
// - rowless -> no subscription row at all
// - noEnd   -> an active row without an end (whitelisted forever, the legacy
//              plan or an exempt BASE row)
// - legacy  -> an active row of the legacy plan (a time limited whitelist,
//              Apex through `apex-stripe`)
// - plus    -> Plus active on the wallet
export type CardExemption = 'rowless' | 'noEnd' | 'legacy' | 'plus';

const cardExemptionApplies: Record<
  CardExemption,
  (org?: AccessOrganization | null) => boolean
> = {
  rowless: (org) => !org?.subscription,
  noEnd: (org) =>
    isActiveSubscription(org?.subscription) && !org?.subscription?.cancelAt,
  legacy: (org) =>
    isActiveSubscription(org?.subscription) &&
    !SCHEDULER_TIERS.includes(org?.subscription?.subscriptionTier || ''),
  plus: (org) => plusActiveOn(org),
};

// The exemptions that count. Taking a name out of this list makes those
// workspaces add a card like everyone else (the paywall offers them the
// base plan's Checkout), and lets the base plan's Stripe sync write over
// their row once they do (BasePlanService.record): for `legacy` that
// includes the `apex-stripe` rows the website grants.
export const CARD_EXEMPTIONS: CardExemption[] = [
  'rowless',
  'noEnd',
  'legacy',
  'plus',
];

// The first exemption of `CARD_EXEMPTIONS` that applies to the workspace, or
// null when it needs a card on file to use the app.
export const cardExemption = (
  org?: AccessOrganization | null
): CardExemption | null =>
  CARD_EXEMPTIONS.find((name) => cardExemptionApplies[name](org)) || null;

// A card is on file: the row is driven by a base plan subscription that is in
// good standing (a trial, the paid plan, or a free window's subscription).
const cardOnFile = (org?: AccessOrganization | null) =>
  isActiveSubscription(org?.subscription) &&
  BASE_PROVIDERS.includes(org?.subscription?.provider || '');

// A workspace that is open by its row (a free window, typically) or by Plus,
// but may not use the app until a card is on file: the paywall is on, the
// rule has started (`windowCardRequiredFrom`), and no exemption counts.
export const needsCard = (org?: AccessOrganization | null, now = new Date()) => {
  if (!paywallEnabled()) {
    return false;
  }
  const from = windowCardRequiredFrom();
  return (
    (!from || from.getTime() <= now.getTime()) &&
    (plusActiveOn(org) || rowIsActive(org)) &&
    !cardOnFile(org) &&
    !cardExemption(org)
  );
};

// When a workspace that is open without a card will need one, if the rule is
// held back to a later moment (`windowCardRequiredFrom`) and the workspace
// would need it then: its row still open at that moment. Null otherwise.
export const cardNeededFrom = (
  org?: AccessOrganization | null,
  now = new Date()
) => {
  const from = windowCardRequiredFrom();
  const end = org?.subscription?.cancelAt;
  return from &&
    from.getTime() > now.getTime() &&
    (!end || dayjs(end).isAfter(from)) &&
    needsCard(org, from)
    ? from
    : null;
};

// The product itself: the app, the public API, the MCP and publishing. Opened
// by an active row or by Plus active on the wallet, with a card on file unless
// `cardExemption` lets it through. A workspace without it sees the paywall,
// once `paywallEnabled()`.
export const canUseApp = (org?: AccessOrganization | null) =>
  (plusActiveOn(org) || rowIsActive(org)) && !needsCard(org);

// The legacy paid plan (AI and the brief without the wallet), not the product
// itself: a workspace without it keeps scheduling. TRIAL and BASE rows are the
// scheduler only, so they never have it, and Plus never gives it. Nothing may
// use this to lock somebody out of the app, the public API, the MCP or
// publishing; that is `canUseApp`.
export const hasAccess = (org?: AccessOrganization | null) =>
  rowIsActive(org) &&
  !SCHEDULER_TIERS.includes(org?.subscription?.subscriptionTier || '');

// An active row in a Stripe trial of the base plan.
export const isTrialSubscription = (subscription?: AccessSubscription | null) =>
  isActiveSubscription(subscription) &&
  subscription?.subscriptionTier === 'TRIAL';

export type PlanState =
  | 'included'
  | 'plus'
  | 'trial'
  | 'paid'
  | 'card_needed'
  | 'window'
  | 'none';

// What the workspace is on, as the plan page and settings show it, tested in
// this order:
// - card_needed -> open by its row or Plus, but blocked until a card is on
//                  file (`needsCard`): a free window without its
//                  subscription, typically. Never one `cardExemption` lets
//                  through, so with every exemption in place it only takes
//                  rows that would otherwise read as a window.
// - included    -> the legacy plan (whitelist, Apex), a BASE row without an
//                  end, or no row where that means everything
// - plus        -> Plus is active on the wallet
// - trial       -> a Stripe trial of the base plan
// - paid        -> the base plan, paid through Stripe
// - window      -> the base plan for a set time, free (with a card on file
//                  for the plan that follows when `isWindowSubscription`)
// - none        -> nothing active: the paywall
export const planStateOf = (org?: AccessOrganization | null): PlanState => {
  const subscription = org?.subscription;
  if (needsCard(org)) {
    return 'card_needed';
  }
  if (
    hasAccess(org) ||
    (isActiveSubscription(subscription) &&
      subscription?.subscriptionTier === 'BASE' &&
      !subscription.cancelAt)
  ) {
    return 'included';
  }
  if (plusActiveOn(org)) {
    return 'plus';
  }
  if (!isActiveSubscription(subscription)) {
    return 'none';
  }
  if (subscription?.subscriptionTier === 'TRIAL') {
    return 'trial';
  }
  return subscription?.provider === BASE_PROVIDER ? 'paid' : 'window';
};

// The base plan paid through Stripe (`paid` above), read from the row alone,
// so Plus on the wallet does not hide it: what the plan's included posts go
// with (WalletService.postAllowance). Not the trial, a free window, the
// legacy plan or a row that has ended.
export const isPaidBasePlan = (subscription?: AccessSubscription | null) =>
  planStateOf({ subscription }) === 'paid';

// A free window whose base plan subscription is already set up: the card is
// on file and the first payment is taken when the window ends.
export const isWindowSubscription = (org?: AccessOrganization | null) =>
  planStateOf(org) === 'window' &&
  org?.subscription?.provider === BASE_WINDOW_PROVIDER;

// The plan whose limits apply. An active row names its own tier; without one
// it is the free plan, or everything on an install with no billing and no row.
export const planOf = (subscription?: AccessSubscription | null) =>
  (isActiveSubscription(subscription) && subscription?.subscriptionTier) ||
  (hasAccess({ subscription }) ? 'ULTIMATE' : 'FREE');

// Channels temporarily unavailable on the free plan: they can't be connected
// or posted to without a paid plan (or, where the wallet charges for them, a
// top-up). X charges per post.
export const paidOnlyProviders = ['x'];

export const providerNeedsPaidPlan = (identifier?: string | null) =>
  paidOnlyProviders.includes(
    (identifier || '').toLowerCase().split('-')[0]
  );

export const paidOnlyChannelMessage = () =>
  'X is temporarily unavailable on your plan.';

export const paidFeatureMessage = (feature: string) =>
  `${feature} is not part of your plan. Upgrade at ${paywallUrl()} to use it.`;

// When the free trial runs out. `null` means there is nothing to count down:
// either the organization is whitelisted forever, or it is a paying customer,
// whose expiry is just the end of the period they have paid for and moves
// forward on every renewal. Counting that down reads as "your access is about
// to end" to someone who is not going anywhere.
// The same goes for a trial that is over: nobody is told about a trial they are
// not in.
// A TRIAL row counts down while its Stripe trial runs. A BASE row never does:
// its end is in `planStateOf`, not a trial. Other tiers keep the rule of a time
// limited whitelist.
export const trialEndsAt = (org?: AccessOrganization | null) =>
  org?.subscription &&
  (isTrialSubscription(org.subscription) ||
    (isActiveSubscription(org.subscription) &&
      !SCHEDULER_TIERS.includes(org.subscription.subscriptionTier || '') &&
      !isPaidSubscription(org.subscription)))
    ? org.subscription.cancelAt || null
    : null;

// Rounded up, so a fresh 7 day trial reads "7 days left" and not "6".
export const trialDaysLeft = (org?: AccessOrganization | null) => {
  const endsAt = trialEndsAt(org);
  return endsAt
    ? Math.max(0, Math.ceil(dayjs(endsAt).diff(dayjs(), 'hour') / 24))
    : null;
};

export const newTrialCancelAt = () =>
  dayjs().add(trialPeriodDays(), 'day').toDate();

export const HOUR_MS = 3_600_000;

// A free window's Checkout sets the subscription's trial end to the window's
// end, so the first payment is taken then. Stripe takes a trial end only at
// least 48 hours ahead; the Checkout page stays open for an hour, so a window
// that ends sooner than both is charged at Checkout instead.
export const TRIAL_END_LEAD_MS = 48 * HOUR_MS;
export const WINDOW_CHECKOUT_OPEN_MS = HOUR_MS;

// The end of the free window of a workspace that needs a card, as the
// refusals say it ("1 January 2027"), while a card added now is not charged
// before it. Null when it would be charged at Checkout.
const cardNeededChargeDate = (org?: AccessOrganization | null) => {
  const end = org?.subscription?.cancelAt;
  return end &&
    dayjs(end).diff(dayjs()) >= TRIAL_END_LEAD_MS + WINDOW_CHECKOUT_OPEN_MS
    ? dayjs.utc(end).format('D MMMM YYYY')
    : null;
};

// The refusal of a workspace in the `card_needed` state, with where to add
// the card (`where`: "at <url>" or "to carry on").
const cardNeededMessage = (
  org: AccessOrganization | null | undefined,
  where: string
) => {
  const date = cardNeededChargeDate(org);
  return `This workspace needs a card on file to keep working. Add one ${where}${
    date ? `: nothing is charged before ${date}` : ''
  }.`;
};

// The app's refusal of a workspace that cannot use it.
export const trialExpiredMessage = (org?: AccessOrganization | null) =>
  planStateOf(org) === 'card_needed'
    ? cardNeededMessage(org, 'to carry on')
    : 'Your workspace has no active plan. Choose a plan to carry on.';

// The error a post gets when it comes due for a workspace that cannot use
// the app: no plan, or a free window without its card (`card_needed`).
export const planEndedPostMessage = (org?: AccessOrganization | null) =>
  planStateOf(org) === 'card_needed'
    ? 'Failed to post: this workspace needs a card on file.'
    : 'Failed to post: this workspace has no active plan.';

// The plan page a blocked workspace is sent to.
export const paywallPath = '/trial-ended';

// The Plan block in Settings, where a running trial is shown.
export const planSettingsPath = '/settings?tab=plan';

// A trial cap reached (connected channels or posts a month): what the limit
// is and that it lifts with the plan. The app, the public API and the agent
// tools give these same words.
export const trialCapMessage = (section: 'channel' | 'posts_per_month') =>
  `The trial allows ${
    section === 'channel'
      ? `${trialMaxChannels()} channels`
      : `${trialPostsPerMonth()} posts a month`
  } and this workspace has reached it. The limit lifts when the trial ends and the plan starts.`;

// The answer of the public API and the MCP to a workspace that cannot use
// the app: no plan, or a free window without its card (`card_needed`).
export const paywallMessage = (org?: AccessOrganization | null) =>
  planStateOf(org) === 'card_needed'
    ? cardNeededMessage(org, `at ${process.env.FRONTEND_URL}${paywallPath}`)
    : `Your workspace has no active plan. Choose a plan at ${process.env.FRONTEND_URL}${paywallPath} to carry on.`;

// What a session without a plan may still call: reading itself, switching
// workspace, accepting an invite to another workspace, paying, fixing a card,
// cancelling Plus, deleting the account and leaving. Matched like `termsOpenPaths`, by the end of the path. An entry of
// `paywallOpenPrefixes` also opens every path under it.
export const paywallOpenPrefixes = ['/base-plan'];

export const paywallOpenPaths = [
  '/user/self',
  '/user/logout',
  '/user/organizations',
  '/user/change-org',
  '/user/join-org',
  '/user/terms',
  '/user/delete-account',
  '/user/delete-account-info',
  '/wallet',
  '/wallet/plus',
  '/wallet/plus/cancel',
  '/wallet/plus/resume',
  '/wallet/plus/billing',
  ...paywallOpenPrefixes,
];

export const isPaywallOpenPath = (path: string) =>
  paywallOpenPaths.some((open) => path.endsWith(open)) ||
  paywallOpenPrefixes.some((open) => path.includes(`${open}/`));
