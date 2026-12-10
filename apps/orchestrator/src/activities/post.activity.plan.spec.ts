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
import { PlanAllowanceUsedError } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.repository';
import { includedPostsUsedMessage } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.service';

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

const setup = (
  canPublish: boolean,
  refusal = planEndedPostMessage(),
  wallet: Record<string, any> = {},
  allowanceUsed = false
) => {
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
    includesPosts: jest.fn(async () => false),
    refund: jest.fn(),
    ...wallet,
  };
  const walletBilling = {
    charge: jest.fn(async () => {
      order.push('charge');
      if (allowanceUsed) {
        throw new PlanAllowanceUsedError('x.post');
      }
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

// The paid plan's included posts (WalletService.postAllowance): a workspace
// without Plus publishes to X through the charge, which includes the post at
// 0 or, once the month's posts are used up, refuses it like a locked channel.
describe('posts the plan includes in PostActivity', () => {
  const unlockedNo = { unlocksProvider: jest.fn(async () => false) };

  it('publishes through the charge when the plan includes posts to X', async () => {
    const { activity, provider, order, walletBilling } = setup(true, undefined, {
      ...unlockedNo,
      includesPosts: jest.fn(async () => true),
    });
    await activity.postSocial(integration('x'), posts);
    expect(order).toEqual(['plan', 'charge', 'post']);
    expect(walletBilling.charge).toHaveBeenCalledWith(
      expect.objectContaining({ chargeKey: 'post:p1', organizationId: 'org' })
    );
    expect(provider.post).toHaveBeenCalled();
  });

  it('refuses with the lock once the included posts are used up, without posting', async () => {
    const { activity, provider } = setup(
      true,
      undefined,
      { ...unlockedNo, includesPosts: jest.fn(async () => true) },
      true
    );
    const err = await activity.postSocial(integration('x'), posts).catch((e) => e);
    expect(err).toBeInstanceOf(BadBody);
    expect(err.nonRetryable).toBe(true);
    expect(err.message).toBe(includedPostsUsedMessage('x'));
    expect(err.message).toContain('X posts included in your plan this month are used up');
    expect(provider.post).not.toHaveBeenCalled();
  });

  it('stays locked for a workspace whose plan includes no posts', async () => {
    const { activity, provider, walletBilling } = setup(true, undefined, unlockedNo);
    const err = await activity.postSocial(integration('x'), posts).catch((e) => e);
    expect(err).toBeInstanceOf(BadBody);
    expect(err.message).toBe('locked');
    expect(walletBilling.charge).not.toHaveBeenCalled();
    expect(provider.post).not.toHaveBeenCalled();
  });
});
