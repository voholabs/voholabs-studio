process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { OrganizationRepository } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.repository';
import { OAuthRepository } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.repository';

const repository = () => {
  const organization = {
    create: jest.fn(async () => ({ id: 'o' })),
    findFirst: jest.fn(async () => null),
    findMany: jest.fn(async () => []),
    findUnique: jest.fn(async () => null),
  };
  const userOrganization = {
    findFirst: jest.fn(async () => null),
    findMany: jest.fn(async () => [] as any[]),
  };
  const repo = new OrganizationRepository(
    { model: { organization } } as any,
    { model: { userOrganization } } as any,
    { model: { user: {} } } as any
  );
  return { repo, organization, userOrganization };
};

const signup = (repo: OrganizationRepository) =>
  repo.createOrgAndUser(
    {
      company: 'Acme',
      email: 'a@b.co',
      password: 'secret',
      provider: 'LOCAL',
    } as any,
    true,
    '127.0.0.1',
    'jest'
  );

const plusWallet = {
  select: {
    plusSubscriptionId: true,
    plusStatus: true,
    plusPeriodEnd: true,
    frozenAt: true,
  },
};

describe('OrganizationRepository workspace rows', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    process.env = { ...OLD_ENV };
    delete process.env.PAYWALL_ENFORCED;
    delete process.env.TRIAL_PERIOD_DAYS;
    delete process.env.TRIAL_MAX_CHANNELS;
  });
  afterEach(() => {
    process.env = OLD_ENV;
  });

  it('writes the same signup row as before with the paywall off', async () => {
    const { repo, organization } = repository();
    const before = Date.now();
    await signup(repo);
    const row = (organization.create.mock.calls[0] as any)[0].data.subscription
      .create;
    expect(row).toMatchObject({
      subscriptionTier: 'ULTIMATE',
      totalChannels: 1000000,
      period: 'MONTHLY',
    });
    expect(row.identifier).toHaveLength(5);
    // TRIAL_PERIOD_DAYS unset: born expired, as on prod today.
    expect(row.cancelAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(row.cancelAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('writes a TRIAL row that has not started with the paywall on', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { repo, organization } = repository();
    await signup(repo);
    const row = (organization.create.mock.calls[0] as any)[0].data.subscription
      .create;
    expect(row).toMatchObject({
      subscriptionTier: 'TRIAL',
      totalChannels: 10,
      period: 'MONTHLY',
    });
    expect(row.identifier).toHaveLength(5);
    expect(row.cancelAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('writes a lifetime row for a max user', async () => {
    const { repo, organization } = repository();
    await repo.createMaxUser('id', 'Name', 'saas', 'a@b.co');
    expect(
      (organization.create.mock.calls[0] as any)[0].data.subscription.create
    ).toMatchObject({ subscriptionTier: 'ULTIMATE', isLifetime: true });
  });

  // No workspace may be created without a row: a missing row reads as full
  // access while billing is off. These two methods are the only places that
  // create one.
  it('has no other place that creates a workspace', () => {
    const root = join(__dirname, '..', '..', '..', '..', '..', '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (name === 'node_modules' || name === 'dist') continue;
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts') && !path.endsWith('.spec.ts'))
          files.push(path);
      }
    };
    walk(join(root, 'libraries', 'nestjs-libraries', 'src'));
    walk(join(root, 'apps', 'backend', 'src'));
    walk(join(root, 'apps', 'orchestrator', 'src'));
    const creates = files.flatMap((file) =>
      (readFileSync(file, 'utf8').match(/\.organization\.create(Many)?\(/g) || []).map(
        () => file.slice(root.length + 1)
      )
    );
    expect(creates).toEqual([
      'libraries/nestjs-libraries/src/database/prisma/organizations/organization.repository.ts',
      'libraries/nestjs-libraries/src/database/prisma/organizations/organization.repository.ts',
    ]);
  });
});

describe('OrganizationRepository gate loaders', () => {
  it('load the row (also for an OAuth token) with its provider and only the Plus fields of the wallet', async () => {
    const { repo, organization, userOrganization } = repository();
    await repo.getOrgByApiKey('key');
    await repo.getOrgsByUserId('user');
    await repo.getOrgByIdWithSubscription('org');
    await repo.getUserOrg('user-org');

    const oAuthAuthorization = { findFirst: jest.fn(async () => null) };
    await new OAuthRepository(
      {} as any,
      { model: { oAuthAuthorization } } as any,
      {} as any
    ).findByAccessToken(['token']);

    const includes = [
      (oAuthAuthorization.findFirst.mock.calls[0] as any)[0].include
        .organization.include,
      (organization.findFirst.mock.calls[0] as any)[0].include,
      (organization.findUnique.mock.calls[0] as any)[0].include,
      (userOrganization.findFirst.mock.calls[0] as any)[0].select.organization
        .include,
      (userOrganization.findMany.mock.calls[0] as any)[0].select.organization
        .include,
    ];
    for (const include of includes) {
      expect(include.wallet).toEqual(plusWallet);
      expect(include.subscription.select).toMatchObject({
        subscriptionTier: true,
        cancelAt: true,
        deletedAt: true,
        identifier: true,
        provider: true,
      });
    }
  });
});

describe('OrganizationRepository.getOrgsByUserId', () => {
  it('lists the workspaces oldest membership first, the id breaking a tie', async () => {
    const { repo, userOrganization } = repository();
    await repo.getOrgsByUserId('user');
    const args = (userOrganization.findMany.mock.calls[0] as any)[0];
    expect(args.where).toEqual({ userId: 'user', organization: { deletedAt: null } });
    expect(args.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
  });

  it('keeps the shape callers read: the workspace with the user\'s own membership as users[0]', async () => {
    const { repo, userOrganization } = repository();
    userOrganization.findMany.mockResolvedValueOnce([
      {
        disabled: false,
        role: 'SUPERADMIN',
        organization: { id: 'org-a', name: 'A', subscription: null, wallet: null },
      },
      {
        disabled: true,
        role: 'USER',
        organization: { id: 'org-b', name: 'B', subscription: { subscriptionTier: 'BASE' }, wallet: null },
      },
    ]);
    expect(await repo.getOrgsByUserId('user')).toEqual([
      { id: 'org-a', name: 'A', subscription: null, wallet: null, users: [{ disabled: false, role: 'SUPERADMIN' }] },
      {
        id: 'org-b',
        name: 'B',
        subscription: { subscriptionTier: 'BASE' },
        wallet: null,
        users: [{ disabled: true, role: 'USER' }],
      },
    ]);
  });
});
