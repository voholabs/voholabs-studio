// The base window backfill, the exempt row and the provisioning revoke, on a
// fixture of every row shape found on prod. Plain stubs stand in for Prisma;
// the in-memory repository below applies exactly the conditions
// SubscriptionRepository sends, and the repository tests pin those conditions.
jest.mock('@gitroom/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);
import dayjs from 'dayjs';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { SubscriptionRepository } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.repository';
import {
  canUseApp,
  PAID_IDENTIFIERS,
  SCHEDULER_TIERS,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';

const UNTIL = new Date('2027-01-01T00:00:00Z');
const past = (days = 30) => dayjs().subtract(days, 'day').toDate();
const future = (days = 30) => dayjs().add(days, 'day').toDate();

interface Row {
  organizationId: string;
  subscriptionTier: string;
  totalChannels: number;
  period: string;
  provider: string;
  identifier: string | null;
  cancelAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
}

const row = (organizationId: string, fields: Partial<Row> = {}): Row => ({
  organizationId,
  subscriptionTier: 'ULTIMATE',
  totalChannels: 1000000,
  period: 'MONTHLY',
  provider: 'stripe',
  identifier: `id-${organizationId}`,
  cancelAt: past(),
  deletedAt: null,
  createdAt: new Date('2026-07-01T00:00:00Z'),
  ...fields,
});

// Every shape of section 2.10, with made-up ids. The named workspaces of the
// plan are here by shape: Beanology, Livepeer and Livepeer Foundation forever
// rows; Beanology v2 and Catalystsystems v2 expired with Plus; Catalyst
// Systems apex-stripe until 2027-01-01; three Catalyst workspaces without a
// row; and the three Livepeer workspaces after the exempt pre-step.
const fixture = () => ({
  rows: [
    row('expired-1'),
    row('expired-2', { cancelAt: past(200) }),
    row('expired-no-identifier', { identifier: null }),
    row('expired-standard', { subscriptionTier: 'STANDARD' }),
    row('beanology-v2-expired-with-plus'),
    row('catalystsystems-v2-expired-with-plus'),
    row('beanology-forever', { cancelAt: null }),
    row('livepeer-forever', { cancelAt: null }),
    row('livepeer-foundation-forever', { cancelAt: null }),
    row('livepeer-exempt', { subscriptionTier: 'BASE', cancelAt: null }),
    row('livepeer-foundation-exempt-1', { subscriptionTier: 'BASE', cancelAt: null }),
    row('livepeer-foundation-exempt-2', { subscriptionTier: 'BASE', cancelAt: null }),
    row('catalyst-apex-active', { identifier: 'apex-stripe', cancelAt: UNTIL }),
    row('apex-expired', { identifier: 'apex-stripe', cancelAt: past(2) }),
    row('future-row', { cancelAt: future(10) }),
    row('trial-before-checkout', { subscriptionTier: 'TRIAL', totalChannels: 10 }),
    row('trial-running', {
      subscriptionTier: 'TRIAL',
      provider: 'studio-stripe',
      cancelAt: future(5),
    }),
    row('base-paid', { subscriptionTier: 'BASE', provider: 'studio-stripe', cancelAt: future() }),
    row('base-payment-failed', {
      subscriptionTier: 'BASE',
      provider: 'studio-stripe',
      cancelAt: past(1),
    }),
    row('soft-deleted', { deletedAt: past(10) }),
  ],
  organizations: [
    'catalyst-systems-no-row',
    'catalyst-no-row-2',
    'catalyst-no-row-3',
  ],
});

// Applies the `where` of SubscriptionRepository's writes to the fixture, the
// way Postgres would (`notIn` leaves NULL out, hence the explicit OR).
const fakeRepository = (data: ReturnType<typeof fixture>) => ({
  getSubscriptionShapes: jest.fn(async () =>
    data.rows.map(({ organizationId, subscriptionTier, cancelAt, deletedAt, identifier }) => ({
      organizationId,
      subscriptionTier,
      cancelAt,
      deletedAt,
      identifier,
    }))
  ),
  getOrganizationIdsWithoutSubscription: jest.fn(async () =>
    data.organizations.map((id) => ({ id }))
  ),
  setBaseWindow: jest.fn(
    async (until: Date, now: Date, tiers: string[], keep: string[]) => {
      let count = 0;
      for (const r of data.rows) {
        if (
          !r.deletedAt &&
          r.cancelAt &&
          r.cancelAt.getTime() <= now.getTime() &&
          !tiers.includes(r.subscriptionTier) &&
          (r.identifier === null || !keep.includes(r.identifier))
        ) {
          r.subscriptionTier = 'BASE';
          r.cancelAt = until;
          count++;
        }
      }
      return { count };
    }
  ),
  getSubscriptionShape: jest.fn(async (organizationId: string) => {
    const r = data.rows.find((x) => x.organizationId === organizationId);
    return r
      ? {
          subscriptionTier: r.subscriptionTier,
          cancelAt: r.cancelAt,
          deletedAt: r.deletedAt,
          identifier: r.identifier,
        }
      : null;
  }),
  setExempt: jest.fn(
    async (organizationId: string, keep: string[], tiers: string[], now: Date) => {
      let count = 0;
      for (const r of data.rows) {
        if (
          r.organizationId === organizationId &&
          (r.identifier === null || !keep.includes(r.identifier)) &&
          (tiers.includes(r.subscriptionTier) ||
            !!r.deletedAt ||
            (!!r.cancelAt && r.cancelAt.getTime() <= now.getTime()))
        ) {
          r.subscriptionTier = 'BASE';
          r.cancelAt = null;
          r.deletedAt = null;
          count++;
        }
      }
      return { count };
    }
  ),
  revokeByIdentifier: jest.fn(async (organizationId: string, identifier: string) => {
    let count = 0;
    for (const r of data.rows) {
      if (
        r.organizationId === organizationId &&
        r.identifier === identifier &&
        !r.deletedAt
      ) {
        r.cancelAt = new Date();
        count++;
      }
    }
    return { count };
  }),
});

const setup = () => {
  const data = fixture();
  const repository = fakeRepository(data);
  const service = new SubscriptionService(repository as any, {} as any, {} as any);
  const find = (id: string) => data.rows.find((r) => r.organizationId === id)!;
  return { data, repository, service, find };
};

describe('grantBaseWindow', () => {
  it('counts every shape in a dry run and writes nothing', async () => {
    const { data, repository, service } = setup();
    const before = JSON.stringify(data);
    const result = await service.grantBaseWindow(UNTIL, false);
    expect(repository.setBaseWindow).not.toHaveBeenCalled();
    expect(JSON.stringify(data)).toBe(before);
    expect(result).toEqual({
      apply: false,
      until: '2027-01-01T00:00:00.000Z',
      updated: 0,
      counts: {
        expired: 6,
        forever: 6,
        active: 1,
        paidIdentifier: 2,
        schedulerTier: 4,
        softDeleted: 1,
        noRow: 3,
      },
      skipped: {
        forever: [
          'beanology-forever',
          'livepeer-forever',
          'livepeer-foundation-forever',
          'livepeer-exempt',
          'livepeer-foundation-exempt-1',
          'livepeer-foundation-exempt-2',
        ],
        active: ['future-row'],
        paidIdentifier: ['catalyst-apex-active', 'apex-expired'],
        softDeleted: ['soft-deleted'],
        noRow: ['catalyst-systems-no-row', 'catalyst-no-row-2', 'catalyst-no-row-3'],
      },
    });
  });

  it('gives exactly the expired rows the window, keeping the rest of each row', async () => {
    const { data, service, find } = setup();
    const before = new Map(data.rows.map((r) => [r.organizationId, { ...r }]));
    const result = await service.grantBaseWindow(UNTIL, true);
    expect(result.updated).toBe(result.counts.expired);

    const windowed = [
      'expired-1',
      'expired-2',
      'expired-no-identifier',
      'expired-standard',
      'beanology-v2-expired-with-plus',
      'catalystsystems-v2-expired-with-plus',
    ];
    for (const r of data.rows) {
      const was = before.get(r.organizationId)!;
      if (windowed.includes(r.organizationId)) {
        expect(r).toEqual({ ...was, subscriptionTier: 'BASE', cancelAt: UNTIL });
        expect(canUseApp({ subscription: r })).toBe(true);
      } else {
        expect(r).toEqual(was);
      }
    }
    expect(find('expired-1')).toEqual({
      organizationId: 'expired-1',
      subscriptionTier: 'BASE',
      totalChannels: 1000000,
      period: 'MONTHLY',
      provider: 'stripe',
      identifier: 'id-expired-1',
      cancelAt: UNTIL,
      deletedAt: null,
      createdAt: new Date('2026-07-01T00:00:00Z'),
    });
  });

  it('sends the scheduler tiers and the paid identifiers as the rows to keep', async () => {
    const { repository, service } = setup();
    await service.grantBaseWindow(UNTIL, true);
    const [until, now, tiers, keep] = repository.setBaseWindow.mock.calls[0];
    expect(until).toBe(UNTIL);
    expect(now).toBeInstanceOf(Date);
    expect(tiers).toEqual(SCHEDULER_TIERS);
    expect(keep).toEqual(PAID_IDENTIFIERS);
    expect(keep).toContain('apex-stripe');
  });

  it('lists a workspace whose only row is soft-deleted under softDeleted, whatever the row was, and leaves it', async () => {
    const { data, service, find } = setup();
    const softDeleted = [
      row('soft-deleted-forever', { cancelAt: null, deletedAt: past(3) }),
      row('soft-deleted-apex', { identifier: 'apex-stripe', cancelAt: future(), deletedAt: past(3) }),
      row('soft-deleted-trial', { subscriptionTier: 'TRIAL', deletedAt: past(3) }),
      row('soft-deleted-base', { subscriptionTier: 'BASE', cancelAt: future(), deletedAt: past(3) }),
    ];
    data.rows.push(...softDeleted);
    const ids = ['soft-deleted', ...softDeleted.map((r) => r.organizationId)];
    const before = ids.map((id) => ({ ...find(id) }));

    for (const apply of [false, true]) {
      const result = await service.grantBaseWindow(UNTIL, apply);
      expect(result.counts.softDeleted).toBe(5);
      expect(result.skipped.softDeleted).toEqual(ids);
      // Listed once (so never also as a workspace without a row).
      const listed = Object.values(result.skipped).flat();
      for (const id of ids) {
        expect(listed.filter((x) => x === id)).toHaveLength(1);
      }
    }
    expect(ids.map((id) => find(id))).toEqual(before);
    // The gate reads it as no plan.
    for (const id of ids) {
      expect(canUseApp({ subscription: find(id) })).toBe(false);
    }
  });

  it('is idempotent: a second run changes nothing and creates nothing', async () => {
    const { data, service } = setup();
    await service.grantBaseWindow(UNTIL, true);
    const afterFirst = JSON.stringify(data);
    const second = await service.grantBaseWindow(UNTIL, true);
    expect(second.updated).toBe(0);
    expect(second.counts.expired).toBe(0);
    expect(second.counts.schedulerTier).toBe(10);
    expect(JSON.stringify(data)).toBe(afterFirst);
    expect(data.rows).toHaveLength(20);
    expect(second.counts.noRow).toBe(3);
  });
});

describe('exemptOrganization', () => {
  it('makes an expired row a BASE row with no end, keeping the rest', async () => {
    const { service, find } = setup();
    const was = { ...find('expired-1') };
    await expect(service.exemptOrganization('expired-1')).resolves.toBe('exempt');
    expect(find('expired-1')).toEqual({ ...was, subscriptionTier: 'BASE', cancelAt: null });
    expect(canUseApp({ subscription: find('expired-1') })).toBe(true);
  });

  it.each([
    ['an expired legacy row', 'expired-2'],
    ['an expired STANDARD row', 'expired-standard'],
    ['an expired row without an identifier', 'expired-no-identifier'],
    ['a soft-deleted row', 'soft-deleted'],
    ['a TRIAL row before Checkout', 'trial-before-checkout'],
    ['a running trial', 'trial-running'],
    ['a paid BASE row', 'base-paid'],
    ['a BASE row whose payment failed', 'base-payment-failed'],
    ['a row already exempt', 'livepeer-exempt'],
  ])('exempts %s', async (_name, id) => {
    const { service, find } = setup();
    const was = { ...find(id) };
    await expect(service.exemptOrganization(id)).resolves.toBe('exempt');
    expect(find(id)).toEqual({
      ...was,
      subscriptionTier: 'BASE',
      cancelAt: null,
      deletedAt: null,
    });
    expect(canUseApp({ subscription: find(id) })).toBe(true);
  });

  it.each([
    ['a forever ULTIMATE whitelist', 'livepeer-forever'],
    ['another forever ULTIMATE whitelist', 'livepeer-foundation-forever'],
    ['an ULTIMATE row with a future end', 'future-row'],
  ])('refuses %s and leaves it as it is', async (_name, id) => {
    const { service, find } = setup();
    const was = { ...find(id) };
    await expect(service.exemptOrganization(id)).resolves.toBe('activePlan');
    expect(find(id)).toEqual(was);
  });

  it('refuses an active row of any legacy tier', async () => {
    const { data, service, find } = setup();
    data.rows.push(row('standard-active', { subscriptionTier: 'STANDARD', cancelAt: future() }));
    const was = { ...find('standard-active') };
    await expect(service.exemptOrganization('standard-active')).resolves.toBe('activePlan');
    expect(find('standard-active')).toEqual(was);
  });

  it('answers noRow, and creates nothing, for a workspace without a row', async () => {
    const { data, service } = setup();
    await expect(service.exemptOrganization('catalyst-systems-no-row')).resolves.toBe('noRow');
    expect(data.rows).toHaveLength(20);
  });

  it.each([
    ['an active paid grant', 'catalyst-apex-active'],
    ['an expired paid grant', 'apex-expired'],
  ])('never changes %s', async (_name, id) => {
    const { service, find } = setup();
    const was = { ...find(id) };
    await expect(service.exemptOrganization(id)).resolves.toBe('paidGrant');
    expect(find(id)).toEqual(was);
  });

  it('is left alone by the backfill afterwards', async () => {
    const { service, find } = setup();
    await service.exemptOrganization('expired-2');
    await service.grantBaseWindow(UNTIL, true);
    expect(find('expired-2').cancelAt).toBeNull();
  });
});

describe('revokeByIdentifier (provisioning revoke)', () => {
  it.each([
    ['a base window', 'expired-1', true],
    ['a paid base plan', 'base-paid', false],
    ['a running trial', 'trial-running', false],
    ['a forever whitelist', 'beanology-forever', false],
    ['an exempt row', 'livepeer-exempt', false],
  ])('leaves %s alone', async (_name, id, windowFirst) => {
    const { service, find } = setup();
    if (windowFirst) {
      await service.grantBaseWindow(UNTIL, true);
    }
    const was = { ...find(id) };
    const { count } = await service.revokeByIdentifier(id, 'apex-stripe');
    expect(count).toBe(0);
    expect(find(id)).toEqual(was);
  });

  it('expires an apex-stripe row', async () => {
    const { service, find } = setup();
    const { count } = await service.revokeByIdentifier('catalyst-apex-active', 'apex-stripe');
    expect(count).toBe(1);
    expect(canUseApp({ subscription: find('catalyst-apex-active') })).toBe(false);
  });
});

describe('a free window with its subscription set up', () => {
  // The row a base subscription writes while it waits for the window's end.
  const windowSubscribed = () =>
    row('window-subscribed', {
      subscriptionTier: 'BASE',
      provider: 'studio-stripe-window',
      identifier: 'sub_1',
      cancelAt: dayjs(UNTIL).add(24, 'hour').toDate(),
    });

  it('is left alone by the backfill, run once or again with the same date', async () => {
    const { data, service, find } = setup();
    data.rows.push(windowSubscribed());
    const was = { ...find('window-subscribed') };
    await service.grantBaseWindow(UNTIL, true);
    await service.grantBaseWindow(UNTIL, true);
    expect(find('window-subscribed')).toEqual(was);
  });

  it('is left alone by the provisioning revoke', async () => {
    const { data, service, find } = setup();
    data.rows.push(windowSubscribed());
    const was = { ...find('window-subscribed') };
    const { count } = await service.revokeByIdentifier('window-subscribed', 'apex-stripe');
    expect(count).toBe(0);
    expect(find('window-subscribed')).toEqual(was);
  });
});

describe('SubscriptionRepository conditions', () => {
  const model = () => ({
    updateMany: jest.fn(async () => ({ count: 0 })),
    findMany: jest.fn(async () => []),
  });
  const build = () => {
    const subscription = model();
    const organization = model();
    const repository = new SubscriptionRepository(
      { model: { subscription } } as any,
      { model: { organization } } as any,
      {} as any,
      {} as any,
      {} as any
    );
    return { repository, subscription, organization };
  };

  it('setBaseWindow selects live, ended rows of a legacy tier without a kept identifier', async () => {
    const { repository, subscription } = build();
    const now = new Date();
    await repository.setBaseWindow(UNTIL, now, SCHEDULER_TIERS, PAID_IDENTIFIERS);
    expect(subscription.updateMany).toHaveBeenCalledWith({
      where: {
        deletedAt: null,
        cancelAt: { not: null, lte: now },
        subscriptionTier: { notIn: ['TRIAL', 'BASE'] },
        OR: [{ identifier: null }, { identifier: { notIn: ['apex-stripe'] } }],
      },
      data: { subscriptionTier: 'BASE', cancelAt: UNTIL },
    });
  });

  it('setExempt only updates an existing row that is not active, or is TRIAL or BASE', async () => {
    const { repository, subscription } = build();
    const now = new Date();
    await repository.setExempt('org', PAID_IDENTIFIERS, SCHEDULER_TIERS, now);
    expect(subscription.updateMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org',
        AND: [
          { OR: [{ identifier: null }, { identifier: { notIn: ['apex-stripe'] } }] },
          {
            OR: [
              { subscriptionTier: { in: ['TRIAL', 'BASE'] } },
              { deletedAt: { not: null } },
              { cancelAt: { lte: now } },
            ],
          },
        ],
      },
      data: { subscriptionTier: 'BASE', cancelAt: null, deletedAt: null },
    });
  });

  it('revokeByIdentifier only matches the named grant', async () => {
    const { repository, subscription } = build();
    await repository.revokeByIdentifier('org', 'apex-stripe');
    const args = (subscription.updateMany.mock.calls[0] as any[])[0];
    expect(args.where).toEqual({
      organizationId: 'org',
      identifier: 'apex-stripe',
      deletedAt: null,
    });
    expect(args.data.cancelAt).toBeInstanceOf(Date);
  });

  it('reads the shape of every row, soft-deleted ones included', async () => {
    const { repository, subscription } = build();
    await repository.getSubscriptionShapes();
    expect(subscription.findMany).toHaveBeenCalledWith({
      select: {
        organizationId: true,
        subscriptionTier: true,
        cancelAt: true,
        deletedAt: true,
        identifier: true,
      },
    });
  });

  it('lists workspaces without a row by id only', async () => {
    const { repository, organization } = build();
    await repository.getOrganizationIdsWithoutSubscription();
    expect(organization.findMany).toHaveBeenCalledWith({
      where: { subscription: { is: null } },
      select: { id: true },
    });
  });
});

describe('checkCredits on the scheduler-only plans', () => {
  it.each([
    ['an active BASE row', { subscriptionTier: 'BASE', cancelAt: UNTIL }],
    ['an active TRIAL row', { subscriptionTier: 'TRIAL', cancelAt: future(5) }],
    ['an expired legacy row', { subscriptionTier: 'ULTIMATE', cancelAt: past() }],
  ])('gives %s no credits, as the free plan, without reading usage', async (_name, subscription) => {
    const repository = { getCreditsFrom: jest.fn(async () => 3) };
    const service = new SubscriptionService(repository as any, {} as any, {} as any);
    await expect(
      service.checkCredits({ id: 'org', subscription: { ...subscription, createdAt: past(40) } } as any)
    ).resolves.toEqual({ credits: 0 });
    expect(repository.getCreditsFrom).not.toHaveBeenCalled();
  });
});
