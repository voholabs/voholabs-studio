// What the user hears when a post fails because its workspace has no plan.
// The refusal is a BadBody thrown by the publish activity, so every post
// workflow version, including the ones already sleeping when the plan ends,
// takes its existing bad_body branch: the post goes to ERROR and the one
// in-app notification of any refused post is raised. That notification's email
// goes only to members who switched failure emails on.
//
// Each workflow version runs here with its activities stubbed and the Temporal
// workflow API replaced by a plain one; the publish activity throws the guard's
// BadBody the way the worker hands it to a workflow (an ActivityFailure).
const acts: Record<string, jest.Mock> = {};
const activity = (name: string) => (acts[name] = acts[name] || jest.fn());
jest.mock('@temporalio/workflow', () => {
  const common = jest.requireActual('@temporalio/common');
  return {
    ActivityFailure: common.ActivityFailure,
    ApplicationFailure: common.ApplicationFailure,
    proxyActivities: () =>
      new Proxy({}, { get: (_target, name: string) => activity(name) }),
    sleep: jest.fn(async () => undefined),
    defineSignal: (name: string) => name,
    setHandler: jest.fn(),
    startChild: jest.fn(async () => undefined),
  };
});
jest.mock('@gitroom/orchestrator/activities/post.activity', () => ({
  PostActivity: class {},
}));
import { ActivityFailure, RetryState } from '@temporalio/common';
import * as workflows from '@gitroom/orchestrator/workflows';
import { BadBody } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { planEndedPostMessage } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';

const POST = {
  id: 'p1',
  group: 'g1',
  organizationId: 'org',
  state: 'QUEUE',
  publishDate: new Date(Date.now() - 1000),
  content: 'hello',
  integration: {
    id: 'i1',
    name: 'Studio',
    providerIdentifier: 'threads',
    refreshNeeded: false,
    disabled: false,
  },
};

const refused = (activityType: string) =>
  new ActivityFailure(
    'Activity task failed',
    activityType,
    '1',
    RetryState.NON_RETRYABLE_FAILURE,
    'worker',
    new BadBody('threads', '', '', planEndedPostMessage())
  );

const postWorkflows = Object.entries(workflows).filter(([name]) =>
  /^postWorkflowV1\d\d$/.test(name)
) as [string, (args: any) => Promise<unknown>][];

describe('a post refused for having no plan, in every post workflow version', () => {
  beforeEach(() => {
    // Reset, not replaced: the workflows hold the stubs they proxied at load.
    for (const stub of Object.values(acts)) {
      stub.mockReset();
    }
    activity('getPost').mockResolvedValue(POST);
    activity('getPostsList').mockResolvedValue([POST]);
    activity('getIntegrationById').mockResolvedValue(POST.integration);
    activity('postDependencies').mockResolvedValue({
      status: 'ready',
      dead: [],
      pending: [],
    });
    activity('isCommentable').mockResolvedValue(false);
    activity('internalPlugs').mockResolvedValue([]);
    activity('globalPlugs').mockResolvedValue([]);
    activity('postSocial').mockRejectedValue(refused('postSocial'));
    activity('postSocialPending').mockRejectedValue(refused('postSocialPending'));
  });

  it('covers every version on main', () => {
    expect(postWorkflows.map(([name]) => name)).toEqual(
      expect.arrayContaining(['postWorkflowV101', 'postWorkflowV113'])
    );
    expect(postWorkflows).toHaveLength(13);
  });

  it.each(postWorkflows)(
    '%s marks the post failed and raises the failure notification, nothing else',
    async (_name, run) => {
      await run({ taskQueue: 'threads', postId: 'p1', organizationId: 'org' });

      expect(acts.changeState).toHaveBeenCalledWith(
        'p1',
        'ERROR',
        expect.anything(),
        expect.anything()
      );
      expect(acts.changeState.mock.calls.some((call) => call[1] === 'PUBLISHED')).toBe(false);
      expect(acts.updatePost).not.toHaveBeenCalled();
      expect(acts.sendWebhooks).not.toHaveBeenCalled();

      expect(acts.inAppNotification).toHaveBeenCalledTimes(1);
      const [orgId, , message, sendEmail, digest, type] =
        acts.inAppNotification.mock.calls[0];
      expect(orgId).toBe('org');
      expect(message).toContain(planEndedPostMessage());
      expect(sendEmail).toBe(true);
      expect(digest).toBe(false);
      expect(type).toBe('fail');
    }
  );
});

describe('the failure notification email', () => {
  const setup = (users: { email: string; sendFailureEmails: boolean; sendSuccessEmails: boolean }[]) => {
    const emails = { sendEmail: jest.fn(async () => undefined) };
    const service = new NotificationService(
      { createNotification: jest.fn(async () => undefined) } as any,
      emails as any,
      {
        getAllUsersOrgs: jest.fn(async () => ({
          users: users.map((user) => ({ user })),
        })),
      } as any,
      {} as any
    );
    return { service, emails };
  };

  it('goes only to members with failure emails on, with the arguments every workflow passes', async () => {
    const { service, emails } = setup([
      { email: 'off@example.com', sendFailureEmails: false, sendSuccessEmails: true },
      { email: 'on@example.com', sendFailureEmails: true, sendSuccessEmails: false },
    ]);
    await service.inAppNotification(
      'org',
      'Error posting on threads for Studio',
      `An error occurred while posting on threads: ${planEndedPostMessage()}`,
      true,
      false,
      'fail'
    );
    expect(emails.sendEmail).toHaveBeenCalledTimes(1);
    expect((emails.sendEmail.mock.calls[0] as unknown[])[0]).toBe('on@example.com');
  });

  it('sends nothing when every member has failure emails off', async () => {
    const { service, emails } = setup([
      { email: 'a@example.com', sendFailureEmails: false, sendSuccessEmails: true },
    ]);
    await service.inAppNotification(
      'org',
      'Error posting on threads for Studio',
      planEndedPostMessage(),
      true,
      false,
      'fail'
    );
    expect(emails.sendEmail).not.toHaveBeenCalled();
  });
});
