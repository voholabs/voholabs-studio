jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.alert',
  () => ({ walletAlert: jest.fn(async () => undefined) })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service',
  () => ({ NotificationService: class {} })
);

import { BASE } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.service';
import { walletAlert } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.alert';
import {
  BasePlanExistsError,
  BasePlanService,
  BasePlanUnavailableError,
  cardInUseMessage,
  noCardMessage,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/base.plan.service';
import { BasePlanRepository } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/base.plan.repository';
import { CARD_EXEMPTIONS } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';

// The base plan against an in-memory workspace and card table and a stub
// Stripe client: nothing leaves the process.

const HOUR = 3_600_000;
const DAY = 86_400_000;
const sec = (ms: number) => Math.floor(ms / 1000);

const SETTINGS: Record<string, string> = {
  [BASE.monthlyPrice]: '900',
  [BASE.annualPrice]: '5900',
  [BASE.currency]: 'GBP',
  [BASE.trialDays]: '7',
  [BASE.slackHours]: '24',
};

const BASE_META = {
  service: 'studio',
  kind: 'base',
  organizationId: 'org-1',
  interval: 'month',
};

// A row as the signup writes it once the paywall is on: TRIAL, already over.
const signupRow = () => ({
  subscriptionTier: 'TRIAL',
  totalChannels: 10,
  provider: 'stripe',
  identifier: 'abcde',
  cancelAt: new Date(Date.now() - HOUR),
  deletedAt: null,
  period: 'MONTHLY',
});

const card = (id: string, fingerprint: string | null, over: any = {}) => ({
  id,
  type: 'card',
  customer: 'cus_b1',
  card: { fingerprint, last4: '4242' },
  ...over,
});

// A card held in a wallet: its fingerprint is the device token's.
const walletCard = (id: string, fingerprint: string, type: string) =>
  card(id, fingerprint, {
    card: { fingerprint, last4: '4242', wallet: { type, dynamic_last4: '1111', [type]: {} } },
  });

// A Stripe subscription as retrieve returns it.
const subscription = (over: Record<string, any> = {}) => {
  const now = Date.now();
  return {
    id: 'sub_1',
    customer: 'cus_b1',
    status: 'trialing',
    trial_end: sec(now + 7 * DAY),
    cancel_at: null,
    cancel_at_period_end: false,
    ended_at: null,
    cancellation_details: null,
    default_payment_method: 'pm_a',
    metadata: { ...BASE_META },
    latest_invoice: { id: 'in_1', amount_paid: 0 },
    items: {
      data: [
        {
          current_period_start: sec(now),
          current_period_end: sec(now + 7 * DAY),
          price: { recurring: { interval: 'month' } },
        },
      ],
    },
    ...over,
  };
};

const build = (
  options: {
    settings?: Record<string, string>;
    row?: any;
    wallet?: any;
    baseCustomerId?: string | null;
    cards?: Record<string, string>;
  } = {}
) => {
  const org: any = {
    id: 'org-1',
    baseCustomerId: options.baseCustomerId === undefined ? null : options.baseCustomerId,
    subscription: options.row === undefined ? signupRow() : options.row,
    wallet: options.wallet || null,
  };
  const cards = new Map<string, string>(Object.entries(options.cards || {}));
  const copy = () => structuredClone(org);
  const repo = {
    organization: jest.fn(async (id: string) => (id === org.id ? copy() : null)),
    organizationByCustomer: jest.fn(async (id: string) =>
      org.baseCustomerId === id ? copy() : null
    ),
    setCustomer: jest.fn(async (_id: string, customerId: string) => {
      if (org.baseCustomerId) return false;
      org.baseCustomerId = customerId;
      return true;
    }),
    writeSubscription: jest.fn(async (_id: string, data: any) => {
      org.subscription = { ...(org.subscription || {}), ...data, deletedAt: null };
      return { id: 'row_1' };
    }),
    cardOwner: jest.fn(async (fingerprint: string) => cards.get(fingerprint)),
    claimCard: jest.fn(async (fingerprint: string, organizationId: string) => {
      const owner = cards.get(fingerprint);
      if (owner) return owner === organizationId ? 'ok' : 'taken';
      cards.set(fingerprint, organizationId);
      return 'ok';
    }),
    cardsOf: jest.fn(async (organizationId: string) =>
      [...cards.entries()].filter(([, o]) => o === organizationId).map(([f]) => f)
    ),
    releaseCards: jest.fn(async (organizationId: string) => {
      let n = 0;
      for (const [f, o] of [...cards.entries()]) {
        if (o === organizationId) {
          cards.delete(f);
          n++;
        }
      }
      return n;
    }),
  };

  const stripeState: {
    sub: any;
    list?: any[];
    customerCard: string | null;
    methods: Record<string, any>;
  } = {
    sub: subscription(),
    customerCard: null,
    methods: { pm_a: card('pm_a', 'fp_a'), pm_b: card('pm_b', 'fp_b') },
  };
  const stripe = {
    customers: {
      create: jest.fn(async () => ({ id: 'cus_b1' })),
      retrieve: jest.fn(async () => ({
        id: 'cus_b1',
        invoice_settings: { default_payment_method: stripeState.customerCard },
      })),
      update: jest.fn(async (_id: string, params: any) => {
        stripeState.customerCard =
          params.invoice_settings?.default_payment_method ?? stripeState.customerCard;
        return {};
      }),
    },
    subscriptions: {
      retrieve: jest.fn(async () => stripeState.sub),
      list: jest.fn(async () => ({
        data: stripeState.list ?? [stripeState.sub].filter(Boolean),
      })),
      update: jest.fn(async (_id: string, params: any) => {
        stripeState.sub = { ...stripeState.sub, ...params };
        return stripeState.sub;
      }),
      cancel: jest.fn(async (_id: string, params: any) => {
        stripeState.sub = {
          ...stripeState.sub,
          status: 'canceled',
          ended_at: sec(Date.now()),
          cancellation_details: params?.cancellation_details,
        };
        return stripeState.sub;
      }),
    },
    checkout: {
      sessions: {
        create: jest.fn(async () => ({ url: 'https://stripe.test/cs_1' })),
        retrieve: jest.fn(async () => ({
          metadata: { ...BASE_META },
          subscription: 'sub_1',
        })),
      },
    },
    paymentMethods: {
      retrieve: jest.fn(async (id: string) => stripeState.methods[id]),
      detach: jest.fn(async (id: string) => {
        stripeState.methods[id] = { ...stripeState.methods[id], customer: null };
        return stripeState.methods[id];
      }),
      list: jest.fn(async () => ({
        data: Object.values(stripeState.methods).filter((m: any) => m.customer),
      })),
    },
    invoices: { retrieve: jest.fn(async (id: string) => ({ id, amount_paid: 0 })) },
    invoicePayments: {
      list: jest.fn(async () => ({
        data: [{ payment: { type: 'payment_intent', payment_intent: 'pi_1' } }],
      })),
    },
    refunds: { create: jest.fn(async () => ({ id: 're_1' })) },
    billingPortal: {
      sessions: {
        create: jest.fn(async () => ({ url: 'https://stripe.test/portal' })),
      },
    },
  };
  const wallet = {
    settings: jest.fn(async () => options.settings || SETTINGS),
    notify: jest.fn(async () => undefined),
    postProviders: jest.fn(async () => ['x']),
    includedPostLimits: jest.fn(async () => ({ posts: 100, linkPosts: 10 })),
    postAllowanceUsage: jest.fn(async () => [] as any[]),
  };
  const service = new BasePlanService(
    wallet as any,
    { stripe } as any,
    repo as any
  );
  return { service, repo, stripe, stripeState, wallet, org, cards };
};

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  process.env.WALLET_STRIPE_SECRET_KEY = 'sk_test_x';
  process.env.FRONTEND_URL = 'https://studio.test';
  delete process.env.PAYWALL_ENFORCED;
  delete process.env.STRIPE_PUBLISHABLE_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.TRIAL_MAX_CHANNELS;
  delete process.env.TRIAL_POSTS_PER_MONTH;
  delete process.env.WINDOW_CARD_REQUIRED_FROM;
  (walletAlert as jest.Mock).mockClear();
});

afterAll(() => {
  process.env = ORIGINAL_ENV;
});

