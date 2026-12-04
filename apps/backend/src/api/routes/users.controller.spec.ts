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
    includedPostProviders: jest.fn(async () => [] as string[]),
  };
  const controller = new UsersController(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    walletService as any,
    {} as any,
    {} as any,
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
    expect(answer.plan).toEqual({ state: 'none', endsAt: null, blocked: false, windowSubscribed: false, cardNeededFrom: null });
    expect(answer.tier).toBe('FREE');
    expect(answer.totalChannels).toBe(10000);
  });

  it('reports blocked for a workspace without a plan once the paywall is on', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const answer = await self({ subscriptionTier: 'TRIAL', cancelAt: past, totalChannels: 10 });
    expect(answer.plan).toEqual({ state: 'none', endsAt: null, blocked: true, windowSubscribed: false, cardNeededFrom: null });
  });

  it('never reports blocked to a super admin, whom the access gate lets through', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const row = { subscriptionTier: 'TRIAL', cancelAt: past, totalChannels: 10 };
    const admin = await self(row, null, {}, { isSuperAdmin: true });
    expect(admin.plan).toEqual({ state: 'none', endsAt: null, blocked: false, windowSubscribed: false, cardNeededFrom: null });
    expect(admin.admin).toBe(true);
    // Anybody else on the same workspace is still blocked.
    const member = await self(row, null, {}, { isSuperAdmin: false });
    expect(member.plan.blocked).toBe(true);
  });

  it('reports the legacy plan as before', async () => {
    const answer = await self({ subscriptionTier: 'ULTIMATE', cancelAt: null, totalChannels: 1000000 });
    expect(answer.plan).toEqual({ state: 'included', endsAt: null, blocked: false, windowSubscribed: false, cardNeededFrom: null });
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
      cardNeededFrom: null,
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
    expect(answer.plan).toEqual({ state: 'plus', endsAt: null, blocked: false, windowSubscribed: false, cardNeededFrom: null });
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
      cardNeededFrom: null,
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
      cardNeededFrom: null,
    });
  });

  it('reports a window without a card as card_needed and blocked once the paywall is on', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const window = { subscriptionTier: 'BASE', provider: 'stripe', cancelAt: future, totalChannels: 1000000 };
    const answer = await self(window);
    expect(answer.tier).toBe('FREE');
    expect(answer.plan).toEqual({
      state: 'card_needed',
      endsAt: future.toISOString(),
      blocked: true,
      windowSubscribed: false,
      cardNeededFrom: null,
    });
    const admin = await self(window, null, {}, { isSuperAdmin: true });
    expect(admin.plan.blocked).toBe(false);
  });

  it('reports when a window will need its card while that is held back', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const from = new Date(Date.now() + 2 * day);
    process.env.WINDOW_CARD_REQUIRED_FROM = from.toISOString();
    try {
      const answer = await self({ subscriptionTier: 'BASE', cancelAt: future });
      expect(answer.plan).toEqual({
        state: 'window',
        endsAt: future.toISOString(),
        blocked: false,
        windowSubscribed: false,
        cardNeededFrom: from.toISOString(),
      });
    } finally {
      delete process.env.WINDOW_CARD_REQUIRED_FROM;
    }
  });

  it('reports Plus, without an end and without leaking the wallet', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const answer = await self({ subscriptionTier: 'ULTIMATE', cancelAt: past }, plus);
    expect(answer.plan).toEqual({ state: 'plus', endsAt: null, blocked: false, windowSubscribed: false, cardNeededFrom: null });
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

describe('deleting an account or a workspace cancels its billing first', () => {
  const setup = (fail?: 'payment' | 'base' | 'plus') => {
    const calls: string[] = [];
    const step = (name: string) =>
      jest.fn(async (orgId: string) => {
        calls.push(`${name}:${orgId}`);
        if (fail === name) throw new Error('stripe down');
        return { cancelled: [] as string[] };
      });
    const payment = { cancelAllSubscriptions: step('payment') };
    const basePlan = { cancelForDeletion: step('base') };
    const plusService = { cancelForDeletion: step('plus') };
    const users = {
      getOrgsToDeleteForAccount: jest.fn(async () => [{ id: 'org-own' }]),
      deleteAccount: jest.fn(async () => {
        calls.push('scrub');
        return { deletedOrgs: [] as any[] };
      }),
      getOrgToDelete: jest.fn(async () => ({ id: 'org-1' })),
      deleteOrganization: jest.fn(async () => {
        calls.push('delete-org');
      }),
    };
    const wallet = { balance: jest.fn(async () => 0) };
    const controller = new UsersController(
      {} as any,
      payment as any,
      {} as any,
      {} as any,
      users as any,
      {} as any,
      wallet as any,
      {} as any,
      basePlan as any,
      plusService as any
    );
    const response: any = {
      header: jest.fn(),
      cookie: jest.fn(),
      clearCookie: jest.fn(),
      status: jest.fn(() => ({ send: jest.fn() })),
    };
    return { controller, calls, users, payment, basePlan, plusService, response };
  };
  const req: any = { cookies: {}, headers: {} };

  it('cancels the payment provider, the base plan and Plus of each workspace that goes, then scrubs', async () => {
    const { controller, calls, response } = setup();
    await controller.deleteAccount({ id: 'user-1' } as any, req, response);
    expect(calls).toEqual(['payment:org-own', 'base:org-own', 'plus:org-own', 'scrub']);
  });

  it('only cancels for the workspaces deleted with the account', async () => {
    const { controller, users, basePlan, plusService, response } = setup();
    users.getOrgsToDeleteForAccount.mockResolvedValue([]);
    await controller.deleteAccount({ id: 'user-1' } as any, req, response);
    expect(basePlan.cancelForDeletion).not.toHaveBeenCalled();
    expect(plusService.cancelForDeletion).not.toHaveBeenCalled();
    expect(users.deleteAccount).toHaveBeenCalled();
  });

  for (const fail of ['payment', 'base', 'plus'] as const) {
    it(`refuses the deletion and scrubs nothing when the ${fail} cancel fails`, async () => {
      const { controller, users, response } = setup(fail);
      await expect(
        controller.deleteAccount({ id: 'user-1' } as any, req, response)
      ).rejects.toThrow('Could not cancel your subscription');
      expect(users.deleteAccount).not.toHaveBeenCalled();
    });
  }

  it('cancels the same three before a workspace is deleted on its own', async () => {
    const { controller, calls } = setup();
    await controller.deleteOrganization({ id: 'user-1' } as any, { id: 'org-1' } as any, req);
    expect(calls).toEqual(['payment:org-1', 'base:org-1', 'plus:org-1', 'delete-org']);
  });

  it('refuses to delete a workspace when Stripe fails', async () => {
    const { controller, users } = setup('base');
    await expect(
      controller.deleteOrganization({ id: 'user-1' } as any, { id: 'org-1' } as any, req)
    ).rejects.toThrow('Could not cancel your subscription');
    expect(users.deleteOrganization).not.toHaveBeenCalled();
  });
});
