// A post that comes due while its workspace has no plan is refused inside the
// publish activities (postSocial, postSocialPending, postComment) with a
// BadBody carrying planEndedPostMessage(), before anything is charged or sent.
// With the paywall off, or a workspace that can use the app, publishing runs
// as before. Plain stubs only.
jest.mock('@gitroom/nestjs-libraries/database/prisma/wallet/wallet.alert', () => ({
  walletAlert: jest.fn(async () => undefined),
}));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/database/prisma/posts/posts.service', () => ({
  PostsService: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service',
  () => ({ NotificationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service', () => ({
  WebhooksService: class {},
}));
import { PostActivity } from '@gitroom/orchestrator/activities/post.activity';
import { BadBody } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { planEndedPostMessage } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';

const integration = (providerIdentifier: string) =>
  ({
    id: 'i1',
    internalId: 'internal',
    organizationId: 'org',
    providerIdentifier,
    token: 'token',
  } as any);

const posts = [
  { id: 'p1', content: 'hello', settings: '{}', image: '[]' },
] as any;

const setup = (canPublish: boolean, refusal = planEndedPostMessage()) => {
  const order: string[] = [];
  const provider = {
    editor: 'normal',
    post: jest.fn(async () => {
      order.push('post');
      return [{ id: 'p1', postId: 'remote', releaseURL: 'url', status: 'success' }];
    }),
    comment: jest.fn(async () => {
      order.push('comment');
      return [{ id: 'p1', postId: 'remote', releaseURL: 'url', status: 'success' }];
    }),
  };
  const postsService = {
    organizationPublishRefusal: jest.fn(async () => {
      order.push('plan');
      return canPublish ? null : refusal;
    }),
    organizationHasPaidPlan: jest.fn(async () => false),
    updateTags: jest.fn(async (_org: string, p: any) => p),
    updateMedia: jest.fn(async () => []),
  };
  const walletService = {
    unlocksProvider: jest.fn(async () => true),
    postActionKey: jest.fn(async () => 'x_post'),
    lockedProviderMessageFor: jest.fn(async () => 'locked'),
    refund: jest.fn(),
  };
  const walletBilling = {
    charge: jest.fn(async () => {
      order.push('charge');
      return { idempotencyKey: 'charge-1' };
    }),
  };
  const temporal = {
    client: {
      getRawClient: () => ({ workflow: { start: jest.fn(async () => undefined) } }),
    },
  };
  const activity = new PostActivity(
    postsService as any,
    {} as any,
    { getSocialIntegration: () => provider } as any,
    {} as any,
    {} as any,
    {} as any,
    temporal as any,
    walletService as any,
    walletBilling as any,
    { refundPosts: jest.fn(async () => undefined) } as any
  );
  return { activity, provider, postsService, walletBilling, order };
};

describe('the publish guard in PostActivity', () => {
  it.each(['postSocial', 'postSocialPending'] as const)(
    '%s refuses a workspace without a plan with planEndedPostMessage, before any charge',
    async (method) => {
      const { activity, provider, walletBilling, postsService } = setup(false);
      const err = await activity[method](integration('x'), posts).catch((e) => e);
      expect(err).toBeInstanceOf(BadBody);
      expect(err.type).toBe('bad_body');
      expect(err.nonRetryable).toBe(true);
      expect(err.message).toBe(planEndedPostMessage());
      expect(err.message).toBe('Failed to post: this workspace has no active plan.');
      expect(postsService.organizationPublishRefusal).toHaveBeenCalledWith('org');
      expect(walletBilling.charge).not.toHaveBeenCalled();
      expect(provider.post).not.toHaveBeenCalled();
      expect(postsService.updateTags).not.toHaveBeenCalled();
    }
  );

  it('postComment refuses the same way', async () => {
    const { activity, provider, walletBilling } = setup(false);
    const err = await activity
      .postComment('remote', undefined, integration('x'), posts)
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadBody);
    expect(err.message).toBe(planEndedPostMessage());
    expect(walletBilling.charge).not.toHaveBeenCalled();
    expect(provider.comment).not.toHaveBeenCalled();
  });

  it('fails with the refusal worded for the workspace (a card needed)', async () => {
    const card = 'Failed to post: this workspace needs a card on file.';
    const { activity, provider } = setup(false, card);
    const err = await activity
      .postSocial(integration('threads'), posts)
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadBody);
    expect(err.message).toBe(card);
    expect(provider.post).not.toHaveBeenCalled();
  });

  it('publishes when the workspace can (paywall off, a plan, Plus, a whitelist or no row)', async () => {
    const { activity, provider, order } = setup(true);
    await expect(activity.postSocial(integration('threads'), posts)).resolves.toEqual([
      { id: 'p1', postId: 'remote', releaseURL: 'url', status: 'success' },
    ]);
    expect(provider.post).toHaveBeenCalled();
    expect(order).toEqual(['plan', 'post']);
  });

  it('checks the plan before a wallet-paid post is charged', async () => {
    const { activity, order } = setup(true);
    await activity.postSocial(integration('x'), posts);
    expect(order).toEqual(['plan', 'charge', 'post']);
  });
});
