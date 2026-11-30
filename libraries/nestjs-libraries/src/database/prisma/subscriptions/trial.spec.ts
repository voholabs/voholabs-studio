import dayjs from 'dayjs';
import {
  AccessOrganization,
  AccessSubscription,
  BASE_PROVIDER,
  BASE_WINDOW_PROVIDER,
  canUseApp,
  hasAccess,
  isActiveSubscription,
  isPaywallOpenPath,
  isTrialSubscription,
  isWindowSubscription,
  paywallEnabled,
  paywallMessage,
  planEndedPostMessage,
  planOf,
  planStateOf,
  providerNeedsPaidPlan,
  trialEndsAt,
  trialMaxChannels,
  trialPostsPerMonth,
} from './trial';
import { pricing } from './pricing';

describe('providerNeedsPaidPlan', () => {
  it('locks X on the free plan', () => {
    expect(providerNeedsPaidPlan('x')).toBe(true);
    expect(providerNeedsPaidPlan('X')).toBe(true);
  });

  it('leaves TikTok and the other channels open', () => {
    expect(providerNeedsPaidPlan('tiktok')).toBe(false);
    expect(providerNeedsPaidPlan('linkedin')).toBe(false);
    expect(providerNeedsPaidPlan('instagram-standalone')).toBe(false);
    expect(providerNeedsPaidPlan(undefined)).toBe(false);
  });
});

const ENV_KEYS = [
  'STRIPE_PUBLISHABLE_KEY',
  'STRIPE_SECRET_KEY',
  'PAYWALL_ENFORCED',
  'TRIAL_MAX_CHANNELS',
  'TRIAL_POSTS_PER_MONTH',
  'FRONTEND_URL',
];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
});

const future = () => dayjs().add(3, 'day').toDate();
const past = () => dayjs().subtract(3, 'day').toDate();

const row = (fields: Partial<AccessSubscription>): AccessSubscription => ({
  subscriptionTier: 'ULTIMATE',
  identifier: 'abcde',
  provider: 'stripe',
  deletedAt: null,
  ...fields,
});

const plus = (fields: Partial<NonNullable<AccessOrganization['wallet']>> = {}) => ({
  plusSubscriptionId: 'sub_plus',
  plusStatus: 'active',
  plusPeriodEnd: future(),
  frozenAt: null,
  ...fields,
});

// The formula `hasAccess` had before TRIAL, BASE and Plus opened the app.
const legacyHasAccess = (subscription?: AccessSubscription | null) =>
  subscription
    ? isActiveSubscription(subscription)
    : !process.env.STRIPE_SECRET_KEY && !process.env.STRIPE_PUBLISHABLE_KEY;

describe('hasAccess and canUseApp on the row shapes that exist today', () => {
  const shapes: Array<[string, AccessSubscription | null | undefined]> = [
    ['no row', undefined],
    ['null row', null],
    ['whitelisted forever', row({ cancelAt: null })],
    ['future window', row({ cancelAt: future() })],
    ['expired', row({ cancelAt: past() })],
    ['apex active', row({ identifier: 'apex-stripe', cancelAt: future() })],
    ['apex expired', row({ identifier: 'apex-stripe', cancelAt: past() })],
    ['soft-deleted', row({ cancelAt: null, deletedAt: past() })],
    ['date as string', row({ cancelAt: future().toISOString() })],
    ['other legacy tier', row({ subscriptionTier: 'PRO', cancelAt: null })],
  ];

  for (const billing of [false, true]) {
    for (const [name, subscription] of shapes) {
      it(`${name}, billing ${billing ? 'on' : 'off'}`, () => {
        if (billing) {
          process.env.STRIPE_SECRET_KEY = 'sk_test';
        }
        const expected = legacyHasAccess(subscription);
        expect(hasAccess({ subscription })).toBe(expected);
        expect(hasAccess({ subscription, wallet: null })).toBe(expected);
        expect(canUseApp({ subscription })).toBe(expected);
      });
    }
  }

  it('answers the same without an organization', () => {
    expect(hasAccess()).toBe(true);
    expect(hasAccess(null)).toBe(true);
    expect(canUseApp()).toBe(true);
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    expect(hasAccess()).toBe(false);
    expect(canUseApp()).toBe(false);
  });
});

