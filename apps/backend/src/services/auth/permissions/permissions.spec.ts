// Run from the repo root:
//   pnpm exec jest -c libraries/nestjs-libraries/jest.config.ts \
//     --roots '<rootDir>/apps/backend/src' apps/backend/src/services/auth/permissions
// Plain stubs only.
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/database/prisma/posts/posts.service', () => ({
  PostsService: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service',
  () => ({ WebhooksService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/database/prisma/wallet/wallet.service', () => ({
  WalletService: class {},
}));
import { PermissionsService } from '@gitroom/backend/services/auth/permissions/permissions.service';
import { skipsPolicies } from '@gitroom/backend/services/auth/permissions/permissions.guard';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';

const whitelisted: Record<string, unknown> = {
  id: 's1',
  subscriptionTier: 'PRO',
  totalChannels: 10,
  cancelAt: null,
  deletedAt: null,
  isLifetime: true,
};

const service = () =>
  new PermissionsService(
    {
      getSubscriptionByOrganizationId: jest.fn(async () => whitelisted),
      getSubscription: jest.fn(async () => whitelisted),
    } as any,
    {} as any,
    { getIntegrationsList: jest.fn(async () => []) } as any,
    {} as any,
    { unlocks: jest.fn(async () => false) } as any
  );

const can = async (
  role: 'USER' | 'ADMIN' | 'SUPERADMIN',
  section: Sections
) => {
  const ability = await service().check('org', new Date(), role, [
    [AuthorizationActions.Create, section],
  ]);
  return ability.can(AuthorizationActions.Create, section);
};

describe('PermissionsService ADMIN section', () => {
  const OLD_ENV = process.env;
  afterEach(() => {
    process.env = OLD_ENV;
  });

  describe('without Stripe', () => {
    beforeEach(() => {
      process.env = { ...OLD_ENV };
      delete process.env.STRIPE_PUBLISHABLE_KEY;
    });

    it('still lifts plan limits for everyone', async () => {
      expect(await can('USER', Sections.AI)).toBe(true);
      expect(await can('USER', Sections.CHANNEL)).toBe(true);
    });

    it('keeps ADMIN to admins', async () => {
      expect(await can('USER', Sections.ADMIN)).toBe(false);
      expect(await can('ADMIN', Sections.ADMIN)).toBe(true);
      expect(await can('SUPERADMIN', Sections.ADMIN)).toBe(true);
    });
  });

  describe('with Stripe', () => {
    beforeEach(() => {
      process.env = { ...OLD_ENV, STRIPE_PUBLISHABLE_KEY: 'pk_test' };
    });

    it('keeps ADMIN to admins', async () => {
      expect(await can('USER', Sections.ADMIN)).toBe(false);
      expect(await can('ADMIN', Sections.ADMIN)).toBe(true);
    });
  });
});

describe('skipsPolicies', () => {
  it('skips sign-in and the connect callbacks', () => {
    expect(skipsPolicies('/auth')).toBe(true);
    expect(skipsPolicies('/auth/login')).toBe(true);
    expect(skipsPolicies('/integrations/social-connect/x')).toBe(true);
    expect(skipsPolicies('/integrations/provider/abc/connect')).toBe(true);
  });

  it('checks routes that only contain those words', () => {
    expect(skipsPolicies('/skills/authority-building')).toBe(false);
    expect(skipsPolicies('/public/v1/skills/auth')).toBe(false);
    expect(skipsPolicies('/authors')).toBe(false);
    expect(skipsPolicies('/oauth/authorize')).toBe(false);
    expect(skipsPolicies('/integrations/providers')).toBe(false);
    expect(skipsPolicies('/posts')).toBe(false);
  });
});

