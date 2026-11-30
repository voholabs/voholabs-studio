// The super admin routes of the base plan switch and the provisioning revoke,
// with their services stubbed: who may call them, what they refuse, and what
// they pass on.
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/base.plan.service',
  () => ({ BasePlanService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/database/prisma/wallet/wallet.alert', () => ({
  walletAlert: jest.fn(async () => undefined),
}));
import { HttpException } from '@nestjs/common';
import { AdminController } from '@gitroom/backend/api/routes/admin.controller';
import { ProvisionController } from '@gitroom/backend/api/routes/provision.controller';

const SUPER = { id: 'u1', isSuperAdmin: true } as any;
const USER = { id: 'u2', isSuperAdmin: false } as any;

const admin = (exempted = 'exempt') => {
  const subscriptions = {
    grantBaseWindow: jest.fn(async (until: Date, apply: boolean) => ({
      apply,
      until: until.toISOString(),
    })),
    exemptOrganization: jest.fn(async () => exempted),
  };
  const organizations = {
    getOrgById: jest.fn(async (id: string) => (id === 'missing' ? null : { id })),
  };
  const basePlan = { releaseCards: jest.fn(async () => ({ released: 2 })) };
  const controller = new AdminController(
    {} as any,
    {} as any,
    subscriptions as any,
    organizations as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    basePlan as any
  );
  return { controller, subscriptions, basePlan };
};

const status = (err: unknown) => (err as HttpException).getStatus();

describe('POST /admin/base-window', () => {
  it('is a dry run unless apply is set', async () => {
    const { controller, subscriptions } = admin();
    await controller.baseWindow(SUPER, { until: '2099-01-01T00:00:00Z' });
    expect(subscriptions.grantBaseWindow).toHaveBeenCalledWith(
      new Date('2099-01-01T00:00:00Z'),
      false
    );
    await controller.baseWindow(SUPER, { until: '2099-01-01T00:00:00Z', apply: true });
    expect(subscriptions.grantBaseWindow).toHaveBeenLastCalledWith(
      new Date('2099-01-01T00:00:00Z'),
      true
    );
  });

  it('refuses an until in the past', async () => {
    const { controller, subscriptions } = admin();
    const err = await controller
      .baseWindow(SUPER, { until: '2020-01-01T00:00:00Z', apply: true })
      .catch((e) => e);
    expect(status(err)).toBe(400);
    expect(subscriptions.grantBaseWindow).not.toHaveBeenCalled();
  });

  it('is for super admins only', async () => {
    const { controller, subscriptions } = admin();
    await expect(
      controller.baseWindow(USER, { until: '2099-01-01T00:00:00Z' })
    ).rejects.toBeInstanceOf(HttpException);
    expect(subscriptions.grantBaseWindow).not.toHaveBeenCalled();
  });
});

describe('POST /admin/base-plan/exempt', () => {
  it('exempts a workspace that has a row', async () => {
    const { controller, subscriptions } = admin();
    await expect(controller.basePlanExempt(SUPER, { org: 'o1' })).resolves.toEqual({
      orgId: 'o1',
      exempt: true,
    });
    expect(subscriptions.exemptOrganization).toHaveBeenCalledWith('o1');
  });

  it('answers 404 for a workspace without a row or with a paid grant', async () => {
    for (const result of ['noRow', 'paidGrant']) {
      const { controller } = admin(result);
      const err = await controller.basePlanExempt(SUPER, { org: 'o1' }).catch((e) => e);
      expect(status(err)).toBe(404);
    }
  });

  it('answers 409 for a workspace with an active plan of another tier', async () => {
    const { controller } = admin('activePlan');
    const err = await controller.basePlanExempt(SUPER, { org: 'o1' }).catch((e) => e);
    expect(status(err)).toBe(409);
    expect((err as HttpException).message).toMatch(/already has an active plan/);
  });

  it('answers 404 for an unknown workspace without writing', async () => {
    const { controller, subscriptions } = admin();
    const err = await controller.basePlanExempt(SUPER, { org: 'missing' }).catch((e) => e);
    expect(status(err)).toBe(404);
    expect(subscriptions.exemptOrganization).not.toHaveBeenCalled();
  });

  it('is for super admins only', async () => {
    const { controller, subscriptions } = admin();
    await expect(controller.basePlanExempt(USER, { org: 'o1' })).rejects.toBeInstanceOf(
      HttpException
    );
    expect(subscriptions.exemptOrganization).not.toHaveBeenCalled();
  });
});

describe('POST /admin/base-plan/release-cards', () => {
  it('releases the workspace cards through the base plan service', async () => {
    const { controller, basePlan } = admin();
    await expect(controller.basePlanReleaseCards(SUPER, { org: 'o1' })).resolves.toEqual({
      orgId: 'o1',
      released: 2,
    });
    expect(basePlan.releaseCards).toHaveBeenCalledWith('o1');
  });

  it('answers 409 and changes nothing while a base subscription is open', async () => {
    const { controller, basePlan } = admin();
    basePlan.releaseCards.mockResolvedValueOnce('subscriptionOpen' as any);
    const refused = await controller
      .basePlanReleaseCards(SUPER, { org: 'o1' })
      .catch((e) => e);
    expect(status(refused)).toBe(409);
    expect((refused as HttpException).message).toBe(
      'This organization has a base plan subscription that has not ended. Its cards stay claimed while it is open. Nothing was changed'
    );
  });

  it('is for super admins only', async () => {
    const { controller, basePlan } = admin();
    await expect(
      controller.basePlanReleaseCards(USER, { org: 'o1' })
    ).rejects.toBeInstanceOf(HttpException);
    expect(basePlan.releaseCards).not.toHaveBeenCalled();
  });
});

describe('POST /public/provision/access with revoke', () => {
  const SECRET = 'x'.repeat(40);
  const original = process.env.PROVISION_SECRET;
  beforeAll(() => {
    process.env.PROVISION_SECRET = SECRET;
  });
  afterAll(() => {
    process.env.PROVISION_SECRET = original;
  });

  it('only expires its own apex-stripe grant and answers access false either way', async () => {
    for (const count of [0, 1]) {
      const subscriptions = {
        revokeByIdentifier: jest.fn(async () => ({ count })),
        removeWhitelistFromOrganization: jest.fn(),
      };
      const controller = new ProvisionController(
        { getOrgById: jest.fn(async () => ({ id: 'o1' })) } as any,
        subscriptions as any,
        {} as any,
        {} as any
      );
      await expect(
        controller.access(SECRET, { orgId: 'o1', revoke: true } as any)
      ).resolves.toEqual({ orgId: 'o1', access: false });
      expect(subscriptions.revokeByIdentifier).toHaveBeenCalledWith('o1', 'apex-stripe');
      expect(subscriptions.removeWhitelistFromOrganization).not.toHaveBeenCalled();
    }
  });
});