describe('canUseApp and hasAccess on the scheduler tiers', () => {
  const cases: Array<[string, AccessSubscription, boolean]> = [
    ['signup before Checkout', row({ subscriptionTier: 'TRIAL', cancelAt: past() }), false],
    ['trial running', row({ subscriptionTier: 'TRIAL', provider: BASE_PROVIDER, cancelAt: future() }), true],
    ['trial ended', row({ subscriptionTier: 'TRIAL', provider: BASE_PROVIDER, cancelAt: past() }), false],
    ['existing user window', row({ subscriptionTier: 'BASE', cancelAt: future() }), true],
    ['window over', row({ subscriptionTier: 'BASE', cancelAt: past() }), false],
    ['exempt forever', row({ subscriptionTier: 'BASE', cancelAt: null }), true],
    ['paid', row({ subscriptionTier: 'BASE', provider: BASE_PROVIDER, cancelAt: future() }), true],
    ['payment failed', row({ subscriptionTier: 'BASE', provider: BASE_PROVIDER, cancelAt: past() }), false],
  ];

  for (const [name, subscription, canUse] of cases) {
    it(name, () => {
      expect(canUseApp({ subscription })).toBe(canUse);
      expect(hasAccess({ subscription })).toBe(false);
    });
  }
});

describe('Plus on the wallet', () => {
  it('opens the app but never the legacy plan', () => {
    const subscription = row({ subscriptionTier: 'TRIAL', cancelAt: past() });
    expect(canUseApp({ subscription, wallet: plus() })).toBe(true);
    expect(hasAccess({ subscription, wallet: plus() })).toBe(false);
    expect(hasAccess({ subscription: row({ cancelAt: past() }), wallet: plus() })).toBe(false);
  });

  it('does not open the app when Plus is not in good standing', () => {
    const subscription = row({ subscriptionTier: 'BASE', cancelAt: past() });
    expect(canUseApp({ subscription, wallet: plus({ plusPeriodEnd: past() }) })).toBe(false);
    expect(canUseApp({ subscription, wallet: plus({ frozenAt: past() }) })).toBe(false);
    expect(canUseApp({ subscription, wallet: plus({ plusStatus: 'past_due' }) })).toBe(false);
    expect(canUseApp({ subscription, wallet: plus({ plusSubscriptionId: null }) })).toBe(false);
    expect(canUseApp({ subscription, wallet: null })).toBe(false);
  });

  it('reads a serialized period end, and one that is not a date as no Plus', () => {
    const subscription = row({ subscriptionTier: 'BASE', cancelAt: past() });
    const at = (plusPeriodEnd: any) => ({ subscription, wallet: plus({ plusPeriodEnd }) });
    expect(canUseApp(at(future().toISOString()))).toBe(true);
    expect(planStateOf(at(future().toISOString()))).toBe('plus');
    expect(canUseApp(at(past().toISOString()))).toBe(false);
    // A Date from a structured clone (another realm) is still a Date.
    expect(canUseApp(at(structuredClone(future())))).toBe(true);
    for (const value of ['not a date', '', null, undefined, 12345, {}]) {
      expect(() => canUseApp(at(value))).not.toThrow();
      expect(canUseApp(at(value))).toBe(false);
      expect(planStateOf(at(value))).toBe('none');
    }
  });

  it('opens the app without a row when billing is on', () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test';
    expect(canUseApp({ wallet: plus() })).toBe(true);
    expect(hasAccess({ wallet: plus() })).toBe(false);
  });
});

