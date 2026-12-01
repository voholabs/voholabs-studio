import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { SubscriptionExceptionFilter } from '@gitroom/backend/services/auth/permissions/subscription.exception';

// The 402 body the app and the public API get for a refused section, with
// the organization the auth middleware put on the request.

const day = 86400000;
const future = () => new Date(Date.now() + 5 * day);
const past = () => new Date(Date.now() - day);

const trialRow = (cancelAt = future()) => ({
  subscriptionTier: 'TRIAL',
  totalChannels: 10,
  provider: 'studio-stripe',
  identifier: 'sub_1',
  cancelAt,
  deletedAt: null as Date | null,
});

const refuse = (section: Sections, org: any) => {
  const json = jest.fn();
  const response = { status: jest.fn(() => ({ json })) };
  const host: any = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => ({ org }),
    }),
  };
  new SubscriptionExceptionFilter().catch(
    new SubscriptionException({ section, action: AuthorizationActions.Create }),
    host
  );
  expect(response.status).toHaveBeenCalledWith(402);
  return json.mock.calls[0][0];
};

describe('SubscriptionExceptionFilter', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    process.env = { ...OLD_ENV, FRONTEND_URL: 'https://studio.test' };
    delete process.env.TRIAL_MAX_CHANNELS;
    delete process.env.TRIAL_POSTS_PER_MONTH;
  });
  afterEach(() => {
    process.env = OLD_ENV;
  });

  it('words a trial channel cap as the trial limit and points at the Plan block', () => {
    expect(refuse(Sections.CHANNEL, { subscription: trialRow() })).toEqual({
      statusCode: 402,
      message:
        'The trial allows 10 channels and this workspace has reached it. The limit lifts when the trial ends and the plan starts.',
      section: 'channel',
      url: 'https://studio.test/settings?tab=plan',
    });
  });

  it('words a trial post cap the way the agent tools do', () => {
    process.env.TRIAL_POSTS_PER_MONTH = '40';
    expect(refuse(Sections.POSTS_PER_MONTH, { subscription: trialRow() })).toEqual({
      statusCode: 402,
      message:
        'The trial allows 40 posts a month and this workspace has reached it. The limit lifts when the trial ends and the plan starts.',
      section: 'posts_per_month',
      url: 'https://studio.test/settings?tab=plan',
    });
  });

  it('keeps the upgrade wording and /billing for any plan that is not a running trial', () => {
    const orgs = [
      { subscription: { ...trialRow(), subscriptionTier: 'PRO', provider: 'stripe' } },
      { subscription: { ...trialRow(), subscriptionTier: 'BASE' } },
      { subscription: trialRow(past()) },
      undefined,
    ];
    for (const org of orgs) {
      expect(refuse(Sections.CHANNEL, org)).toEqual({
        statusCode: 402,
        message:
          'You have reached the maximum number of channels for your subscription. Please upgrade your subscription to add more channels.',
        section: 'channel',
        url: 'https://studio.test/billing',
      });
      expect(refuse(Sections.POSTS_PER_MONTH, org)).toEqual({
        statusCode: 402,
        message:
          'You have reached the maximum number of posts for your subscription. Please upgrade your subscription to add more posts.',
        section: 'posts_per_month',
        url: 'https://studio.test/billing',
      });
    }
  });

  it('leaves every other section of a trial as it was', () => {
    const org = { subscription: trialRow() };
    expect(refuse(Sections.WEBHOOKS, org)).toMatchObject({
      message:
        'You have reached the maximum number of webhooks for your subscription. Please upgrade your subscription to add more webhooks.',
      url: 'https://studio.test/billing',
    });
    expect(refuse(Sections.FLOWS, org)).toEqual({
      statusCode: 402,
      message: 'Flows are included with Plus.',
      wallet: true,
      plus: true,
      url: '/plus',
    });
    expect(refuse(Sections.TRIAL, org)).toMatchObject({
      section: 'trial',
      url: 'https://studio.test/trial-ended',
      redirect: true,
    });
  });

  it('tells a workspace without a plan to choose one', () => {
    process.env.PAYWALL_ENFORCED = 'true';
    expect(refuse(Sections.TRIAL, { subscription: trialRow(past()) })).toEqual({
      statusCode: 402,
      message: 'Your workspace has no active plan. Choose a plan to carry on.',
      section: 'trial',
      url: 'https://studio.test/trial-ended',
      redirect: true,
    });
  });

  it('tells a free window without a card that it needs one, and until when nothing is charged', () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const window = {
      subscriptionTier: 'BASE',
      provider: 'stripe',
      cancelAt: new Date('2027-01-01T00:00:00.000Z'),
      deletedAt: null as Date | null,
    };
    expect(refuse(Sections.TRIAL, { subscription: window })).toEqual({
      statusCode: 402,
      message:
        'This workspace needs a card on file to keep working. Add one to carry on: nothing is charged before 1 January 2027.',
      section: 'trial',
      url: 'https://studio.test/trial-ended',
      redirect: true,
    });
    // A card added in the window's last two days is charged at once.
    const soon = { ...window, cancelAt: new Date(Date.now() + day) };
    expect(refuse(Sections.TRIAL, { subscription: soon }).message).toBe(
      'This workspace needs a card on file to keep working. Add one to carry on.'
    );
  });
});
