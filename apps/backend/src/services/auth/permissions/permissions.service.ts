import { Ability, AbilityBuilder, AbilityClass } from '@casl/ability';
import { Injectable } from '@nestjs/common';
import { pricing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import dayjs from 'dayjs';
import { WebhooksService } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { WalletService } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.service';
import { AuthorizationActions, Sections } from './permission.exception.class';
import {
  hasAccess,
  isActiveSubscription,
  isTrialSubscription,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';

export type AppAbility = Ability<[AuthorizationActions, Sections]>;

const isAdminRole = (role: string) => ['ADMIN', 'SUPERADMIN'].includes(role);

@Injectable()
export class PermissionsService {
  constructor(
    private _subscriptionService: SubscriptionService,
    private _postsService: PostsService,
    private _integrationService: IntegrationService,
    private _webhooksService: WebhooksService,
    private _walletService: WalletService
  ) {}
  async getPackageOptions(orgId: string) {
    const loadSubscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(orgId);

    // An expired subscription (the free trial ran out) grants nothing: the tier
    // falls back to FREE and every quota below clamps to zero.
    const access = hasAccess({ subscription: loadSubscription });
    const active = isActiveSubscription(loadSubscription)
      ? loadSubscription
      : null;

    // A trial with Plus active is held to the base plan's limits, not the
    // trial's caps: the base plan's quotas, and no cap on the row's channels.
    const subscription =
      isTrialSubscription(active) &&
      (await this._walletService.hasPlus(orgId))
        ? {
            ...active,
            subscriptionTier: 'BASE' as const,
            totalChannels: pricing.BASE.channel,
          }
        : active;

    const tier =
      subscription?.subscriptionTier ||
      (access && !process.env.STRIPE_PUBLISHABLE_KEY ? 'PRO' : 'FREE');

    const { channel, ...all } = pricing[tier];
    return {
      access,
      subscription,
      options: {
        ...all,
        ...{ channel: tier === 'FREE' ? channel : -10 },
      },
    };
  }

  async check(
    orgId: string,
    created_at: Date,
    permission: 'USER' | 'ADMIN' | 'SUPERADMIN',
    requestedPermission: Array<[AuthorizationActions, Sections]>,
    refreshChannelId?: string
  ) {
    const { can, build } = new AbilityBuilder<
      Ability<[AuthorizationActions, Sections]>
    >(Ability as AbilityClass<AppAbility>);

    const { access, subscription, options } = await this.getPackageOptions(
      orgId
    );

    // Without Stripe there is nothing to bill, so every plan limit is lifted -
    // but only while the organization still has access (whitelisted, or inside
    // its free trial). Expired ones fall through to the FREE quotas below.
    // ADMIN is a role, not a plan feature, so it is never lifted here.
    if (
      requestedPermission.length === 0 ||
      (!process.env.STRIPE_PUBLISHABLE_KEY && access)
    ) {
      for (const [action, section] of requestedPermission) {
        if (section === Sections.ADMIN && !isAdminRole(permission)) {
          continue;
        }
        can(action, section);
      }
      return build({
        detectSubjectType: (item) =>
          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-ignore
          item.constructor,
      });
    }

    for (const [action, section] of requestedPermission) {
      // check for the amount of channels
      if (section === Sections.CHANNEL) {
        // Refreshing an existing channel doesn't add a new one, so skip the limit check
        // but only if the channel actually belongs to this org
        if (refreshChannelId) {
          const existingIntegration =
            await this._integrationService.getIntegrationByInternalId(
              orgId,
              refreshChannelId
            );
          if (existingIntegration) {
            can(action, section);
            continue;
          }
        }

        const totalChannels = (
          await this._integrationService.getIntegrationsList(orgId)
        ).filter((f) => !f.refreshNeeded).length;

        if (
          (options.channel && options.channel > totalChannels) ||
          (subscription?.totalChannels || 0) > totalChannels
        ) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.WEBHOOKS) {
        const totalWebhooks = await this._webhooksService.getTotal(orgId);
        if (totalWebhooks < options.webhooks) {
          can(AuthorizationActions.Create, section);
          continue;
        }
      }

      // check for posts per month
      if (section === Sections.POSTS_PER_MONTH) {
        const createdAt =
          (await this._subscriptionService.getSubscription(orgId))?.createdAt ||
          created_at;
        const totalMonthPast = Math.abs(
          dayjs(createdAt).diff(dayjs(), 'month')
        );
        const checkFrom = dayjs(createdAt).add(totalMonthPast, 'month');
        const count = await this._postsService.countPostsFromDay(
          orgId,
          checkFrom.toDate()
        );

        if (count < options.posts_per_month) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.TEAM_MEMBERS && options.team_members) {
        can(action, section);
        continue;
      }

      if (section === Sections.ADMIN && isAdminRole(permission)) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.COMMUNITY_FEATURES &&
        options.community_features
      ) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.FEATURED_BY_GITROOM &&
        options.featured_by_gitroom
      ) {
        can(action, section);
        continue;
      }

      if (section === Sections.AI && options.ai) {
        can(action, section);
        continue;
      }

      // Free on every plan: onboarding has every new workspace's agent fill it.
      if (section === Sections.BRIEF) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.SKILLS &&
        (options.ai || (await this._walletService.unlocks(orgId, 'skills')))
      ) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.FLOWS &&
        (options.ai || (await this._walletService.unlocks(orgId, 'flows')))
      ) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.IMPORT_FROM_CHANNELS &&
        options.import_from_channels
      ) {
        can(action, section);
      }
    }

    return build({
      detectSubjectType: (item) =>
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        item.constructor,
    });
  }
}