describe('offer', () => {
  it('is read from the settings, with the trial caps', async () => {
    const { service } = build();
    expect(await service.offer()).toEqual({
      currency: 'GBP',
      monthly: 900,
      yearly: 5900,
      trialDays: 7,
      trialLimits: { channels: 10, postsPerMonth: 100 },
      includedPosts: {
        providers: ['x'],
        postsPerMonth: 100,
        linkPostsPerMonth: 10,
      },
    });
  });

  it('is not offered when a setting is missing', async () => {
    for (const key of Object.keys(SETTINGS)) {
      const settings = { ...SETTINGS };
      delete settings[key];
      expect(await build({ settings }).service.offer()).toBeNull();
    }
  });

  it('is not offered without wallet payments', async () => {
    delete process.env.WALLET_STRIPE_SECRET_KEY;
    expect(await build().service.offer()).toBeNull();
  });
});

describe('createCheckout', () => {
  const checkout = (service: BasePlanService, interval: 'month' | 'year' = 'month') =>
    service.createCheckout({
      organizationId: 'org-1',
      email: 'a@example.com',
      name: 'Acme',
      interval,
      returnUrl: 'https://studio.test/trial-ended',
    });

  it('starts the trial for a new workspace, cards only, on its own customer', async () => {
    const { service, stripe, stripeState, org } = build();
    stripeState.list = [];
    expect(await checkout(service)).toEqual({ url: 'https://stripe.test/cs_1' });
    expect(stripe.customers.create).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { service: 'studio', kind: 'base', organizationId: 'org-1' },
      }),
      expect.objectContaining({ idempotencyKey: expect.stringMatching(/^base-customer:org-1:/) })
    );
    expect(org.baseCustomerId).toBe('cus_b1');
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params).toMatchObject({
      mode: 'subscription',
      customer: 'cus_b1',
      payment_method_collection: 'always',
      payment_method_types: ['card'],
      wallet_options: { link: { display: 'never' } },
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'gbp',
            unit_amount: 900,
            recurring: { interval: 'month' },
          },
        },
      ],
      subscription_data: {
        trial_period_days: 7,
        trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
        metadata: expect.objectContaining({ service: 'studio', kind: 'base', trial: '1' }),
      },
      success_url:
        'https://studio.test/trial-ended?base=success&session_id={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://studio.test/trial-ended?base=cancelled',
    });
    expect(params.payment_method_configuration).toBeUndefined();
  });

  it('charges the yearly price for a year', async () => {
    const { service, stripe, stripeState } = build();
    stripeState.list = [];
    await checkout(service, 'year');
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.line_items[0].price_data).toMatchObject({
      unit_amount: 5900,
      recurring: { interval: 'year' },
    });
  });

  it('uses the payment method configuration when one is set', async () => {
    const { service, stripe, stripeState } = build({
      settings: { ...SETTINGS, [BASE.paymentMethodConfiguration]: 'pmc_card' },
    });
    stripeState.list = [];
    await checkout(service);
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.payment_method_configuration).toBe('pmc_card');
    expect(params.payment_method_types).toBeUndefined();
    expect(params.wallet_options).toBeUndefined();
  });

  it('lets a promotion code be entered on the monthly and the yearly plan', async () => {
    const monthly = build();
    monthly.stripeState.list = [];
    await checkout(monthly.service, 'month');
    expect(
      (monthly.stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0]
        .allow_promotion_codes
    ).toBe(true);
    const yearly = build();
    yearly.stripeState.list = [];
    await checkout(yearly.service, 'year');
    expect(
      (yearly.stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0]
        .allow_promotion_codes
    ).toBe(true);
  });

  it('gives no trial to an existing workspace (a window row): the first payment waits for the window end', async () => {
    const until = new Date(Date.now() + 30 * DAY);
    const { service, stripe, stripeState } = build({ row: windowRow(until) });
    stripeState.list = [];
    await checkout(service);
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.subscription_data.trial_period_days).toBeUndefined();
    expect(params.subscription_data.trial_end).toBe(sec(until.getTime()));
    expect(params.subscription_data.trial_settings).toEqual({
      end_behavior: { missing_payment_method: 'cancel' },
    });
    expect(params.subscription_data.metadata).toMatchObject({ trial: '0', window: '1' });
    expect(params.metadata).toMatchObject({ trial: '0', window: '1' });
    expect(params.payment_method_collection).toBe('always');
    // Closed within the hour, so Stripe never sees a trial end under 48 hours.
    expect(params.expires_at).toBeGreaterThan(sec(Date.now()));
    expect(params.expires_at).toBeLessThanOrEqual(sec(Date.now() + HOUR));
  });

  it('charges a window at once when it ends within 48 hours (plus the hour Checkout stays open)', async () => {
    for (const hours of [1, 47, 48.5]) {
      const { service, stripe, stripeState } = build({
        row: windowRow(new Date(Date.now() + hours * HOUR)),
      });
      stripeState.list = [];
      await checkout(service);
      const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
      expect(params.subscription_data.trial_end).toBeUndefined();
      expect(params.subscription_data.trial_period_days).toBeUndefined();
      expect(params.subscription_data.metadata.window).toBeUndefined();
      expect(params.expires_at).toBeUndefined();
    }
  });

  it('gives no second trial once a base subscription existed', async () => {
    const { service, stripe, stripeState } = build({ baseCustomerId: 'cus_b1' });
    stripeState.list = [subscription({ status: 'canceled' })];
    await checkout(service);
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.subscription_data.trial_period_days).toBeUndefined();
  });

  it('still gives the trial when the only earlier subscription was a refused card', async () => {
    const { service, stripe, stripeState } = build({ baseCustomerId: 'cus_b1' });
    stripeState.list = [
      subscription({
        status: 'canceled',
        cancellation_details: { comment: 'card_in_use' },
      }),
    ];
    await checkout(service);
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.subscription_data.trial_period_days).toBe(7);
  });

  it('refuses a workspace whose plan already includes Studio', async () => {
    const rows = [
      // Whitelisted forever, Apex, and an exempt forever BASE row.
      { subscriptionTier: 'ULTIMATE', cancelAt: null },
      { subscriptionTier: 'ULTIMATE', cancelAt: new Date(Date.now() + DAY), identifier: 'apex-stripe' },
      { subscriptionTier: 'BASE', cancelAt: null },
    ];
    for (const row of rows) {
      const { service, stripe } = build({
        row: { ...signupRow(), ...row },
      });
      await expect(checkout(service)).rejects.toThrow(
        'This workspace already has a plan that includes Studio.'
      );
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    }
  });

  it('refuses a workspace with Plus', async () => {
    const { service, stripe } = build({
      wallet: {
        plusSubscriptionId: 'sub_plus',
        plusStatus: 'active',
        plusPeriodEnd: new Date(Date.now() + 10 * DAY),
        frozenAt: null,
      },
    });
    const err = await checkout(service).catch((e) => e);
    expect(err).toBeInstanceOf(BasePlanUnavailableError);
    expect(err.message).toBe('Studio is included with your Plus subscription.');
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('refuses when the plan is not offered', async () => {
    const { service } = build({ settings: {} });
    await expect(checkout(service)).rejects.toThrow('The plan is not available yet.');
  });

  it('refuses a second subscription while one is open, with a 409 error', async () => {
    const { service, stripeState } = build({
      baseCustomerId: 'cus_b1',
      row: {
        ...signupRow(),
        provider: 'studio-stripe',
        identifier: 'sub_1',
        cancelAt: new Date(Date.now() + 8 * DAY),
      },
    });
    stripeState.sub = subscription({ status: 'trialing' });
    await expect(checkout(service)).rejects.toBeInstanceOf(BasePlanExistsError);
    stripeState.sub = subscription({ status: 'past_due' });
    await expect(checkout(service)).rejects.toThrow(/payment failed/);
  });

  it('lets a workspace subscribe again once its subscription has ended, without a trial', async () => {
    const { service, stripe, stripeState } = build({
      baseCustomerId: 'cus_b1',
      row: {
        ...signupRow(),
        provider: 'studio-stripe',
        identifier: 'sub_1',
        cancelAt: new Date(Date.now() - DAY),
      },
    });
    stripeState.sub = subscription({ status: 'canceled', ended_at: sec(Date.now() - DAY) });
    await checkout(service);
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.subscription_data.trial_period_days).toBeUndefined();
  });
});