describe('planStateOf', () => {
  it('reads every row shape', () => {
    expect(planStateOf()).toBe('included');
    expect(planStateOf({ subscription: row({ cancelAt: null }) })).toBe('included');
    expect(
      planStateOf({ subscription: row({ identifier: 'apex-stripe', cancelAt: future() }) })
    ).toBe('included');
    expect(planStateOf({ subscription: row({ subscriptionTier: 'BASE', cancelAt: null }) })).toBe(
      'included'
    );
    expect(planStateOf({ subscription: row({ cancelAt: past() }) })).toBe('none');
    expect(planStateOf({ subscription: row({ cancelAt: null, deletedAt: past() }) })).toBe('none');
    expect(planStateOf({ subscription: row({ subscriptionTier: 'TRIAL', cancelAt: past() }) })).toBe(
      'none'
    );
    expect(
      planStateOf({
        subscription: row({ subscriptionTier: 'TRIAL', provider: BASE_PROVIDER, cancelAt: future() }),
      })
    ).toBe('trial');
    expect(
      planStateOf({
        subscription: row({ subscriptionTier: 'BASE', provider: BASE_PROVIDER, cancelAt: future() }),
      })
    ).toBe('paid');
    expect(planStateOf({ subscription: row({ subscriptionTier: 'BASE', cancelAt: future() }) })).toBe(
      'window'
    );
    expect(
      planStateOf({
        subscription: row({ subscriptionTier: 'BASE', provider: BASE_PROVIDER, cancelAt: past() }),
      })
    ).toBe('none');
  });

  it('puts Plus after included and before the base plan', () => {
    expect(planStateOf({ subscription: row({ cancelAt: null }), wallet: plus() })).toBe('included');
    expect(
      planStateOf({ subscription: row({ subscriptionTier: 'BASE', cancelAt: null }), wallet: plus() })
    ).toBe('included');
    expect(
      planStateOf({
        subscription: row({ subscriptionTier: 'TRIAL', provider: BASE_PROVIDER, cancelAt: future() }),
        wallet: plus(),
      })
    ).toBe('plus');
    expect(
      planStateOf({ subscription: row({ subscriptionTier: 'BASE', cancelAt: future() }), wallet: plus() })
    ).toBe('plus');
    expect(planStateOf({ subscription: row({ cancelAt: past() }), wallet: plus() })).toBe('plus');
  });

  it('reads no row as none when billing is on', () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test';
    expect(planStateOf()).toBe('none');
    expect(planStateOf({ wallet: plus() })).toBe('plus');
  });

  it('reads a window with its subscription set up as a window, uncapped and open', () => {
    const org = {
      subscription: row({
        subscriptionTier: 'BASE',
        provider: BASE_WINDOW_PROVIDER,
        identifier: 'sub_1',
        cancelAt: future(),
      }),
    };
    expect(planStateOf(org)).toBe('window');
    expect(isWindowSubscription(org)).toBe(true);
    expect(canUseApp(org)).toBe(true);
    expect(hasAccess(org)).toBe(false);
    expect(isTrialSubscription(org.subscription)).toBe(false);
    expect(trialEndsAt(org)).toBeNull();
    expect(planOf(org.subscription)).toBe('BASE');
  });

  it('tells a window with a subscription from a plain one and from the rest', () => {
    expect(isWindowSubscription({ subscription: row({ subscriptionTier: 'BASE', cancelAt: future() }) })).toBe(
      false
    );
    expect(
      isWindowSubscription({
        subscription: row({ subscriptionTier: 'BASE', provider: BASE_PROVIDER, cancelAt: future() }),
      })
    ).toBe(false);
    expect(
      isWindowSubscription({
        subscription: row({ subscriptionTier: 'BASE', provider: BASE_WINDOW_PROVIDER, cancelAt: past() }),
      })
    ).toBe(false);
    expect(
      isWindowSubscription({
        subscription: row({ subscriptionTier: 'BASE', provider: BASE_WINDOW_PROVIDER, cancelAt: future() }),
        wallet: plus(),
      })
    ).toBe(false);
  });
});