describe('PermissionsService FLOWS section', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    process.env = { ...OLD_ENV, STRIPE_PUBLISHABLE_KEY: 'pk_test' };
  });
  afterEach(() => {
    process.env = OLD_ENV;
  });

  const flows = async (subscription: any, unlocked: string[]) => {
    const unlocks = jest.fn(async (_org: string, key: string) =>
      unlocked.includes(key)
    );
    const ability = await new PermissionsService(
      {
        getSubscriptionByOrganizationId: jest.fn(async () => subscription),
        getSubscription: jest.fn(async () => subscription),
      } as any,
      {} as any,
      { getIntegrationsList: jest.fn(async () => []) } as any,
      {} as any,
      { unlocks } as any
    ).check('org', new Date(), 'USER', [
      [AuthorizationActions.Create, Sections.FLOWS],
    ]);
    return {
      open: ability.can(AuthorizationActions.Create, Sections.FLOWS),
      unlocks,
    };
  };
  const expired = { ...whitelisted, subscriptionTier: 'FREE', cancelAt: '2020-01-01' };

  it('opens on a paid plan', async () => {
    expect((await flows(whitelisted, [])).open).toBe(true);
  });

  it('opens on the free plan once Plus opens the flows key', async () => {
    const plus = await flows(expired, ['flows']);
    expect(plus.open).toBe(true);
    expect(plus.unlocks).toHaveBeenCalledWith('org', 'flows');
  });

  it('stays closed on the free plan without Plus, even with skills open', async () => {
    expect((await flows(expired, ['skills', 'brief'])).open).toBe(false);
  });
});

describe('PermissionsService on the scheduler tiers', () => {
  const OLD_ENV = process.env;
  afterEach(() => {
    process.env = OLD_ENV;
  });

  const future = new Date(Date.now() + 86400000).toISOString();
  const createdAt = new Date(Date.now() - 3 * 86400000);
  const trial = {
    id: 's1',
    subscriptionTier: 'TRIAL',
    totalChannels: 10,
    cancelAt: future,
    deletedAt: null as Date | null,
    createdAt,
  };
  const base = { ...trial, subscriptionTier: 'BASE', totalChannels: 1000000 };

  const check = async (
    subscription: any,
    section: Sections,
    { channels = 0, posts = 0, plus = false } = {}
  ) => {
    const hasPlus = jest.fn(async () => plus);
    const ability = await new PermissionsService(
      {
        getSubscriptionByOrganizationId: jest.fn(async () => subscription),
        getSubscription: jest.fn(async () => subscription),
      } as any,
      { countPostsFromDay: jest.fn(async () => posts) } as any,
      {
        getIntegrationsList: jest.fn(async () =>
          Array.from({ length: channels }, () => ({ refreshNeeded: false }))
        ),
      } as any,
      {} as any,
      { unlocks: jest.fn(async () => false), hasPlus } as any
    ).check('org', new Date(), 'ADMIN', [
      [AuthorizationActions.Create, section],
    ]);
    return {
      can: ability.can(AuthorizationActions.Create, section),
      hasPlus,
    };
  };

  for (const stripe of [false, true]) {
    describe(stripe ? 'with Stripe' : 'without Stripe', () => {
      beforeEach(() => {
        process.env = { ...OLD_ENV };
        if (stripe) {
          process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
        } else {
          delete process.env.STRIPE_PUBLISHABLE_KEY;
        }
        delete process.env.STRIPE_SECRET_KEY;
      });

      it('holds a trial to 10 accounts', async () => {
        expect((await check(trial, Sections.CHANNEL, { channels: 9 })).can).toBe(true);
        expect((await check(trial, Sections.CHANNEL, { channels: 10 })).can).toBe(false);
      });

      it('holds a trial to 100 posts a month', async () => {
        expect((await check(trial, Sections.POSTS_PER_MONTH, { posts: 99 })).can).toBe(true);
        expect((await check(trial, Sections.POSTS_PER_MONTH, { posts: 100 })).can).toBe(false);
      });

      it('lifts both caps for a trial with Plus', async () => {
        expect(
          (await check(trial, Sections.CHANNEL, { channels: 10, plus: true })).can
        ).toBe(true);
        expect(
          (await check(trial, Sections.POSTS_PER_MONTH, { posts: 100, plus: true })).can
        ).toBe(true);
      });

      it('takes the quota path for the base plan, without the trial caps', async () => {
        const channels = await check(base, Sections.CHANNEL, { channels: 50 });
        expect(channels.can).toBe(true);
        expect(channels.hasPlus).not.toHaveBeenCalled();
        expect((await check(base, Sections.POSTS_PER_MONTH, { posts: 5000 })).can).toBe(true);
        // The scheduler, not the legacy plan: AI is not lifted.
        expect((await check(base, Sections.AI)).can).toBe(false);
        expect((await check(trial, Sections.AI)).can).toBe(false);
      });
    });
  }
});
