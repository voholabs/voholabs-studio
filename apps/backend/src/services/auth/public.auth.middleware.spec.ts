process.env.FRONTEND_URL = 'https://studio.example.com';

jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service', () => ({
  OAuthService: class {},
}));

import { PublicAuthMiddleware } from '@gitroom/backend/services/auth/public.auth.middleware';

const past = new Date(Date.now() - 86400000);
const future = new Date(Date.now() + 86400000);
const expired = { subscriptionTier: 'ULTIMATE', cancelAt: past };
const plus = {
  plusSubscriptionId: 'sub_plus',
  plusStatus: 'active',
  plusPeriodEnd: future,
  frozenAt: null as Date | null,
};

const run = async (
  auth: string,
  org: any,
  headers: Record<string, string> = {},
  overrideOrg?: any
) => {
  const organizations = {
    getOrgByApiKey: jest.fn(async () => org),
    canUseSuperAdminApi: jest.fn(async () => true),
    getOrgByIdWithSubscription: jest.fn(async () => overrideOrg),
  };
  const oauth = {
    getOrgByOAuthToken: jest.fn(async () =>
      org ? { organization: org, userId: 'user-1' } : null
    ),
  };
  const middleware = new PublicAuthMiddleware(
    organizations as any,
    oauth as any
  );
  const req: any = {
    headers: { authorization: auth, ...headers },
    method: 'GET',
    path: '/posts',
  };
  const res: any = {
    status: jest.fn(() => res),
    json: jest.fn(() => res),
  };
  const next = jest.fn();
  await middleware.use(req, res, next);
  return { req, res, next };
};

describe('PublicAuthMiddleware paywall', () => {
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

  it('lets every workspace through with the paywall off', async () => {
    for (const subscription of [expired, null]) {
      const { next, res } = await run('key', { id: 'o', subscription });
      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    }
  });

  describe('with the paywall on', () => {
    beforeEach(() => {
      process.env.PAYWALL_ENFORCED = 'true';
    });

    it('answers an API key of a workspace without a plan with 402', async () => {
      const { next, res } = await run('key', {
        id: 'o',
        subscription: expired,
      });
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(402);
      expect(res.json).toHaveBeenCalledWith({
        msg: expect.stringContaining(
          'https://studio.example.com/trial-ended'
        ),
        url: 'https://studio.example.com/trial-ended',
      });
    });

    it('answers an OAuth token of a workspace without a plan with 402', async () => {
      const { next, res } = await run('pos_token', {
        id: 'o',
        subscription: expired,
      });
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(402);
    });

    it('answers a window without a card with 402, and one with its card goes through', async () => {
      const window = { subscriptionTier: 'BASE', provider: 'stripe', cancelAt: future };
      for (const auth of ['key', 'pos_token']) {
        const blocked = await run(auth, { id: 'o', subscription: window });
        expect(blocked.next).not.toHaveBeenCalled();
        expect(blocked.res.status).toHaveBeenCalledWith(402);
        const open = await run(auth, {
          id: 'o',
          subscription: { ...window, provider: 'studio-stripe-window' },
        });
        expect(open.next).toHaveBeenCalled();
      }
    });

    it('tells a window without a card that it needs one, and until when nothing is charged', async () => {
      const window = {
        subscriptionTier: 'BASE',
        provider: 'stripe',
        cancelAt: new Date('2027-01-01T00:00:00.000Z'),
      };
      const { res } = await run('key', { id: 'o', subscription: window });
      expect(res.json).toHaveBeenCalledWith({
        msg: 'This workspace needs a card on file to keep working. Add one at https://studio.example.com/trial-ended: nothing is charged before 1 January 2027.',
        url: 'https://studio.example.com/trial-ended',
      });
    });

    it('keeps the no plan wording for a workspace without a plan', async () => {
      const { res } = await run('key', { id: 'o', subscription: expired });
      expect(res.json).toHaveBeenCalledWith({
        msg: 'Your workspace has no active plan. Choose a plan at https://studio.example.com/trial-ended to carry on.',
        url: 'https://studio.example.com/trial-ended',
      });
    });

    it('lets through an active row, no row and Plus', async () => {
      for (const org of [
        { id: 'o', subscription: { ...expired, cancelAt: null as Date | null } },
        { id: 'o', subscription: null },
        { id: 'o', subscription: expired, wallet: plus },
      ]) {
        for (const auth of ['key', 'pos_token']) {
          const { next } = await run(auth, org);
          expect(next).toHaveBeenCalled();
        }
      }
    });

    it('does not hold the super admin API to the plan of the workspace it acts as', async () => {
      const { next, req } = await run(
        'key',
        { id: 'admin', subscription: { ...expired, cancelAt: null } },
        { 'x-postiz-org': 'target' },
        { id: 'target', subscription: expired }
      );
      expect(next).toHaveBeenCalled();
      expect(req.org.id).toBe('target');
    });
  });
});
