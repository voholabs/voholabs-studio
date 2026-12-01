import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
} from '@nestjs/common';
import { AuthorizationActions, Sections, SubscriptionException } from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import {
  AccessOrganization,
  paidFeatureMessage,
  planSettingsPath,
  planStateOf,
  trialCapMessage,
  trialExpiredMessage,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';

@Catch(SubscriptionException)
export class SubscriptionExceptionFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse();
    const status = exception.getStatus();
    const error: { section: Sections; action: AuthorizationActions } =
      exception.getResponse() as any;

    // A trial's own caps (channels, posts a month) are not lifted by an
    // upgrade inside the app: the message says what the limit is and the url
    // is the Plan block. The organization is the one the auth middleware (or
    // the public API's) put on the request.
    const org = ctx.getRequest()?.org as AccessOrganization | undefined;
    const trialCap =
      (error.section === Sections.CHANNEL ||
        error.section === Sections.POSTS_PER_MONTH) &&
      planStateOf(org) === 'trial';
    const role = (org as any)?.users?.[0]?.role;

    const message = trialCap
      ? trialCapMessage(error.section as 'channel' | 'posts_per_month')
      : getErrorMessage(error, org);

    // The trial is over: there is nothing to upgrade inside the app, so the
    // frontend moves the browser to the "trial ended" page instead of showing
    // the regular "move to billing" dialog.
    const isTrial = error.section === Sections.TRIAL;

    // Onboarding was never finished. The app root is where the form shows, so
    // that is where the browser goes.
    // Same for the Terms: the agreement screen shows at the app root too.
    const isOnboarding =
      error.section === Sections.ONBOARDING ||
      error.section === Sections.TERMS;

    // Opens with Plus, so the app offers Plus instead of Postiz billing.
    const isWallet =
      error.section === Sections.BRIEF ||
      error.section === Sections.SKILLS ||
      error.section === Sections.FLOWS;

    // The same body as every other Plus refusal in the app (plusRequired):
    // { message, wallet: true, plus: true, url: '/plus' }.
    if (isWallet) {
      response.status(status).json({
        statusCode: status,
        message,
        wallet: true,
        plus: true,
        url: '/plus',
      });
      return;
    }

    // `section` names the refusal (a plan cap is `channel` or
    // `posts_per_month`), so the app can word its dialog for it.
    response.status(status).json({
      statusCode: status,
      message,
      section: error.section,
      url:
        process.env.FRONTEND_URL +
        (isOnboarding
          ? '/launches'
          : isTrial
          ? '/trial-ended'
          : trialCap
          ? planSettingsPath
          : '/billing'),
      ...(isTrial || isOnboarding ? { redirect: true } : {}),
      ...(role
        ? { canManageBillingUi: role === 'SUPERADMIN' || role === 'ADMIN' }
        : {}),
    });
  }
}

const getErrorMessage = (
  error: {
    section: Sections;
    action: AuthorizationActions;
  },
  org?: AccessOrganization
) => {
  switch (error.section) {
    case Sections.TRIAL:
      return trialExpiredMessage(org);
    case Sections.ONBOARDING:
      return 'Please finish setting up your account first.';
    case Sections.TERMS:
      return 'Please agree to the current Terms of Service to carry on.';
    case Sections.AI:
      return paidFeatureMessage('AI');
    case Sections.BRIEF:
      return 'The agent brief is included with Plus.';
    case Sections.SKILLS:
      return 'The skills library is included with Plus.';
    case Sections.FLOWS:
      return 'Flows are included with Plus.';
    case Sections.POSTS_PER_MONTH:
      switch (error.action) {
        default:
          return 'You have reached the maximum number of posts for your subscription. Please upgrade your subscription to add more posts.';
      }
    case Sections.CHANNEL:
      switch (error.action) {
        default:
          return 'You have reached the maximum number of channels for your subscription. Please upgrade your subscription to add more channels.';
      }
    case Sections.WEBHOOKS:
      switch (error.action) {
        default:
          return 'You have reached the maximum number of webhooks for your subscription. Please upgrade your subscription to add more webhooks.';
      }
    case Sections.VIDEOS_PER_MONTH:
      switch (error.action) {
        default:
          return 'You have reached the maximum number of generated videos for your subscription. Please upgrade your subscription to generate more videos.';
      }
    case Sections.ADMIN:
      switch (error.action) {
        default:
          return 'Only an admin of this organization can do this.';
      }
    case Sections.CLIPPING_MINUTES:
      switch (error.action) {
        default:
          return 'You have used all the clipping minutes of your subscription for this month. Please upgrade your subscription to clip more videos.';
      }
    case Sections.AUTOMATIONS:
      switch (error.action) {
        default:
          return 'Automations are not included in your subscription. Please upgrade your subscription to use automations.';
      }
  }
};
