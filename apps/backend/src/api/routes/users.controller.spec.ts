process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/services/payment/payment.service', () => ({
  PaymentService: class {},
}));
jest.mock('@gitroom/backend/services/auth/auth.service', () => ({
  AuthService: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/database/prisma/users/users.service', () => ({
  UsersService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/track/track.service', () => ({
  TrackService: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/agent-connections/agent-connection.service',
  () => ({ AgentConnectionService: class {} })
);

import { UsersController } from '@gitroom/backend/api/routes/users.controller';

const day = 86400000;
const past = new Date(Date.now() - day);
const future = new Date(Date.now() + 5 * day);
const plus = {
  plusSubscriptionId: 'sub_plus',
  plusStatus: 'active',
  plusPeriodEnd: future,
  frozenAt: null as Date | null,
};

const self = async (
  subscription: any,
  wallet: any = null,
  settings: Record<string, string> = {},
  userOver: Record<string, any> = {}
) => {
  const walletService = {
    access: jest.fn(async () => ({ open: false, plus: !!wallet })),
    settings: jest.fn(async () => settings),
  };
  const controller = new UsersController(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    walletService as any,
    {} as any
  );
  const organization: any = {
    id: 'org-1',
    apiKey: 'k',
    users: [{ role: 'ADMIN' }],
    subscription,
    wallet,
  };
  const user: any = {
    id: 'user-1',
    email: 'a@b.co',
    termsVersion: 'current',
    ...userOver,
  };
  return controller.getSelf(user, organization, {
    cookies: {},
    headers: {},
  } as any) as Promise<any>;
};

describe('GET /user/self plan', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    process.env = { ...OLD_ENV };
    delete process.env.PAYWALL_ENFORCED;
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    delete process.env.STRIPE_SECRET_KEY;
  });
  afterEach(() => {
    process.env = OLD_ENV;
  });

  it('never reports blocked with the paywall off', async () => {
    const answer = await self({ subscriptionTier: 'ULTIMATE', cancelAt: past });
    expect(answer.plan).toEqual({ state: 'none', endsAt: null, blocked: false, windowSubscribed: false });
    expect(answer.tier).toBe('FREE');
    expect(answer.totalChannels).toBe(10000);
  });

  it('reports blocked for a workspace without a plan once the paywall is on', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const answer = await self({ subscriptionTier: 'TRIAL', cancelAt: past, totalChannels: 10 });
    expect(answer.plan).toEqual({ state: 'none', endsAt: null, blocked: true, windowSubscribed: false });
  });

  it('never reports blocked to a super admin, whom the access gate lets through', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const row = { subscriptionTier: 'TRIAL', cancelAt: past, totalChannels: 10 };
    const admin = await self(row, null, {}, { isSuperAdmin: true });
    expect(admin.plan).toEqual({ state: 'none', endsAt: null, blocked: false, windowSubscribed: false });
    expect(admin.admin).toBe(true);
    // Anybody else on the same workspace is still blocked.
    const member = await self(row, null, {}, { isSuperAdmin: false });
    expect(member.plan.blocked).toBe(true);
  });

  it('reports the legacy plan as before', async () => {
    const answer = await self({ subscriptionTier: 'ULTIMATE', cancelAt: null, totalChannels: 1000000 });
    expect(answer.plan).toEqual({ state: 'included', endsAt: null, blocked: false, windowSubscribed: false });
    expect(answer.tier).toBe('ULTIMATE');
    expect(answer.payAsYouGo).toBe(false);
  });

  it('reports a trial as FREE with its own cap and the end of the trial itself', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const answer = await self(
      {
        subscriptionTier: 'TRIAL',
        provider: 'studio-stripe',
        cancelAt: future,
        totalChannels: 10,
      },
      null,
      { base_slack_hours: '24' }
    );
    expect(answer.tier).toBe('FREE');
    expect(answer.totalChannels).toBe(10);
    expect(answer.plan).toEqual({
      state: 'trial',
      endsAt: new Date(future.getTime() - day).toISOString(),
      blocked: false,
      windowSubscribed: false,
    });
  });

  it('reports a trial with Plus as Plus, without the trial cap', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const answer = await self(
      {
        subscriptionTier: 'TRIAL',
        provider: 'studio-stripe',
        cancelAt: future,
        totalChannels: 10,
      },
      plus
    );
    expect(answer.plan).toEqual({ state: 'plus', endsAt: null, blocked: false, windowSubscribed: false });
    expect(answer.totalChannels).toBe(10000);
  });

  it('reads only a whole number of slack hours', async () => {
    const trial = {
      subscriptionTier: 'TRIAL',
      provider: 'studio-stripe',
      cancelAt: future,
      totalChannels: 10,
    };
    for (const value of ['2.5', '-3', 'x', '']) {
      const answer = await self(trial, null, { base_slack_hours: value });
      expect(answer.plan.endsAt).toBe(future.toISOString());
    }
  });

  it('reports a free window as FREE with the end of the window', async () => {
    const answer = await self({
      subscriptionTier: 'BASE',
      cancelAt: future,
      totalChannels: 1000000,
    });
    expect(answer.tier).toBe('FREE');
    expect(answer.plan).toEqual({
      state: 'window',
      endsAt: future.toISOString(),
      blocked: false,
      windowSubscribed: false,
    });
  });

  it('reports a window with its subscription set up, ending at the window itself', async () => {
    const answer = await self(
      {
        subscriptionTier: 'BASE',
        provider: 'studio-stripe-window',
        identifier: 'sub_1',
        cancelAt: future,
        totalChannels: 1000000,
      },
      null,
      { base_slack_hours: '24' }
    );
    expect(answer.tier).toBe('FREE');
    expect(answer.totalChannels).toBe(10000);
    expect(answer.plan).toEqual({
      state: 'window',
      endsAt: new Date(future.getTime() - day).toISOString(),
      blocked: false,
      windowSubscribed: true,
    });
  });

  it('reports Plus, without an end and without leaking the wallet', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const answer = await self({ subscriptionTier: 'ULTIMATE', cancelAt: past }, plus);
    expect(answer.plan).toEqual({ state: 'plus', endsAt: null, blocked: false, windowSubscribed: false });
    expect(answer.wallet).toBeUndefined();
    expect(JSON.stringify(answer)).not.toContain('sub_plus');
  });
});

describe('GET /user/organizations', () => {
  it('does not return the wallet the gate loads with each workspace', async () => {
    const controller = new UsersController(
      {} as any,
      {} as any,
      {} as any,
      {
        getOrgsByUserId: jest.fn(async () => [
          {
            id: 'org-1',
            name: 'Acme',
            users: [{ disabled: false, role: 'ADMIN' }],
            subscription: { subscriptionTier: 'BASE', cancelAt: future },
            wallet: plus,
            apiKey: 'secret',
          },
        ]),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    const answer = await controller.getOrgs({ id: 'user-1' } as any);
    expect(Object.keys(answer[0]).sort()).toEqual([
      'id',
      'name',
      'subscription',
      'users',
    ]);
  });
});
