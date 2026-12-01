// The plan side of PostsService: the trial's monthly post cap, checked in
// createPost so the app, the public API and an agent all meet it, and whether
// a workspace's posts may go out when they come due. Plain stubs only.
jest.mock('@gitroom/nestjs-libraries/dtos/posts/create.post.dto', () => ({}));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/database/prisma/media/media.service', () => ({
  MediaService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/short-linking/short.link.service', () => ({
  ShortLinkService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/openai/openai.service', () => ({
  OpenaiService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}) },
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));
jest.mock('@gitroom/nestjs-libraries/track/product.analytics', () => ({
  captureOrgEvent: jest.fn(),
}));
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/post-revisions/post-revision.service',
  () => ({ PostRevisionService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/database/prisma/wallet/wallet.alert', () => ({
  walletAlert: jest.fn(async () => undefined),
}));
jest.mock('@sentry/nestjs', () => ({ metrics: { count: jest.fn() } }));
import dayjs from 'dayjs';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { pricing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import {
  Sections,
  SubscriptionException,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';

const future = () => dayjs().add(5, 'day').toDate();
const past = () => dayjs().subtract(5, 'day').toDate();

const row = (fields: Record<string, unknown> = {}) => ({
  subscriptionTier: 'TRIAL',
  cancelAt: future(),
  deletedAt: null,
  identifier: 'sub_1',
  provider: 'studio-stripe',
  createdAt: dayjs().subtract(40, 'day').toDate(),
  ...fields,
});

const plus = () => ({
  plusSubscriptionId: 'sub_plus',
  plusStatus: 'active',
  plusPeriodEnd: future(),
  frozenAt: null,
});

const PAID = {
  subscription: { subscriptionTier: 'ULTIMATE', cancelAt: null, deletedAt: null },
  wallet: null,
};

const setup = (planState: any, monthCount = 0) => {
  const repository: any = {
    organizationSubscription: jest.fn(async () => PAID),
    organizationBillingState: jest.fn(async () => PAID),
    organizationPlanState: jest.fn(async () => planState),
    countPostsFromDay: jest.fn(async () => monthCount),
    countPostsForChannelOnDay: jest.fn(async () => 0),
    createOrUpdatePost: jest.fn(async () => ({
      posts: [{ id: 'p1', group: 'g1', state: 'QUEUE' }],
    })),
  };
  const service = new PostsService(
    repository,
    { getSocialIntegration: jest.fn(() => ({ stripLinks: () => false })) } as any,
    { canUseProvider: jest.fn(async () => true) } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    { captureSnapshot: jest.fn(async () => undefined) } as any,
    { providerLocked: jest.fn() } as any,
    {} as any
  );
  (service as any).startWorkflow = jest.fn(async () => undefined);
  return { service, repository };
};

const body = (type = 'schedule'): any => ({
  type,
  date: '2026-12-10T10:00:00',
  shortLink: false,
  tags: [],
  posts: [
    {
      group: 'g1',
      integration: { id: 'i1' },
      settings: { __type: 'threads' },
      value: [{ content: 'hello', image: [] }],
    },
  ],
});

const LIMIT = pricing.TRIAL.posts_per_month;

describe('the trial post cap in createPost', () => {
  it('is 100 a month by default', () => {
    expect(LIMIT).toBe(100);
  });

  it('lets the 100th post of the month through', async () => {
    const { service, repository } = setup({ subscription: row() }, LIMIT - 1);
    await expect(service.createPost('org', body(), 'MCP')).resolves.toEqual([
      { postId: 'p1', integration: 'i1' },
    ]);
    expect(repository.createOrUpdatePost).toHaveBeenCalled();
  });

  it('refuses the 101st with the posts_per_month plan refusal, before anything is saved', async () => {
    const { service, repository } = setup({ subscription: row() }, LIMIT);
    const err = await service.createPost('org', body(), 'MCP').catch((e) => e);
    expect(err).toBeInstanceOf(SubscriptionException);
    expect(err.getStatus()).toBe(402);
    expect(err.getResponse()).toEqual({
      section: Sections.POSTS_PER_MONTH,
      action: 'create',
    });
    expect(repository.createOrUpdatePost).not.toHaveBeenCalled();
  });

  it('counts from the last monthly anniversary of the row, leaving out the groups saved again', async () => {
    const createdAt = dayjs().subtract(40, 'day').toDate();
    const { service, repository } = setup({ subscription: row({ createdAt }) }, 0);
    await service.createPost('org', body(), 'API');
    const [orgId, from, groups] = repository.countPostsFromDay.mock.calls[0];
    expect(orgId).toBe('org');
    const months = Math.abs(dayjs(createdAt).diff(dayjs(), 'month'));
    expect(from).toEqual(dayjs(createdAt).add(months, 'month').toDate());
    expect(dayjs(from).isAfter(dayjs())).toBe(false);
    expect(groups).toEqual(['g1']);
  });

  it('applies to the app the same way', async () => {
    const { service } = setup({ subscription: row() }, LIMIT);
    await expect(service.createPost('org', body(), 'WEB')).rejects.toBeInstanceOf(
      SubscriptionException
    );
  });

  it.each([
    ['a BASE window', { subscription: row({ subscriptionTier: 'BASE', provider: 'stripe' }) }],
    ['a paid BASE plan', { subscription: row({ subscriptionTier: 'BASE' }) }],
    ['a TRIAL row with Plus active', { subscription: row(), wallet: plus() }],
    ['the legacy plan', PAID],
    ['no row', { subscription: null }],
    ['a TRIAL row that is not active', { subscription: row({ cancelAt: past() }) }],
  ])('does not apply to %s', async (_name, planState) => {
    const { service, repository } = setup(planState, LIMIT * 5);
    await expect(service.createPost('org', body(), 'MCP')).resolves.toHaveLength(1);
    expect(repository.countPostsFromDay).not.toHaveBeenCalled();
  });

  it.each(['draft', 'update'])('never refuses a %s save', async (type) => {
    const { service, repository } = setup({ subscription: row() }, LIMIT * 5);
    await service.createPost('org', body(type), 'MCP');
    expect(repository.countPostsFromDay).not.toHaveBeenCalled();
    expect(repository.createOrUpdatePost).toHaveBeenCalled();
  });

  it('leaves the post to the other checks when the plan cannot be read', async () => {
    const { service, repository } = setup(null, LIMIT * 5);
    repository.organizationPlanState.mockRejectedValueOnce(new Error('db down'));
    await expect(service.createPost('org', body(), 'MCP')).resolves.toHaveLength(1);
  });
});

describe('organizationCanPublish', () => {
  const original = process.env.PAYWALL_ENFORCED;
  beforeEach(() => {
    delete process.env.WINDOW_CARD_REQUIRED_FROM;
  });
  afterEach(() => {
    if (original === undefined) {
      delete process.env.PAYWALL_ENFORCED;
    } else {
      process.env.PAYWALL_ENFORCED = original;
    }
  });

  it('is always true while the paywall is off, without reading the workspace', async () => {
    delete process.env.PAYWALL_ENFORCED;
    const { service, repository } = setup({ subscription: row({ cancelAt: past() }) });
    await expect(service.organizationCanPublish('org')).resolves.toBe(true);
    expect(repository.organizationPlanState).not.toHaveBeenCalled();
  });

  it.each([
    ['an expired row', { subscription: row({ cancelAt: past() }) }, false],
    ['an expired row with Plus active', { subscription: row({ cancelAt: past() }), wallet: plus() }, true],
    ['a forever whitelist', PAID, true],
    ['an exempt BASE row', { subscription: row({ subscriptionTier: 'BASE', cancelAt: null }) }, true],
    ['a BASE window with its card', { subscription: row({ subscriptionTier: 'BASE', provider: 'studio-stripe-window' }) }, true],
    ['a BASE window without a card', { subscription: row({ subscriptionTier: 'BASE', provider: 'stripe' }) }, false],
    ['a BASE window without a card, with Plus', { subscription: row({ subscriptionTier: 'BASE', provider: 'stripe' }), wallet: plus() }, true],
    ['an active apex-stripe row', { subscription: row({ subscriptionTier: 'ULTIMATE', identifier: 'apex-stripe' }) }, true],
    ['a running trial', { subscription: row() }, true],
  ])('with the paywall on, %s -> %s', async (_name, planState, expected) => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service } = setup(planState);
    await expect(service.organizationCanPublish('org')).resolves.toBe(expected);
  });

  it('with the paywall off, a BASE window without a card publishes as today', async () => {
    delete process.env.PAYWALL_ENFORCED;
    const { service } = setup({ subscription: row({ subscriptionTier: 'BASE', provider: 'stripe' }) });
    await expect(service.organizationCanPublish('org')).resolves.toBe(true);
  });

  it('names the refusal for the state: a card needed, or no plan', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const refusal = (planState: any) =>
      setup(planState).service.organizationPublishRefusal('org');
    await expect(
      refusal({ subscription: row({ subscriptionTier: 'BASE', provider: 'stripe' }) })
    ).resolves.toBe('Failed to post: this workspace needs a card on file.');
    await expect(
      refusal({ subscription: row({ cancelAt: past() }) })
    ).resolves.toBe('Failed to post: this workspace has no active plan.');
    await expect(
      refusal({
        subscription: row({ subscriptionTier: 'BASE', provider: 'studio-stripe-window' }),
      })
    ).resolves.toBeNull();
  });

  it('with the paywall on, a workspace without a row publishes as today', async () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { service } = setup({ subscription: null, wallet: null });
    await expect(service.organizationCanPublish('org')).resolves.toBe(true);
  });
});