const windowRow = (cancelAt: Date) => ({
  subscriptionTier: 'BASE',
  totalChannels: 1000000,
  provider: 'stripe',
  identifier: 'abcde',
  cancelAt,
  deletedAt: null,
  period: 'MONTHLY',
});

describe('free window subscription', () => {
  // An existing workspace, free until the window's end, that subscribed early:
  // Stripe holds the subscription in a trial that ends with the window.
  const UNTIL = () => new Date(Math.floor((Date.now() + 30 * DAY) / 1000) * 1000);
  const setup = (over: any = {}) => {
    const until = UNTIL();
    const built = build({ baseCustomerId: 'cus_b1', row: windowRow(until), ...over });
    built.stripeState.sub = subscription({
      trial_end: sec(until.getTime()),
      metadata: { ...BASE_META, trial: '0', window: '1' },
    });
    return { ...built, until };
  };
  const paid = (end = sec(Date.now() + 30 * DAY)) =>
    subscription({
      status: 'active',
      trial_end: null,
      metadata: { ...BASE_META, trial: '0', window: '1' },
      items: {
        data: [
          {
            current_period_start: sec(Date.now()),
            current_period_end: end,
            price: { recurring: { interval: 'month' } },
          },
        ],
      },
    });

  it('keeps the window while trialing: BASE, no caps, open to the window end', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service, org, until, cards } = setup();
    expect(await service.syncSubscription('sub_1')).toEqual({});
    expect(org.subscription).toMatchObject({
      subscriptionTier: 'BASE',
      totalChannels: 1000000,
      provider: 'studio-stripe-window',
      identifier: 'sub_1',
      cancelAt: new Date(until.getTime() + 24 * HOUR),
    });
    expect(cards.get('fp_a')).toBe('org-1');
    const state = await service.plan('org-1');
    expect(state).toMatchObject({
      state: 'window',
      blocked: false,
      windowSubscribed: true,
      endsAt: until.toISOString(),
      trialEligible: false,
      firstChargeAt: null,
      subscription: {
        status: 'trialing',
        nextChargeAt: until.toISOString(),
        cancelsAt: null,
      },
    });
  });

  it('refuses a second Checkout while the window subscription is on', async () => {
    const { service, stripe } = setup();
    await service.syncSubscription('sub_1');
    await expect(
      service.createCheckout({
        organizationId: 'org-1',
        interval: 'month',
        returnUrl: 'https://studio.test/trial-ended',
      })
    ).rejects.toBeInstanceOf(BasePlanExistsError);
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('the first charge at the window end turns it into the paid plan', async () => {
    const { service, stripeState, org } = setup();
    await service.syncSubscription('sub_1');
    const end = sec(Date.now() + 30 * DAY);
    stripeState.sub = paid(end);
    await service.syncSubscription('sub_1');
    expect(org.subscription).toMatchObject({
      subscriptionTier: 'BASE',
      totalChannels: 1000000,
      provider: 'studio-stripe',
      identifier: 'sub_1',
      cancelAt: new Date(end * 1000 + 24 * HOUR),
    });
    expect((await service.plan('org-1')).state).toBe('paid');
  });

  it('cancel ends a window subscription at once: nothing charged, the window waits for a card with its date', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service, stripe, org, until } = setup();
    await service.syncSubscription('sub_1');
    expect((await service.plan('org-1')).blocked).toBe(false);
    await service.setCancelled('org-1', true);
    expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1', {
      cancellation_details: { comment: 'window_cancelled' },
    });
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(org.subscription).toMatchObject({
      subscriptionTier: 'BASE',
      totalChannels: 1000000,
      provider: 'stripe',
      cancelAt: until,
    });
    expect(await service.plan('org-1')).toMatchObject({
      state: 'card_needed',
      blocked: true,
      windowSubscribed: false,
      endsAt: until.toISOString(),
      firstChargeAt: until.toISOString(),
      trialEligible: false,
      refused: null,
      offer: { monthly: 900, yearly: 5900 },
    });
    // Nothing is left to resume.
    await expect(service.setCancelled('org-1', false)).rejects.toBeInstanceOf(
      BasePlanUnavailableError
    );
  });

  it('a card can be added again after every cancel, each time free until the window end', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service, stripe, stripeState, org, until } = setup();
    await service.syncSubscription('sub_1');
    for (const id of ['sub_2', 'sub_3']) {
      await service.setCancelled('org-1', true);
      expect((await service.plan('org-1')).state).toBe('card_needed');
      (stripe.checkout.sessions.create as jest.Mock).mockClear();
      await service.createCheckout({
        organizationId: 'org-1',
        interval: 'month',
        returnUrl: 'https://studio.test/trial-ended',
      });
      const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
      expect(params.subscription_data.trial_end).toBe(sec(until.getTime()));
      expect(params.subscription_data.trial_period_days).toBeUndefined();
      expect(params.subscription_data.metadata).toMatchObject({ trial: '0', window: '1' });
      // The same card is this workspace's already.
      stripeState.sub = subscription({
        id,
        trial_end: sec(until.getTime()),
        metadata: { ...BASE_META, trial: '0', window: '1' },
      });
      expect(await service.syncSubscription(id)).toEqual({});
      expect(org.subscription).toMatchObject({ provider: 'studio-stripe-window', identifier: id });
      expect(await service.plan('org-1')).toMatchObject({
        state: 'window',
        blocked: false,
        windowSubscribed: true,
      });
    }
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  it('with the paywall off, a cancelled window subscription leaves the window open as before', async () => {
    const { service, until } = setup();
    await service.syncSubscription('sub_1');
    await service.setCancelled('org-1', true);
    expect(await service.plan('org-1')).toMatchObject({
      state: 'window',
      blocked: false,
      endsAt: until.toISOString(),
      cardNeededFrom: null,
    });
  });

  it('a window subscription set to end with the window can still be kept', async () => {
    const { service, stripe, stripeState } = setup();
    await service.syncSubscription('sub_1');
    stripeState.sub = { ...stripeState.sub, cancel_at_period_end: true };
    await service.setCancelled('org-1', false);
    expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', {
      cancel_at_period_end: false,
    });
  });

  it('cancelled at Stripe before the window end keeps the window to its date, and can subscribe again', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service, stripe, stripeState, org, until } = setup();
    await service.syncSubscription('sub_1');
    stripeState.sub = {
      ...stripeState.sub,
      status: 'canceled',
      ended_at: sec(Date.now()),
    };
    await service.syncSubscription('sub_1');
    expect(org.subscription).toMatchObject({ provider: 'stripe', cancelAt: until });
    const state = await service.plan('org-1');
    expect(state).toMatchObject({
      state: 'card_needed',
      blocked: true,
      windowSubscribed: false,
      endsAt: until.toISOString(),
      firstChargeAt: until.toISOString(),
    });
    await service.createCheckout({
      organizationId: 'org-1',
      interval: 'month',
      returnUrl: 'https://studio.test/trial-ended',
    });
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.subscription_data.trial_end).toBe(sec(until.getTime()));
  });

  it('a declined card at the window end blocks at once', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service, stripeState, org } = setup();
    await service.syncSubscription('sub_1');
    stripeState.sub = { ...paid(), status: 'past_due' };
    await service.syncSubscription('sub_1');
    expect(org.subscription.cancelAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(org.subscription.provider).toBe('studio-stripe');
    expect(await service.plan('org-1')).toMatchObject({
      state: 'none',
      blocked: true,
      windowSubscribed: false,
      subscription: { paymentFailed: true },
    });
  });

  it('a refused card cancels the subscription and leaves the window as it was', async () => {
    const { service, stripe, org, repo } = setup({ cards: { fp_a: 'org-2' } });
    const before = structuredClone(org.subscription);
    expect(await service.syncSubscription('sub_1')).toEqual({ refused: 'card_in_use' });
    expect(stripe.subscriptions.cancel).toHaveBeenCalled();
    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(repo.writeSubscription).not.toHaveBeenCalled();
    expect(org.subscription).toEqual(before);
    // The cancellation's own event changes nothing either.
    await service.syncSubscription('sub_1');
    expect(org.subscription).toEqual(before);
    expect(await service.plan('org-1')).toMatchObject({
      state: 'window',
      refused: 'card_in_use',
      windowSubscribed: false,
    });
  });

  it('a refused card leaves a window without a card blocked', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service, stripe, repo } = setup({ cards: { fp_a: 'org-2' } });
    expect(await service.syncSubscription('sub_1')).toEqual({ refused: 'card_in_use' });
    expect(stripe.subscriptions.cancel).toHaveBeenCalled();
    expect(repo.writeSubscription).not.toHaveBeenCalled();
    expect(await service.plan('org-1')).toMatchObject({
      state: 'card_needed',
      blocked: true,
      refused: 'card_in_use',
      windowSubscribed: false,
    });
  });

  it('a wallet card cancels the window subscription and leaves the window as it was', async () => {
    const { service, stripe, stripeState, org, repo } = setup();
    stripeState.methods.pm_a = walletCard('pm_a', 'fp_w', 'apple_pay');
    const before = structuredClone(org.subscription);
    expect(await service.syncSubscription('sub_1')).toEqual({ refused: 'no_card' });
    expect(stripe.subscriptions.cancel).toHaveBeenCalled();
    expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('pm_a');
    expect(repo.writeSubscription).not.toHaveBeenCalled();
    expect(org.subscription).toEqual(before);
  });

  it('shows the pay-today terms inside the last 48 hours of a window', async () => {
    const until = new Date(Date.now() + 40 * HOUR);
    const { service } = build({ row: windowRow(until) });
    expect(await service.plan('org-1')).toMatchObject({
      state: 'window',
      windowSubscribed: false,
      firstChargeAt: null,
      endsAt: until.toISOString(),
    });
  });

  it('never applies to Plus or an included plan, and never to a new workspace', async () => {
    const plus = build({
      row: windowRow(UNTIL()),
      wallet: {
        plusSubscriptionId: 'sub_plus',
        plusStatus: 'active',
        plusPeriodEnd: new Date(Date.now() + 10 * DAY),
        frozenAt: null,
      },
    });
    expect((await plus.service.plan('org-1')).firstChargeAt).toBeNull();
    const included = build({ row: { ...windowRow(UNTIL()), cancelAt: null } });
    expect((await included.service.plan('org-1')).firstChargeAt).toBeNull();
    const signup = build();
    signup.stripeState.list = [];
    expect((await signup.service.plan('org-1')).firstChargeAt).toBeNull();
    await signup.service.createCheckout({
      organizationId: 'org-1',
      interval: 'month',
      returnUrl: 'https://studio.test/trial-ended',
    });
    const params = (signup.stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.subscription_data.trial_period_days).toBe(7);
    expect(params.subscription_data.trial_end).toBeUndefined();
    expect(params.subscription_data.metadata.window).toBeUndefined();
  });
});

