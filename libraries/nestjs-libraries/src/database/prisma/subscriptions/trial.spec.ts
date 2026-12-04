import dayjs from 'dayjs';
import {
  AccessOrganization,
  AccessSubscription,
  BASE_PROVIDER,
  BASE_WINDOW_PROVIDER,
  CARD_EXEMPTIONS,
  CardExemption,
  canUseApp,
  cardExemption,
  cardNeededFrom,
  hasAccess,
  isActiveSubscription,
  isPaidBasePlan,
  isPaywallOpenPath,
  isTrialSubscription,
  isWindowSubscription,
  needsCard,
  paywallEnabled,
  paywallMessage,
  planEndedPostMessage,
  planOf,
  planStateOf,
  providerNeedsPaidPlan,
  trialEndsAt,
  trialExpiredMessage,
  trialMaxChannels,
  trialPostsPerMonth,
  windowCardRequiredFrom,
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
  'WINDOW_CARD_REQUIRED_FROM',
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

  it('tells the paid base plan apart for its included posts, from the row alone', () => {
    const paid = row({ subscriptionTier: 'BASE', provider: BASE_PROVIDER, cancelAt: future() });
    expect(isPaidBasePlan(paid)).toBe(true);
    process.env.PAYWALL_ENFORCED = 'true';
    expect(isPaidBasePlan(paid)).toBe(true);
    for (const other of [
      undefined,
      row({ subscriptionTier: 'TRIAL', provider: BASE_PROVIDER, cancelAt: future() }),
      row({ subscriptionTier: 'BASE', cancelAt: future() }),
      row({ subscriptionTier: 'BASE', provider: BASE_WINDOW_PROVIDER, cancelAt: future() }),
      row({ subscriptionTier: 'BASE', provider: BASE_PROVIDER, cancelAt: null }),
      row({ subscriptionTier: 'BASE', provider: BASE_PROVIDER, cancelAt: past() }),
      row({ cancelAt: null }),
      row({ identifier: 'apex-stripe', cancelAt: future() }),
    ]) {
      expect(isPaidBasePlan(other)).toBe(false);
    }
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

  describe('for a free window without a card (card_needed)', () => {
    const until = new Date('2027-01-01T00:00:00.000Z');
    const window = (cancelAt: Date) => ({
      subscription: row({ subscriptionTier: 'BASE', provider: 'stripe', cancelAt }),
    });
    beforeEach(() => {
      process.env.FRONTEND_URL = 'https://studio.example';
      process.env.PAYWALL_ENFORCED = 'true';
    });

    it('says a card is needed and that nothing is charged before the window ends', () => {
      expect(planStateOf(window(until))).toBe('card_needed');
      expect(paywallMessage(window(until))).toBe(
        'This workspace needs a card on file to keep working. Add one at https://studio.example/trial-ended: nothing is charged before 1 January 2027.'
      );
      expect(trialExpiredMessage(window(until))).toBe(
        'This workspace needs a card on file to keep working. Add one to carry on: nothing is charged before 1 January 2027.'
      );
      expect(planEndedPostMessage(window(until))).toBe(
        'Failed to post: this workspace needs a card on file.'
      );
    });

    it('drops the no-charge line in the last two days, when a card is charged at once', () => {
      const soon = dayjs().add(30, 'hour').toDate();
      expect(paywallMessage(window(soon))).toBe(
        'This workspace needs a card on file to keep working. Add one at https://studio.example/trial-ended.'
      );
      expect(trialExpiredMessage(window(soon))).toBe(
        'This workspace needs a card on file to keep working. Add one to carry on.'
      );
    });

    it('keeps the no plan wording for every other blocked workspace', () => {
      const expired = { subscription: row({ cancelAt: past() }) };
      expect(planStateOf(expired)).toBe('none');
      expect(paywallMessage(expired)).toBe(
        'Your workspace has no active plan. Choose a plan at https://studio.example/trial-ended to carry on.'
      );
      expect(trialExpiredMessage(expired)).toBe(
        'Your workspace has no active plan. Choose a plan to carry on.'
      );
      expect(planEndedPostMessage(expired)).toBe(
        'Failed to post: this workspace has no active plan.'
      );
    });

    it('keeps the no plan wording with the paywall off', () => {
      delete process.env.PAYWALL_ENFORCED;
      expect(planEndedPostMessage(window(until))).toBe(
        'Failed to post: this workspace has no active plan.'
      );
    });
  });
});

describe('a card on file for a workspace open by its row', () => {
  // Every row shape, what it reads as and whether it opens the app with the
  // paywall on and the card rule in force. `open` is the answer before the
  // card rule; `needs` is whether the card rule closes it.
  const window = () => row({ subscriptionTier: 'BASE', cancelAt: future() });
  const shapes: Array<{
    name: string;
    org: AccessOrganization | undefined;
    exemption: CardExemption | null;
    state: string;
    open: boolean;
    needs: boolean;
  }> = [
    { name: 'window without a card', org: { subscription: window() }, exemption: null, state: 'window', open: true, needs: true },
    {
      name: 'window with its card',
      org: { subscription: row({ subscriptionTier: 'BASE', provider: BASE_WINDOW_PROVIDER, identifier: 'sub_1', cancelAt: future() }) },
      exemption: null,
      state: 'window',
      open: true,
      needs: false,
    },
    { name: 'window with Plus', org: { subscription: window(), wallet: plus() }, exemption: 'plus', state: 'plus', open: true, needs: false },
    { name: 'window over', org: { subscription: row({ subscriptionTier: 'BASE', cancelAt: past() }) }, exemption: null, state: 'none', open: false, needs: false },
    { name: 'no row', org: undefined, exemption: 'rowless', state: 'included', open: true, needs: false },
    { name: 'legacy forever', org: { subscription: row({ cancelAt: null }) }, exemption: 'noEnd', state: 'included', open: true, needs: false },
    { name: 'exempt BASE forever', org: { subscription: row({ subscriptionTier: 'BASE', cancelAt: null }) }, exemption: 'noEnd', state: 'included', open: true, needs: false },
    { name: 'legacy until a date', org: { subscription: row({ cancelAt: future() }) }, exemption: 'legacy', state: 'included', open: true, needs: false },
    { name: 'apex active', org: { subscription: row({ identifier: 'apex-stripe', cancelAt: future() }) }, exemption: 'legacy', state: 'included', open: true, needs: false },
    { name: 'apex expired', org: { subscription: row({ identifier: 'apex-stripe', cancelAt: past() }) }, exemption: null, state: 'none', open: false, needs: false },
    { name: 'legacy expired', org: { subscription: row({ cancelAt: past() }) }, exemption: null, state: 'none', open: false, needs: false },
    { name: 'signup before Checkout', org: { subscription: row({ subscriptionTier: 'TRIAL', cancelAt: past() }) }, exemption: null, state: 'none', open: false, needs: false },
    {
      name: 'trial running',
      org: { subscription: row({ subscriptionTier: 'TRIAL', provider: BASE_PROVIDER, cancelAt: future() }) },
      exemption: null,
      state: 'trial',
      open: true,
      needs: false,
    },
    {
      name: 'paid',
      org: { subscription: row({ subscriptionTier: 'BASE', provider: BASE_PROVIDER, cancelAt: future() }) },
      exemption: null,
      state: 'paid',
      open: true,
      needs: false,
    },
    {
      name: 'payment failed',
      org: { subscription: row({ subscriptionTier: 'BASE', provider: BASE_PROVIDER, cancelAt: past() }) },
      exemption: null,
      state: 'none',
      open: false,
      needs: false,
    },
    { name: 'soft-deleted row', org: { subscription: row({ cancelAt: null, deletedAt: past() }) }, exemption: null, state: 'none', open: false, needs: false },
  ];

  it('names the exemption of each row shape', () => {
    for (const shape of shapes) {
      expect([shape.name, cardExemption(shape.org)]).toEqual([shape.name, shape.exemption]);
    }
  });

  it('changes nothing for anybody with the paywall off, whatever the date', () => {
    for (const from of [undefined, past().toISOString(), future().toISOString()]) {
      if (from) {
        process.env.WINDOW_CARD_REQUIRED_FROM = from;
      }
      for (const shape of shapes) {
        expect([shape.name, canUseApp(shape.org)]).toEqual([shape.name, shape.open]);
        expect([shape.name, planStateOf(shape.org)]).toEqual([shape.name, shape.state]);
        expect(needsCard(shape.org)).toBe(false);
        expect(cardNeededFrom(shape.org)).toBeNull();
      }
    }
  });

  it('closes only a window without a card once the paywall is on', () => {
    process.env.PAYWALL_ENFORCED = 'true';
    for (const from of [undefined, past().toISOString(), 'not a date']) {
      if (from) {
        process.env.WINDOW_CARD_REQUIRED_FROM = from;
      }
      for (const shape of shapes) {
        expect([shape.name, needsCard(shape.org)]).toEqual([shape.name, shape.needs]);
        expect([shape.name, canUseApp(shape.org)]).toEqual([shape.name, shape.open && !shape.needs]);
        expect([shape.name, planStateOf(shape.org)]).toEqual([
          shape.name,
          shape.needs ? 'card_needed' : shape.state,
        ]);
        // The legacy plan and the trial are read from the row as before.
        expect(hasAccess(shape.org)).toBe(
          ['legacy forever', 'legacy until a date', 'apex active', 'no row'].includes(shape.name)
        );
      }
    }
  });

  it('waits for a later WINDOW_CARD_REQUIRED_FROM, and says when', () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const from = dayjs().add(1, 'day').toDate();
    process.env.WINDOW_CARD_REQUIRED_FROM = from.toISOString();
    for (const shape of shapes) {
      expect([shape.name, canUseApp(shape.org)]).toEqual([shape.name, shape.open]);
      expect([shape.name, planStateOf(shape.org)]).toEqual([shape.name, shape.state]);
      expect([shape.name, cardNeededFrom(shape.org)]).toEqual([
        shape.name,
        shape.needs ? from : null,
      ]);
      // From that moment on it is needed.
      expect(needsCard(shape.org, dayjs(from).add(1, 'minute').toDate())).toBe(shape.needs);
    }
  });

  it('says nothing for a window that ends before the card is needed', () => {
    process.env.PAYWALL_ENFORCED = 'true';
    process.env.WINDOW_CARD_REQUIRED_FROM = dayjs().add(10, 'day').toISOString();
    expect(cardNeededFrom({ subscription: window() })).toBeNull();
    const longer = { subscription: row({ subscriptionTier: 'BASE', cancelAt: dayjs().add(20, 'day').toDate() }) };
    expect(cardNeededFrom(longer)).toEqual(windowCardRequiredFrom());
  });

  it('reads the date only when it is one', () => {
    expect(windowCardRequiredFrom()).toBeNull();
    process.env.WINDOW_CARD_REQUIRED_FROM = 'soon';
    expect(windowCardRequiredFrom()).toBeNull();
    process.env.WINDOW_CARD_REQUIRED_FROM = '2027-01-01T00:00:00Z';
    expect(windowCardRequiredFrom()).toEqual(new Date('2027-01-01T00:00:00Z'));
  });

  it('closes a group as soon as its name leaves CARD_EXEMPTIONS', () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const all = [...CARD_EXEMPTIONS];
    try {
      for (const name of all) {
        CARD_EXEMPTIONS.splice(0, CARD_EXEMPTIONS.length, ...all.filter((n) => n !== name));
        // A workspace another exemption still covers stays open (a legacy
        // row without an end is both `noEnd` and `legacy`); the rest close.
        const group = shapes.filter((s) => s.exemption === name);
        const closed = group.filter((s) => !cardExemption(s.org));
        expect(closed.length).toBeGreaterThan(0);
        for (const shape of group) {
          const covered = !!cardExemption(shape.org);
          expect([shape.name, planStateOf(shape.org)]).toEqual([
            shape.name,
            covered ? shape.state : 'card_needed',
          ]);
          expect(canUseApp(shape.org)).toBe(covered);
        }
        // Everybody else reads as before.
        for (const shape of shapes.filter((s) => s.exemption !== name)) {
          expect([shape.name, canUseApp(shape.org)]).toEqual([shape.name, shape.open && !shape.needs]);
        }
      }
    } finally {
      CARD_EXEMPTIONS.splice(0, CARD_EXEMPTIONS.length, ...all);
    }
  });

  it('never caps a window: the row stays BASE and is no trial', () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const org = { subscription: window() };
    expect(planStateOf(org)).toBe('card_needed');
    expect(isTrialSubscription(org.subscription)).toBe(false);
    expect(trialEndsAt(org)).toBeNull();
    expect(planOf(org.subscription)).toBe('BASE');
    expect(isWindowSubscription(org)).toBe(false);
  });
});