describe('planOf', () => {
  it('keeps the legacy answers', () => {
    expect(planOf(undefined)).toBe('ULTIMATE');
    expect(planOf(row({ cancelAt: null }))).toBe('ULTIMATE');
    expect(planOf(row({ cancelAt: past() }))).toBe('FREE');
    process.env.STRIPE_SECRET_KEY = 'sk_test';
    expect(planOf(undefined)).toBe('FREE');
  });

  it('names the scheduler tiers while active', () => {
    expect(planOf(row({ subscriptionTier: 'TRIAL', cancelAt: future() }))).toBe('TRIAL');
    expect(planOf(row({ subscriptionTier: 'BASE', cancelAt: future() }))).toBe('BASE');
    expect(planOf(row({ subscriptionTier: 'TRIAL', cancelAt: past() }))).toBe('FREE');
    expect(planOf(row({ subscriptionTier: 'BASE', cancelAt: past() }))).toBe('FREE');
  });

  it('resolves to a pricing row for every tier', () => {
    expect(pricing.BASE).toEqual({ ...pricing.FREE, current: 'BASE' });
    expect(pricing.TRIAL).toEqual({
      ...pricing.FREE,
      current: 'TRIAL',
      channel: 10,
      posts_per_month: 100,
    });
  });
});

describe('isTrialSubscription and trialEndsAt', () => {
  it('counts down a running Stripe trial only', () => {
    const endsAt = future();
    const trial = row({ subscriptionTier: 'TRIAL', provider: BASE_PROVIDER, cancelAt: endsAt });
    expect(isTrialSubscription(trial)).toBe(true);
    expect(trialEndsAt({ subscription: trial })).toBe(endsAt);

    const expired = row({ subscriptionTier: 'TRIAL', cancelAt: past() });
    expect(isTrialSubscription(expired)).toBe(false);
    expect(trialEndsAt({ subscription: expired })).toBeNull();

    const window = row({ subscriptionTier: 'BASE', cancelAt: future() });
    expect(isTrialSubscription(window)).toBe(false);
    expect(trialEndsAt({ subscription: window })).toBeNull();
  });

  it('keeps the rule for legacy rows', () => {
    const endsAt = future();
    expect(trialEndsAt({ subscription: row({ cancelAt: endsAt }) })).toBe(endsAt);
    expect(trialEndsAt({ subscription: row({ cancelAt: null }) })).toBeNull();
    expect(trialEndsAt({ subscription: row({ cancelAt: past() }) })).toBeNull();
    expect(
      trialEndsAt({ subscription: row({ identifier: 'apex-stripe', cancelAt: future() }) })
    ).toBeNull();
    expect(trialEndsAt({})).toBeFalsy();
  });
});

describe('settings from the environment', () => {
  it('keeps the paywall off unless switched on', () => {
    expect(paywallEnabled()).toBe(false);
    process.env.PAYWALL_ENFORCED = '1';
    expect(paywallEnabled()).toBe(false);
    process.env.PAYWALL_ENFORCED = 'true';
    expect(paywallEnabled()).toBe(true);
  });

  it('reads the trial caps', () => {
    expect(trialMaxChannels()).toBe(10);
    expect(trialPostsPerMonth()).toBe(100);
    process.env.TRIAL_MAX_CHANNELS = '3';
    process.env.TRIAL_POSTS_PER_MONTH = '20';
    expect(trialMaxChannels()).toBe(3);
    expect(trialPostsPerMonth()).toBe(20);
  });
});

describe('paywall paths and messages', () => {
  it('opens what a blocked session may call', () => {
    expect(isPaywallOpenPath('/api/user/self')).toBe(true);
    expect(isPaywallOpenPath('/user/change-org')).toBe(true);
    expect(isPaywallOpenPath('/api/user/join-org')).toBe(true);
    expect(isPaywallOpenPath('/base-plan')).toBe(true);
    expect(isPaywallOpenPath('/api/base-plan/checkout')).toBe(true);
    expect(isPaywallOpenPath('/wallet')).toBe(true);
    expect(isPaywallOpenPath('/wallet/plus/cancel')).toBe(true);
  });

  it('keeps everything else closed', () => {
    expect(isPaywallOpenPath('/posts')).toBe(false);
    expect(isPaywallOpenPath('/integrations/list')).toBe(false);
    expect(isPaywallOpenPath('/wallet/checkout')).toBe(false);
    expect(isPaywallOpenPath('/wallet/plus/checkout')).toBe(false);
  });

  it('points at the plan page', () => {
    process.env.FRONTEND_URL = 'https://studio.example';
    expect(paywallMessage()).toContain('https://studio.example/trial-ended');
    expect(planEndedPostMessage()).toBe(
      'Failed to post: this workspace has no active plan.'
    );
  });
});