describe('a window without a card, with the paywall on', () => {
  const UNTIL = () => new Date(Math.floor((Date.now() + 30 * DAY) / 1000) * 1000);
  const checkout = (service: BasePlanService) =>
    service.createCheckout({
      organizationId: 'org-1',
      interval: 'year',
      returnUrl: 'https://studio.test/trial-ended',
    });

  beforeEach(() => {
    process.env.PAYWALL_ENFORCED = 'true';
    delete process.env.WINDOW_CARD_REQUIRED_FROM;
  });
  afterEach(() => {
    delete process.env.WINDOW_CARD_REQUIRED_FROM;
  });

  it('is blocked, with the window Checkout on offer and no trial', async () => {
    const until = UNTIL();
    const { service, stripe, stripeState } = build({ row: windowRow(until) });
    stripeState.list = [];
    expect(await service.plan('org-1')).toMatchObject({
      state: 'card_needed',
      blocked: true,
      endsAt: until.toISOString(),
      firstChargeAt: until.toISOString(),
      trialEligible: false,
      windowSubscribed: false,
      cardNeededFrom: null,
      offer: { currency: 'GBP', monthly: 900, yearly: 5900 },
    });
    expect((await service.plan('org-1', { superAdmin: true })).blocked).toBe(false);
    await checkout(service);
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.subscription_data.trial_end).toBe(sec(until.getTime()));
    expect(params.subscription_data.trial_period_days).toBeUndefined();
    expect(params.subscription_data.metadata).toMatchObject({
      trial: '0',
      window: '1',
      interval: 'year',
      price: '5900',
    });
  });

  it('opens as soon as the card is added, uncapped and charged nothing', async () => {
    const until = UNTIL();
    const { service, stripeState, org } = build({
      row: windowRow(until),
      baseCustomerId: 'cus_b1',
    });
    stripeState.sub = subscription({
      trial_end: sec(until.getTime()),
      metadata: { ...BASE_META, trial: '0', window: '1' },
    });
    expect(await service.confirmCheckout('org-1', 'cs_1')).toEqual({ found: true });
    expect(org.subscription).toMatchObject({
      subscriptionTier: 'BASE',
      totalChannels: 1000000,
      provider: 'studio-stripe-window',
    });
    expect(await service.plan('org-1')).toMatchObject({
      state: 'window',
      blocked: false,
      windowSubscribed: true,
      endsAt: until.toISOString(),
    });
  });

  it('is charged at Checkout inside the last 49 hours of the window', async () => {
    const until = new Date(Date.now() + 40 * HOUR);
    const { service, stripe, stripeState } = build({ row: windowRow(until) });
    stripeState.list = [];
    expect(await service.plan('org-1')).toMatchObject({
      state: 'card_needed',
      blocked: true,
      firstChargeAt: null,
      endsAt: until.toISOString(),
    });
    await checkout(service);
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.subscription_data.trial_end).toBeUndefined();
    expect(params.subscription_data.trial_period_days).toBeUndefined();
  });

  it('after the window end is a workspace without a plan, offered the subscription without a trial', async () => {
    const { service, stripe, stripeState } = build({
      row: windowRow(new Date(Date.now() - HOUR)),
    });
    stripeState.list = [];
    expect(await service.plan('org-1')).toMatchObject({
      state: 'none',
      blocked: true,
      firstChargeAt: null,
      trialEligible: false,
    });
    await checkout(service);
    const params = (stripe.checkout.sessions.create as jest.Mock).mock.calls[0][0];
    expect(params.subscription_data.trial_end).toBeUndefined();
    expect(params.subscription_data.trial_period_days).toBeUndefined();
  });

  it('waits for WINDOW_CARD_REQUIRED_FROM when it is set to a later moment', async () => {
    const until = UNTIL();
    const from = new Date(Date.now() + 5 * DAY);
    process.env.WINDOW_CARD_REQUIRED_FROM = from.toISOString();
    const { service, stripeState } = build({ row: windowRow(until) });
    stripeState.list = [];
    expect(await service.plan('org-1')).toMatchObject({
      state: 'window',
      blocked: false,
      endsAt: until.toISOString(),
      cardNeededFrom: from.toISOString(),
    });
    process.env.WINDOW_CARD_REQUIRED_FROM = new Date(Date.now() - DAY).toISOString();
    expect(await service.plan('org-1')).toMatchObject({
      state: 'card_needed',
      blocked: true,
      cardNeededFrom: null,
    });
  });

  it('leaves Plus, forever rows, the legacy plan and Apex open, without a card', async () => {
    const plusWallet = {
      plusSubscriptionId: 'sub_plus',
      plusStatus: 'active',
      plusPeriodEnd: new Date(Date.now() + 10 * DAY),
      frozenAt: null,
    };
    const rows: Array<[string, any, any, string]> = [
      ['window with Plus', windowRow(UNTIL()), plusWallet, 'plus'],
      ['exempt BASE forever', { ...windowRow(UNTIL()), cancelAt: null }, null, 'included'],
      ['legacy forever', { ...windowRow(UNTIL()), subscriptionTier: 'ULTIMATE', cancelAt: null }, null, 'included'],
      [
        'apex',
        { ...windowRow(UNTIL()), subscriptionTier: 'ULTIMATE', identifier: 'apex-stripe' },
        null,
        'included',
      ],
    ];
    for (const [, row, wallet, state] of rows) {
      const { service, stripeState } = build({ row, wallet });
      stripeState.list = [];
      expect(await service.plan('org-1')).toMatchObject({ state, blocked: false });
      await expect(checkout(service)).rejects.toBeInstanceOf(BasePlanUnavailableError);
    }
  });
});

describe('syncSubscription', () => {
  it('records a running trial as TRIAL with the caps, until the trial ends plus the slack', async () => {
    const { service, stripeState, org, cards } = build({ baseCustomerId: 'cus_b1' });
    const sub = subscription();
    stripeState.sub = sub;
    expect(await service.syncSubscription('sub_1')).toEqual({});
    expect(org.subscription).toMatchObject({
      subscriptionTier: 'TRIAL',
      totalChannels: 10,
      provider: 'studio-stripe',
      identifier: 'sub_1',
      period: 'MONTHLY',
      cancelAt: new Date(sub.trial_end * 1000 + 24 * HOUR),
    });
    expect(cards.get('fp_a')).toBe('org-1');
  });

  it('records the paid plan as BASE without caps, until the period ends plus the slack', async () => {
    const { service, stripeState, org } = build({ baseCustomerId: 'cus_b1' });
    await service.syncSubscription('sub_1');
    const end = sec(Date.now() + 30 * DAY);
    stripeState.sub = subscription({
      status: 'active',
      trial_end: null,
      items: {
        data: [
          {
            current_period_start: sec(Date.now()),
            current_period_end: end,
            price: { recurring: { interval: 'month' } },
          },
        ],
      },
    });
    await service.syncSubscription('sub_1');
    expect(org.subscription).toMatchObject({
      subscriptionTier: 'BASE',
      totalChannels: 1000000,
      provider: 'studio-stripe',
      identifier: 'sub_1',
      cancelAt: new Date(end * 1000 + 24 * HOUR),
    });
  });

  it('records a yearly plan as YEARLY', async () => {
    const { service, stripeState, org } = build({ baseCustomerId: 'cus_b1' });
    stripeState.sub = subscription({
      status: 'active',
      metadata: { ...BASE_META, interval: 'year' },
      items: {
        data: [
          {
            current_period_start: sec(Date.now()),
            current_period_end: sec(Date.now() + 365 * DAY),
            price: { recurring: { interval: 'year' } },
          },
        ],
      },
    });
    await service.syncSubscription('sub_1');
    expect(org.subscription).toMatchObject({ subscriptionTier: 'BASE', period: 'YEARLY' });
  });

  it('cancel during the trial keeps access to the trial end, then closes it', async () => {
    const { service, stripe, stripeState, org } = build({ baseCustomerId: 'cus_b1' });
    const sub = subscription();
    stripeState.sub = sub;
    await service.syncSubscription('sub_1');
    await service.setCancelled('org-1', true);
    expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', {
      cancel_at_period_end: true,
    });
    expect(org.subscription.cancelAt.getTime()).toBeGreaterThan(Date.now());
    const state = await service.plan('org-1');
    expect(state.subscription).toMatchObject({
      status: 'trialing',
      nextChargeAt: null,
      cancelsAt: new Date(sub.trial_end * 1000).toISOString(),
    });
    // The trial ends: Stripe cancels it, nothing was charged.
    stripeState.sub = { ...stripeState.sub, status: 'canceled', ended_at: sub.trial_end };
    await service.syncSubscription('sub_1');
    expect(org.subscription.cancelAt).toEqual(new Date(sub.trial_end * 1000));
    expect(org.subscription.subscriptionTier).toBe('TRIAL');
  });

  it('a declined card at the trial end closes the row at once; a paid retry opens it', async () => {
    const { service, stripeState, org } = build({ baseCustomerId: 'cus_b1' });
    await service.syncSubscription('sub_1');
    stripeState.sub = subscription({ status: 'past_due' });
    await service.syncSubscription('sub_1');
    expect(org.subscription.subscriptionTier).toBe('TRIAL');
    expect(org.subscription.cancelAt.getTime()).toBeLessThanOrEqual(Date.now());
    const state = await service.plan('org-1');
    expect(state).toMatchObject({
      state: 'none',
      subscription: { status: 'past_due', paymentFailed: true },
    });
    stripeState.sub = subscription({
      status: 'active',
      items: {
        data: [
          {
            current_period_start: sec(Date.now()),
            current_period_end: sec(Date.now() + 30 * DAY),
            price: { recurring: { interval: 'month' } },
          },
        ],
      },
    });
    await service.syncSubscription('sub_1');
    expect(org.subscription.subscriptionTier).toBe('BASE');
    expect(org.subscription.cancelAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('a failed renewal closes a paid row at once, and never moves an end later', async () => {
    const { service, stripeState, org } = build({ baseCustomerId: 'cus_b1' });
    stripeState.sub = subscription({ status: 'active' });
    await service.syncSubscription('sub_1');
    stripeState.sub = subscription({ status: 'past_due' });
    await service.syncSubscription('sub_1');
    const closedAt = org.subscription.cancelAt.getTime();
    expect(closedAt).toBeLessThanOrEqual(Date.now());
    expect(org.subscription.subscriptionTier).toBe('BASE');
    await new Promise((r) => setTimeout(r, 5));
    await service.syncSubscription('sub_1');
    expect(org.subscription.cancelAt.getTime()).toBe(closedAt);
  });

  it('refuses a card claimed by another workspace on the trial path: cancelled, detached, nothing recorded', async () => {
    const { service, stripe, stripeState, org, repo } = build({
      baseCustomerId: 'cus_b1',
      cards: { fp_a: 'org-2' },
    });
    const before = structuredClone(org.subscription);
    expect(await service.syncSubscription('sub_1')).toEqual({ refused: 'card_in_use' });
    expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(
      'sub_1',
      { cancellation_details: { comment: 'card_in_use' } },
      { idempotencyKey: 'base-refuse:sub_1:card_in_use' }
    );
    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('pm_a');
    expect(repo.writeSubscription).not.toHaveBeenCalled();
    expect(org.subscription).toEqual(before);
    // The page shows the refusal afterwards, and the trial is still offered.
    stripeState.list = [stripeState.sub];
    expect(await service.plan('org-1')).toMatchObject({
      state: 'none',
      refused: 'card_in_use',
      trialEligible: true,
    });
  });

  it('refuses a claimed card on the paid path and refunds the first payment in full', async () => {
    const { service, stripe, stripeState, repo } = build({
      baseCustomerId: 'cus_b1',
      cards: { fp_a: 'org-2' },
      row: { ...signupRow(), subscriptionTier: 'BASE' },
    });
    stripeState.sub = subscription({
      status: 'active',
      latest_invoice: { id: 'in_9', amount_paid: 900 },
    });
    expect(await service.syncSubscription('sub_1')).toEqual({ refused: 'card_in_use' });
    expect(stripe.subscriptions.cancel).toHaveBeenCalled();
    expect(stripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: 'pi_1' }),
      { idempotencyKey: 'base-refund:in_9:pi_1' }
    );
    expect(repo.writeSubscription).not.toHaveBeenCalled();
  });

  it('refuses a payment method without a card fingerprint', async () => {
    const { service, stripe, stripeState, repo } = build({ baseCustomerId: 'cus_b1' });
    stripeState.methods.pm_a = { id: 'pm_a', type: 'link', customer: 'cus_b1' };
    expect(await service.syncSubscription('sub_1')).toEqual({ refused: 'no_card' });
    expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(
      'sub_1',
      { cancellation_details: { comment: 'no_card' } },
      { idempotencyKey: 'base-refuse:sub_1:no_card' }
    );
    expect(repo.writeSubscription).not.toHaveBeenCalled();
  });

  it('refuses a wallet card at the trial start (Apple Pay, Google Pay, Link): cancelled, detached, nothing recorded', async () => {
    for (const type of ['apple_pay', 'google_pay', 'link', 'samsung_pay']) {
      const { service, stripe, stripeState, org, repo, cards } = build({
        baseCustomerId: 'cus_b1',
      });
      stripeState.methods.pm_a = walletCard('pm_a', 'fp_w', type);
      const before = structuredClone(org.subscription);
      expect(await service.syncSubscription('sub_1')).toEqual({ refused: 'no_card' });
      expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(
        'sub_1',
        { cancellation_details: { comment: 'no_card' } },
        { idempotencyKey: 'base-refuse:sub_1:no_card' }
      );
      expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('pm_a');
      expect(stripe.refunds.create).not.toHaveBeenCalled();
      expect(repo.writeSubscription).not.toHaveBeenCalled();
      expect(org.subscription).toEqual(before);
      expect(cards.has('fp_w')).toBe(false);
      // Not a trial used up: the page shows the refusal and offers it again.
      stripeState.list = [stripeState.sub];
      expect(await service.plan('org-1')).toMatchObject({
        refused: 'no_card',
        trialEligible: true,
      });
    }
  });

  it('refuses a wallet card on a subscribe without a trial and refunds the first payment', async () => {
    const { service, stripe, stripeState, repo } = build({
      baseCustomerId: 'cus_b1',
      row: { ...signupRow(), subscriptionTier: 'BASE' },
    });
    stripeState.methods.pm_a = walletCard('pm_a', 'fp_w', 'google_pay');
    stripeState.sub = subscription({
      status: 'active',
      trial_end: null,
      latest_invoice: { id: 'in_9', amount_paid: 900 },
    });
    expect(await service.confirmCheckout('org-1', 'cs_1')).toEqual({
      found: true,
      refused: 'no_card',
    });
    expect(stripe.subscriptions.cancel).toHaveBeenCalled();
    expect(stripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: 'pi_1' }),
      { idempotencyKey: 'base-refund:in_9:pi_1' }
    );
    expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('pm_a');
    expect(repo.writeSubscription).not.toHaveBeenCalled();
  });

  it('a wallet card set in the portal on an active plan is detached and the claimed card put back', async () => {
    const { service, stripe, stripeState, org, wallet, cards } = build({
      baseCustomerId: 'cus_b1',
    });
    stripeState.sub = subscription({ status: 'active' });
    await service.syncSubscription('sub_1');
    expect(cards.get('fp_a')).toBe('org-1');
    // Apple Pay added on the portal's card page, the same card underneath.
    stripeState.methods.pm_b = walletCard('pm_b', 'fp_w', 'apple_pay');
    stripeState.customerCard = 'pm_b';
    await expect(
      service.handleEvent({
        id: 'evt_cu',
        type: 'customer.updated',
        data: {
          object: { id: 'cus_b1', metadata: { service: 'studio', kind: 'base' } },
          previous_attributes: { invoice_settings: {} },
        },
      } as any)
    ).resolves.toEqual({ ok: true });
    expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('pm_b');
    expect(stripeState.customerCard).toBe('pm_a');
    expect(stripeState.sub.default_payment_method).toBe('pm_a');
    expect(cards.has('fp_w')).toBe(false);
    expect(wallet.notify).toHaveBeenCalledWith(
      'org-1',
      'Card not accepted',
      noCardMessage(),
      'fail'
    );
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(org.subscription).toMatchObject({ subscriptionTier: 'BASE', identifier: 'sub_1' });
    expect(org.subscription.cancelAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('a wallet card set in the portal while past due is refused and never left to pay', async () => {
    const { service, stripe, stripeState, org, wallet } = build({ baseCustomerId: 'cus_b1' });
    await service.syncSubscription('sub_1');
    stripeState.sub = subscription({ status: 'past_due' });
    await service.syncSubscription('sub_1');
    (stripe.subscriptions.update as jest.Mock).mockClear();
    stripeState.methods.pm_b = walletCard('pm_b', 'fp_w', 'link');
    stripeState.customerCard = 'pm_b';
    await expect(service.syncSubscription('sub_1')).resolves.toEqual({});
    expect(stripe.subscriptions.update).not.toHaveBeenCalledWith('sub_1', {
      default_payment_method: 'pm_b',
    });
    expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('pm_b');
    expect(stripeState.customerCard).toBe('pm_a');
    expect(stripeState.sub.default_payment_method).toBe('pm_a');
    expect(wallet.notify).toHaveBeenCalledWith(
      'org-1',
      'Card not accepted',
      noCardMessage(),
      'fail'
    );
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(org.subscription.cancelAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('a card swapped in the portal to one that is taken is detached and the claimed card put back', async () => {
    const { service, stripe, stripeState, org, wallet } = build({ baseCustomerId: 'cus_b1' });
    await service.syncSubscription('sub_1');
    stripeState.customerCard = 'pm_b';
    stripeState.sub = { ...stripeState.sub, default_payment_method: 'pm_b' };
    // fp_b belongs to another workspace.
    await (service as any)._repository.claimCard('fp_b', 'org-2');
    await service.syncSubscription('sub_1');
    expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('pm_b');
    expect(stripe.customers.update).toHaveBeenCalledWith('cus_b1', {
      invoice_settings: { default_payment_method: 'pm_a' },
    });
    expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', {
      default_payment_method: 'pm_a',
    });
    expect(wallet.notify).toHaveBeenCalledWith(
      'org-1',
      'Card not accepted',
      cardInUseMessage(),
      'fail'
    );
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    // Access is untouched.
    expect(org.subscription).toMatchObject({ subscriptionTier: 'TRIAL', identifier: 'sub_1' });
    expect(org.subscription.cancelAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('a new card set in the portal that is free is claimed and pays for the subscription', async () => {
    const { service, stripe, stripeState, cards } = build({ baseCustomerId: 'cus_b1' });
    await service.syncSubscription('sub_1');
    stripeState.customerCard = 'pm_b';
    await service.syncSubscription('sub_1');
    expect(cards.get('fp_b')).toBe('org-1');
    expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', {
      default_payment_method: 'pm_b',
    });
  });

  it('declined at the trial end: a free card set in the portal becomes the default, and the retry opens the row', async () => {
    const { service, stripe, stripeState, org, cards } = build({ baseCustomerId: 'cus_b1' });
    await service.syncSubscription('sub_1');
    stripeState.sub = subscription({ status: 'past_due' });
    await service.syncSubscription('sub_1');
    expect(org.subscription.cancelAt.getTime()).toBeLessThanOrEqual(Date.now());
    // The customer sets a new card in the portal (the customer's default).
    stripeState.customerCard = 'pm_b';
    await service.handleEvent({
      id: 'evt_cu',
      type: 'customer.updated',
      data: {
        object: { id: 'cus_b1', metadata: { service: 'studio', kind: 'base' } },
        previous_attributes: { invoice_settings: {} },
      },
    } as any);
    expect(cards.get('fp_b')).toBe('org-1');
    expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', {
      default_payment_method: 'pm_b',
    });
    expect(stripeState.sub.default_payment_method).toBe('pm_b');
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    // Still unpaid until Stripe collects: the row stays closed.
    expect(org.subscription.cancelAt.getTime()).toBeLessThanOrEqual(Date.now());
    // Stripe retries with the new card and it is paid.
    stripeState.sub = { ...stripeState.sub, status: 'active' };
    await service.syncSubscription('sub_1');
    expect(org.subscription.subscriptionTier).toBe('BASE');
    expect(org.subscription.cancelAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('a taken card set in the portal while unpaid is refused and never left to pay', async () => {
    for (const status of ['past_due', 'unpaid', 'incomplete']) {
      const { service, stripe, stripeState, org, wallet } = build({ baseCustomerId: 'cus_b1' });
      await service.syncSubscription('sub_1');
      stripeState.sub = subscription({ status });
      await service.syncSubscription('sub_1');
      await (service as any)._repository.claimCard('fp_b', 'org-2');
      (stripe.subscriptions.update as jest.Mock).mockClear();
      stripeState.customerCard = 'pm_b';
      await expect(service.syncSubscription('sub_1')).resolves.toEqual({});
      // The taken card never becomes the subscription's card, and it is gone
      // from the customer.
      expect(stripe.subscriptions.update).not.toHaveBeenCalledWith('sub_1', {
        default_payment_method: 'pm_b',
      });
      expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('pm_b');
      expect(stripeState.methods.pm_b.customer).toBeNull();
      expect(stripeState.customerCard).toBe('pm_a');
      expect(stripeState.sub.default_payment_method).toBe('pm_a');
      expect(wallet.notify).toHaveBeenCalledWith(
        'org-1',
        'Card not accepted',
        cardInUseMessage(),
        'fail'
      );
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
      expect(org.subscription.identifier).toBe('sub_1');
    }
  });

  it('a failed payment with the card rule unreachable never throws from the webhook', async () => {
    const { service, stripe, stripeState } = build({ baseCustomerId: 'cus_b1' });
    await service.syncSubscription('sub_1');
    stripeState.sub = subscription({ status: 'past_due' });
    stripe.customers.retrieve.mockRejectedValue(new Error('stripe down'));
    await expect(
      service.handleEvent({
        id: 'evt_pf',
        type: 'invoice.payment_failed',
        data: {
          object: {
            parent: { subscription_details: { metadata: { ...BASE_META }, subscription: 'sub_1' } },
          },
        },
      } as any)
    ).resolves.toEqual({ ok: true });
    expect(walletAlert).toHaveBeenCalledWith(expect.stringContaining('stripe down'));
  });

  it('never writes over an active legacy or forever row', async () => {
    for (const row of [
      { subscriptionTier: 'ULTIMATE', cancelAt: null },
      { subscriptionTier: 'ULTIMATE', cancelAt: new Date(Date.now() + DAY), identifier: 'apex-stripe' },
      { subscriptionTier: 'BASE', cancelAt: null },
    ]) {
      (walletAlert as jest.Mock).mockClear();
      const { service, repo } = build({ baseCustomerId: 'cus_b1', row: { ...signupRow(), ...row } });
      await service.syncSubscription('sub_1');
      expect(repo.writeSubscription).not.toHaveBeenCalled();
      // Stripe still charges for it, so a person is told.
      expect(walletAlert).toHaveBeenCalledWith(expect.stringContaining('was not recorded'));
    }
  });

  it('writes over an Apex row once `legacy` is taken out of CARD_EXEMPTIONS', async () => {
    const all = [...CARD_EXEMPTIONS];
    CARD_EXEMPTIONS.splice(0, CARD_EXEMPTIONS.length, ...all.filter((n) => n !== 'legacy'));
    try {
      const { service, org } = build({
        baseCustomerId: 'cus_b1',
        row: {
          ...signupRow(),
          subscriptionTier: 'ULTIMATE',
          identifier: 'apex-stripe',
          cancelAt: new Date(Date.now() + DAY),
        },
      });
      await service.syncSubscription('sub_1');
      expect(org.subscription.provider).toBe('studio-stripe');
    } finally {
      CARD_EXEMPTIONS.splice(0, CARD_EXEMPTIONS.length, ...all);
    }
  });

  it('writes over an expired legacy row', async () => {
    const { service, org } = build({
      baseCustomerId: 'cus_b1',
      row: { ...signupRow(), subscriptionTier: 'ULTIMATE', cancelAt: new Date(Date.now() - DAY) },
    });
    await service.syncSubscription('sub_1');
    expect(org.subscription.provider).toBe('studio-stripe');
  });

  it('does not record a second subscription while the one on record is on', async () => {
    const { service, stripeState, org } = build({ baseCustomerId: 'cus_b1' });
    await service.syncSubscription('sub_1');
    stripeState.sub = subscription({ id: 'sub_2' });
    await service.syncSubscription('sub_2');
    expect(org.subscription.identifier).toBe('sub_1');
    expect(walletAlert).toHaveBeenCalledWith(expect.stringContaining('second base subscription sub_2'));
  });

  it('records nothing for a subscription of another Stripe customer', async () => {
    const { service, stripeState, repo } = build({ baseCustomerId: 'cus_other' });
    stripeState.sub = subscription();
    await service.syncSubscription('sub_1');
    expect(repo.writeSubscription).not.toHaveBeenCalled();
    expect(walletAlert).toHaveBeenCalled();
  });
});

describe('handleEvent', () => {
  const event = (type: string, object: any, extra: any = {}) =>
    ({ id: `evt_${type}`, type, data: { object, ...extra } } as any);

  it('records the same row whatever the order and however often events arrive', async () => {
    const { service, stripeState, org } = build({ baseCustomerId: 'cus_b1' });
    stripeState.sub = subscription({ status: 'active' });
    const stale = subscription({ status: 'trialing' });
    const events = [
      event('customer.subscription.updated', stripeState.sub),
      event('customer.subscription.created', stale),
      event('checkout.session.completed', {
        mode: 'subscription',
        metadata: { ...BASE_META },
        subscription: 'sub_1',
      }),
      event('invoice.paid', {
        parent: { subscription_details: { metadata: { ...BASE_META }, subscription: 'sub_1' } },
      }),
    ];
    for (const e of [...events, ...events.reverse()]) {
      expect(await service.handleEvent(e)).toEqual({ ok: true });
      expect(org.subscription).toMatchObject({ subscriptionTier: 'BASE', identifier: 'sub_1' });
    }
  });

  it('never throws when Stripe fails', async () => {
    const { service, stripe } = build({ baseCustomerId: 'cus_b1' });
    stripe.subscriptions.retrieve.mockRejectedValue(new Error('stripe down'));
    await expect(
      service.handleEvent(event('customer.subscription.updated', subscription()))
    ).resolves.toEqual({ ok: true });
    expect(walletAlert).toHaveBeenCalledWith(expect.stringContaining('stripe down'));
  });

  it('never throws when the database fails', async () => {
    const { service, repo } = build({ baseCustomerId: 'cus_b1' });
    repo.writeSubscription.mockRejectedValue(new Error('db down'));
    repo.organizationByCustomer.mockRejectedValue(new Error('db down'));
    await expect(
      service.handleEvent(event('customer.subscription.updated', subscription()))
    ).resolves.toEqual({ ok: true });
    await expect(
      service.handleEvent(
        event(
          'customer.updated',
          { id: 'cus_b1', metadata: { service: 'studio', kind: 'base' } },
          { previous_attributes: { invoice_settings: {} } }
        )
      )
    ).resolves.toEqual({ ok: true });
    expect(walletAlert).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });

  it('never throws when cancelling or refunding a refused card fails', async () => {
    const { service, stripe, stripeState } = build({
      baseCustomerId: 'cus_b1',
      cards: { fp_a: 'org-2' },
    });
    stripeState.sub = subscription({
      status: 'active',
      latest_invoice: { id: 'in_9', amount_paid: 900 },
    });
    stripe.subscriptions.cancel.mockRejectedValue(new Error('cancel failed'));
    stripe.refunds.create.mockRejectedValue(new Error('refund failed'));
    stripe.paymentMethods.detach.mockRejectedValue(new Error('detach failed'));
    await expect(
      service.handleEvent(event('customer.subscription.created', stripeState.sub))
    ).resolves.toEqual({ ok: true });
    expect(walletAlert).toHaveBeenCalledWith(expect.stringContaining('could not be cancelled'));
    expect(walletAlert).toHaveBeenCalledWith(expect.stringContaining('could not be refunded'));
  });

  it('re-syncs the subscription on record when the base customer changes its card', async () => {
    const { service, stripe } = build({
      baseCustomerId: 'cus_b1',
      row: {
        ...signupRow(),
        provider: 'studio-stripe',
        identifier: 'sub_1',
        cancelAt: new Date(Date.now() + DAY),
      },
    });
    expect(
      await service.handleEvent(
        event(
          'customer.updated',
          { id: 'cus_b1', metadata: { service: 'studio', kind: 'base' } },
          { previous_attributes: { invoice_settings: {} } }
        )
      )
    ).toEqual({ ok: true });
    expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith('sub_1', expect.anything());
  });

  it('leaves wallet and Plus events to the wallet', async () => {
    const { service, stripe } = build({ baseCustomerId: 'cus_b1' });
    const plusMeta = { service: 'wallet', kind: 'plus', organizationId: 'org-1' };
    for (const e of [
      event('customer.subscription.updated', subscription({ metadata: plusMeta })),
      event('checkout.session.completed', { mode: 'payment', metadata: { service: 'wallet' } }),
      event('checkout.session.completed', { mode: 'subscription', metadata: plusMeta, subscription: 'sub_p' }),
      event('invoice.paid', { parent: { subscription_details: { metadata: plusMeta, subscription: 'sub_p' } } }),
      event('customer.updated', { id: 'cus_w', metadata: { service: 'wallet' } }),
      event('payment_intent.succeeded', { metadata: { service: 'wallet', kind: 'auto_topup' } }),
      event('charge.refunded', { payment_intent: 'pi_1' }),
    ]) {
      expect(await service.handleEvent(e)).toBeUndefined();
    }
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });
});

describe('plan', () => {
  it('shows a running trial with its real end, the subscription and the offer', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service, stripeState } = build({ baseCustomerId: 'cus_b1' });
    const sub = subscription();
    stripeState.sub = sub;
    await service.syncSubscription('sub_1');
    expect(await service.plan('org-1')).toEqual({
      state: 'trial',
      blocked: false,
      endsAt: new Date(sub.trial_end * 1000).toISOString(),
      offer: {
        currency: 'GBP',
        monthly: 900,
        yearly: 5900,
        trialDays: 7,
        trialLimits: { channels: 10, postsPerMonth: 100 },
        includedPosts: {
          providers: ['x'],
          postsPerMonth: 100,
          linkPostsPerMonth: 10,
        },
      },
      trialEligible: false,
      subscription: {
        status: 'trialing',
        interval: 'month',
        nextChargeAt: new Date(sub.trial_end * 1000).toISOString(),
        cancelsAt: null,
        paymentFailed: false,
      },
      refused: null,
      windowSubscribed: false,
      firstChargeAt: null,
      cardNeededFrom: null,
      includedPostsUsed: [],
    });
  });

  it('shows a new workspace as blocked with the trial on offer', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service } = build();
    expect(await service.plan('org-1')).toMatchObject({
      state: 'none',
      blocked: true,
      trialEligible: true,
      subscription: null,
      refused: null,
    });
  });

  it('is never blocked for a super admin, whom the access gate lets through', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service, stripeState } = build({ baseCustomerId: 'cus_b1' });
    stripeState.list = [];
    expect(await service.plan('org-1', { superAdmin: true })).toMatchObject({
      state: 'none',
      blocked: false,
    });
    expect((await service.plan('org-1', { superAdmin: false })).blocked).toBe(true);
    expect((await service.plan('org-1')).blocked).toBe(true);
  });

  it('records a subscription the webhook missed when the page is opened', async () => {
    const { service, stripeState, org } = build({ baseCustomerId: 'cus_b1' });
    stripeState.list = [stripeState.sub];
    const state = await service.plan('org-1');
    expect(org.subscription).toMatchObject({ provider: 'studio-stripe', identifier: 'sub_1' });
    expect(state.state).toBe('trial');
  });

  it('reads nothing from Stripe without wallet payments', async () => {
    delete process.env.WALLET_STRIPE_SECRET_KEY;
    const { service, stripe } = build({ baseCustomerId: 'cus_b1' });
    expect(await service.plan('org-1')).toMatchObject({ offer: null, subscription: null });
    expect(stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it('shows the window end for an existing workspace', async () => {
    const until = new Date('2027-01-01T00:00:00Z');
    const { service } = build({
      row: { ...signupRow(), subscriptionTier: 'BASE', cancelAt: until },
    });
    expect(await service.plan('org-1')).toMatchObject({
      state: 'window',
      endsAt: until.toISOString(),
      trialEligible: false,
    });
  });
});

describe('cancelForDeletion', () => {
  const window = (status: string) =>
    subscription({ id: 'sub_w', status, metadata: { ...BASE_META, trial: '0', window: '1' } });

  it('cancels a trial, a paid plan, a window subscription and a failed payment at once, charging and refunding nothing', async () => {
    for (const sub of [
      subscription({ status: 'trialing' }),
      subscription({ status: 'active', latest_invoice: { id: 'in_9', amount_paid: 900 } }),
      window('trialing'),
      subscription({ status: 'past_due' }),
      subscription({ status: 'unpaid' }),
      subscription({ status: 'incomplete' }),
    ]) {
      const { service, stripe, stripeState } = build({ baseCustomerId: 'cus_b1' });
      stripeState.list = [sub, subscription({ id: 'sub_old', status: 'canceled' })];
      expect(await service.cancelForDeletion('org-1')).toEqual({ cancelled: [sub.id] });
      expect(stripe.subscriptions.list).toHaveBeenCalledWith({
        customer: 'cus_b1',
        status: 'all',
        limit: 20,
      });
      expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
      expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(sub.id, {
        cancellation_details: { comment: 'account_deleted' },
      });
      expect(stripe.refunds.create).not.toHaveBeenCalled();
    }
  });

  it('does nothing for a workspace without a base customer, or without wallet payments', async () => {
    const none = build();
    expect(await none.service.cancelForDeletion('org-1')).toEqual({ cancelled: [] });
    expect(none.stripe.subscriptions.list).not.toHaveBeenCalled();
    delete process.env.WALLET_STRIPE_SECRET_KEY;
    const off = build({ baseCustomerId: 'cus_b1' });
    expect(await off.service.cancelForDeletion('org-1')).toEqual({ cancelled: [] });
    expect(off.stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('throws when Stripe fails, so the deletion stops', async () => {
    const { service, stripe } = build({ baseCustomerId: 'cus_b1' });
    stripe.subscriptions.cancel.mockRejectedValue(new Error('stripe down'));
    await expect(service.cancelForDeletion('org-1')).rejects.toThrow('stripe down');
  });
});

describe('billingPortal and releaseCards', () => {
  it('opens the portal on the card update for a workspace with a plan', async () => {
    const { service, stripe } = build({
      baseCustomerId: 'cus_b1',
      row: { ...signupRow(), provider: 'studio-stripe', identifier: 'sub_1', cancelAt: new Date(Date.now() + DAY) },
    });
    expect(await service.billingPortal('org-1')).toEqual({ url: 'https://stripe.test/portal' });
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({
      customer: 'cus_b1',
      return_url: 'https://studio.test/settings',
      flow_data: { type: 'payment_method_update' },
    });
  });

  it('refuses the portal without a plan', async () => {
    const { service } = build();
    await expect(service.billingPortal('org-1')).rejects.toBeInstanceOf(BasePlanUnavailableError);
  });

  it('releases the cards a workspace has claimed', async () => {
    const { service, cards } = build({ cards: { fp_a: 'org-1', fp_b: 'org-1', fp_c: 'org-2' } });
    expect(await service.releaseCards('org-1')).toEqual({ released: 2 });
    expect([...cards.keys()]).toEqual(['fp_c']);
  });

  it('releases nothing while a base subscription has not ended', async () => {
    for (const status of ['trialing', 'active', 'past_due', 'unpaid', 'incomplete']) {
      const { service, stripeState, cards, repo } = build({
        baseCustomerId: 'cus_b1',
        cards: { fp_a: 'org-1' },
      });
      stripeState.sub = subscription({ status });
      expect(await service.releaseCards('org-1')).toBe('subscriptionOpen');
      expect(repo.releaseCards).not.toHaveBeenCalled();
      expect(cards.get('fp_a')).toBe('org-1');
    }
  });

  it('releases the cards once the base subscription has ended', async () => {
    const { service, stripeState, cards } = build({
      baseCustomerId: 'cus_b1',
      cards: { fp_a: 'org-1' },
    });
    stripeState.sub = subscription({ status: 'canceled', ended_at: sec(Date.now()) });
    expect(await service.releaseCards('org-1')).toEqual({ released: 1 });
    expect(cards.size).toBe(0);
  });
});

describe('BasePlanRepository', () => {
  it('finds the workspace of a base customer by the indexed column', async () => {
    const findFirst = jest.fn(async () => ({ id: 'org-1' }));
    const repository = new BasePlanRepository(
      { model: { organization: { findFirst } } } as any,
      {} as any,
      {} as any
    );
    expect(await repository.organizationByCustomer('cus_b1')).toEqual({ id: 'org-1' });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { baseCustomerId: 'cus_b1' } })
    );
  });

  it('keeps a customer only on a workspace that has none yet', async () => {
    const updateMany = jest.fn(async () => ({ count: 0 }));
    const repository = new BasePlanRepository(
      { model: { organization: { updateMany } } } as any,
      {} as any,
      {} as any
    );
    expect(await repository.setCustomer('org-1', 'cus_b1')).toBe(false);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'org-1', baseCustomerId: null },
      data: { baseCustomerId: 'cus_b1' },
    });
  });
});
