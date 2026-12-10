import {
  forwardRef,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { IntegrationRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import {
  AnalyticsData,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { Integration, Organization } from '@prisma/client';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import dayjs from 'dayjs';
import { timer } from '@gitroom/helpers/utils/timer';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import {
  CONNECT_STATE_TTL_SECONDS,
  connectStateKey,
  serializeConnectState,
} from '@gitroom/nestjs-libraries/integrations/connect.state';
import { automationsEnabled } from '@gitroom/helpers/utils/automations.enabled';
import {
  NotEnoughScopes,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { IntegrationTimeDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.time.dto';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { PlugDto } from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';
import { difference, uniq } from 'lodash';
import utc from 'dayjs/plugin/utc';
import { AutopostRepository } from '@gitroom/nestjs-libraries/database/prisma/autopost/autopost.repository';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { IntegrationPictureService } from '@gitroom/nestjs-libraries/integrations/integration.picture.service';
import { TemporalService } from 'nestjs-temporal-core';
import { randomBytes } from 'crypto';

dayjs.extend(utc);

import {
  hasAccess,
  paidOnlyChannelMessage,
  providerNeedsPaidPlan,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';
import {
  InsufficientCreditsError,
  WalletService,
  walletPaymentRequired,
  walletRequiredMessage,
} from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.service';
import { WalletBillingService } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.billing.service';
import { walletAlert } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.alert';
import {
  PlugMeter,
  PlugNotRunError,
  plugActionKeys,
  plugChargeKey,
  plugNoticeKey,
  plugNotRunMessage,
  plugNotRunSubject,
  plugReadChargeKey,
  plugUnavailableMessage,
  postExcerpt,
} from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.plugs';

// Paid reads and lookups on a provider's API, priced by the `<provider>.<action>`
// wallet rows.
export type PaidApiAction = 'post_read' | 'user_lookup';

// Channel analytics reads each post once: the timeline returns it with its
// stats. X bills that read.
export const READS_PER_ANALYTICS_POST = 1;

// A post's channel-analytics reads are charged at most once per UTC day per
// workspace, whichever window (7, 30, 90 days) or refresh reads it first.
export const analyticsReadPrefix = (
  identifier: string,
  orgId: string,
  day = dayjs.utc().format('YYYY-MM-DD')
) => `${providerKey(identifier)}read:${orgId}:${day}:`;

// Upstream's one-hour cache of a channel's analytics for one window.
const analyticsCacheKey = (orgId: string, integration: string, date: string) =>
  `integration:${orgId}:${integration}:${date}`;

const providerKey = (identifier: string) =>
  (identifier || '').toLowerCase().split('-')[0];

// Shown (and logged) when a wallet workspace has too few credits for a paid
// read or lookup, which is then not made.
export const apiNeedsCreditsMessage = (identifier: string) => {
  const p = providerKey(identifier);
  const label =
    p.length <= 2 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1);
  return `Not enough credits in your wallet to load this from ${label}. Top up to see it.`;
};

// Shown when a wallet workspace's balance is used up and auto top-up cannot
// refill it, so live analytics are not read from the network.
export const analyticsNeedsCreditsMessage = (scope: 'channel' | 'post') =>
  `Not enough credits in your wallet to load this ${scope}'s analytics. Top up to see them.`;

@Injectable()
export class IntegrationService {
  private storage = UploadFactory.createStorage();
  constructor(
    private _integrationRepository: IntegrationRepository,
    private _autopostsRepository: AutopostRepository,
    private _integrationManager: IntegrationManager,
    private _notificationService: NotificationService,
    @Inject(forwardRef(() => RefreshIntegrationService))
    private _refreshIntegrationService: RefreshIntegrationService,
    private _temporalService: TemporalService,
    private _walletService: WalletService,
    private _walletBilling: WalletBillingService,
    private _integrationPictureService: IntegrationPictureService
  ) {}

  async changeActiveCron(orgId: string) {
    const data = await this._autopostsRepository.getAutoposts(orgId);

    for (const item of data.filter((f) => f.active)) {
      try {
        await this._temporalService.terminateWorkflow(`autopost-${item.id}`);
      } catch (err) {}
    }

    return true;
  }

  getMentions(platform: string, q: string) {
    return this._integrationRepository.getMentions(platform, q);
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    return this._integrationRepository.insertMentions(platform, mentions);
  }

  async setTimes(
    orgId: string,
    integrationId: string,
    times: IntegrationTimeDto
  ) {
    return this._integrationRepository.setTimes(orgId, integrationId, times);
  }

  updateProviderSettings(org: string, id: string, additionalSettings: string) {
    return this._integrationRepository.updateProviderSettings(
      org,
      id,
      additionalSettings
    );
  }

  checkPreviousConnections(org: string, id: string) {
    return this._integrationRepository.checkPreviousConnections(org, id);
  }

  async createOrUpdateIntegration(
    additionalSettings:
      | {
          title: string;
          description: string;
          type: 'checkbox' | 'text' | 'textarea';
          value: any;
          regex?: string;
        }[]
      | undefined,
    oneTimeToken: boolean,
    org: string,
    name: string,
    picture: string | undefined,
    type: 'article' | 'social',
    internalId: string,
    provider: string,
    token: string,
    refreshToken = '',
    expiresIn?: number,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string,
    rootInternalId?: string,
    expectedRootInternalId?: string | null
  ) {
    // The avatar is NOT copied into our storage any more. A copy went stale the
    // moment someone changed their picture on the network, and because the
    // bucket expires objects the copy eventually vanished and the channel showed
    // a broken image - with nothing to heal it, since the network was never
    // asked again. What is stored instead is the network's own URL, which the
    // /picture proxy re-resolves and caches. See IntegrationPictureService.
    const pictureSource = picture || undefined;

    return this._integrationRepository.createOrUpdateIntegration(
      additionalSettings,
      oneTimeToken,
      org,
      name,
      pictureSource,
      type,
      internalId,
      provider,
      token,
      refreshToken,
      expiresIn,
      username,
      isBetweenSteps,
      refresh,
      timezone,
      customInstanceDetails,
      rootInternalId,
      expectedRootInternalId
    );
  }

  saveScopes(org: string, id: string, scopes: string[]) {
    return this._integrationRepository.saveScopes(org, id, scopes);
  }

  // Channels connected before their permissions were saved: the platform is
  // asked what their token has, in the background and once a day at most per
  // channel, so a channel that already has a permission is not asked to
  // reconnect for it. Only when a feature needs them (automations).
  async fillMissingScopes(
    org: string,
    integrations: Pick<
      Integration,
      'id' | 'scopes' | 'providerIdentifier' | 'disabled' | 'refreshNeeded'
    >[]
  ) {
    if (!automationsEnabled()) {
      return;
    }

    for (const integration of integrations) {
      if (
        integration.scopes ||
        integration.disabled ||
        integration.refreshNeeded ||
        !this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        )?.grantedScopes
      ) {
        continue;
      }

      try {
        if (
          !(await ioRedis.set(
            `fill_scopes:${integration.id}`,
            '1',
            'EX',
            86400,
            'NX'
          ))
        ) {
          continue;
        }

        const full = await this._integrationRepository.getIntegrationById(
          org,
          integration.id
        );
        if (!full || full.scopes || full.deletedAt) {
          continue;
        }

        const scopes = await this._integrationManager.getSocialIntegration(
          full.providerIdentifier
        ).grantedScopes!(full);
        if (scopes?.length) {
          await this._integrationRepository.fillScopes(org, full.id, scopes);
        }
      } catch (err) {
        /** tried again tomorrow **/
      }
    }
  }

  // The permissions a channel has: the ones it was connected with, or for
  // channels connected before they were saved, the required ones (a connect
  // without them fails)
  getGrantedScopes(
    integration: Pick<Integration, 'scopes' | 'providerIdentifier'>
  ) {
    try {
      const scopes = JSON.parse(integration.scopes || 'null');
      if (Array.isArray(scopes)) {
        return scopes as string[];
      }
    } catch (err) {
      /** saved before **/
    }

    return (
      this._integrationManager.getSocialIntegration(
        integration.providerIdentifier
      )?.scopes || []
    );
  }

  async updateIntegrationGroup(org: string, id: string, group: string) {
    if (
      group &&
      !(await this._integrationRepository.getCustomerById(org, group))
    ) {
      throw new HttpException('Group not found', HttpStatus.NOT_FOUND);
    }

    return this._integrationRepository.updateIntegrationGroup(org, id, group);
  }

  updateOnCustomerName(org: string, id: string, name: string) {
    return this._integrationRepository.updateOnCustomerName(org, id, name);
  }

  getIntegrationsList(org: string) {
    return this._integrationRepository.getIntegrationsList(org);
  }

  getChannelHealth(org: string, includeDeleted = false) {
    return this._integrationRepository.getChannelHealth(org, includeDeleted);
  }

  // Only for providers that cannot post without a selected page: the channel
  // is still in between steps, or its internalId still equals the account id
  // because a token refresh flipped inBetweenSteps off
  needsPageSelection(
    integration: Pick<
      Integration,
      'inBetweenSteps' | 'internalId' | 'rootInternalId'
    >,
    provider: SocialProvider
  ) {
    return (
      !!provider?.pageRequiredToPost &&
      (integration.inBetweenSteps ||
        (!!integration.rootInternalId &&
          integration.internalId === integration.rootInternalId &&
          !provider.isPageId?.(integration.internalId)))
    );
  }

  getIntegrationForOrder(id: string, order: string, user: string, org: string) {
    return this._integrationRepository.getIntegrationForOrder(
      id,
      order,
      user,
      org
    );
  }

  updateCustomName(org: string, id: string, name: string) {
    return this._integrationRepository.updateCustomName(org, id, name);
  }

  // Renews channel avatars whose copy is gone from the bucket: the current
  // avatar is fetched from the network, copied into the bucket again and the
  // channel points at the new copy. Copies still in the bucket are left alone.
  // Without `apply` it only reports.
  async renewPictures(apply: boolean) {
    const channels = await this._integrationRepository.bucketPictureChannels();
    const missing: typeof channels = [];

    for (const channel of channels) {
      const response = await fetch(channel.picture!, { method: 'HEAD' }).catch(
        () => null
      );
      if (response?.status === 404) {
        missing.push(channel);
      }
    }

    const failed: string[] = [];
    if (apply) {
      for (const channel of missing) {
        try {
          const source = await this._integrationPictureService.networkPicture(
            channel.id
          );
          if (!source) {
            failed.push(channel.id);
            continue;
          }

          const picture = await this.storage.uploadSimple(source);
          await this._integrationRepository.updatePicture(
            channel.id,
            picture,
            source
          );
        } catch (err) {
          failed.push(channel.id);
        }
      }
    }

    return {
      dryRun: !apply,
      checked: channels.length,
      missing: missing.length,
      missingByProvider: missing.reduce((all, channel) => {
        all[channel.providerIdentifier] =
          (all[channel.providerIdentifier] || 0) + 1;
        return all;
      }, {} as Record<string, number>),
      renewed: apply ? missing.length - failed.length : 0,
      failed,
    };
  }

  // Encrypts channel tokens stored before encryption shipped. New and
  // refreshed tokens are encrypted on write already. Without `apply` it only
  // reports.
  async encryptStoredTokens(apply: boolean) {
    const channels = await this._integrationRepository.plainTokenChannels();

    const failed: string[] = [];
    // Refreshed between the read and the write: the refresh stored the new
    // token encrypted already.
    const skipped: string[] = [];
    if (apply) {
      for (const channel of channels) {
        try {
          const written = await this._integrationRepository.rewriteTokens(
            channel.id,
            channel.token,
            channel.refreshToken
          );
          if (!written) {
            skipped.push(channel.id);
          }
        } catch (err) {
          failed.push(channel.id);
        }
      }
    }

    return {
      dryRun: !apply,
      plain: channels.length,
      plainByProvider: channels.reduce((all, channel) => {
        all[channel.providerIdentifier] =
          (all[channel.providerIdentifier] || 0) + 1;
        return all;
      }, {} as Record<string, number>),
      encrypted: apply ? channels.length - failed.length - skipped.length : 0,
      skipped,
      failed,
    };
  }

  updateNameAndUrl(id: string, name: string, url: string) {
    return this._integrationRepository.updateNameAndUrl(id, name, url);
  }

  getIntegrationById(org: string, id: string) {
    return this._integrationRepository.getIntegrationById(org, id);
  }

  getIntegrationByInternalId(org: string, internalId: string) {
    return this._integrationRepository.getIntegrationByInternalId(
      org,
      internalId
    );
  }

  async refreshToken(provider: SocialProvider, refresh: string) {
    try {
      const { refreshToken, accessToken, expiresIn } =
        await provider.refreshToken(refresh);

      if (!refreshToken || !accessToken || !expiresIn) {
        return false;
      }

      return { refreshToken, accessToken, expiresIn };
    } catch (e) {
      return false;
    }
  }

  async disconnectChannel(orgId: string, integration: Integration, err = '') {
    await this._integrationRepository.disconnectChannel(orgId, integration.id);
    await this.informAboutRefreshError(orgId, integration, err);
  }

  // A reconnect that came back from a different provider (MIGRATE_PROVIDERS):
  // match the disconnected channel by profile and move it to the new provider
  // in place, so scheduled posts, settings and customers survive. Throws the
  // same error as a mismatched reconnect when the migration is not configured
  // or the user connected a different account.
  async migrateIntegration(
    org: string,
    oldInternalId: string,
    newProvider: string,
    auth: { id: string; username: string }
  ) {
    const existing =
      await this._integrationRepository.getIntegrationByInternalId(
        org,
        oldInternalId
      );

    if (
      !existing ||
      this._integrationManager.getMigrationTarget(
        existing.providerIdentifier
      ) !== newProvider
    ) {
      throw new NotEnoughScopes(
        'Please refresh the channel that needs to be refreshed'
      );
    }

    const oldProvider = this._integrationManager.getSocialIntegration(
      existing.providerIdentifier
    );

    if (!oldProvider.migrationMatch(auth, existing)) {
      throw new NotEnoughScopes(
        `Please connect the same account (@${existing.profile}) that needs to be refreshed`
      );
    }

    if (
      await this._integrationRepository.getIntegrationByInternalId(org, auth.id)
    ) {
      throw new NotEnoughScopes(
        'This account is already connected as another channel, please delete one of them first'
      );
    }

    return this._integrationRepository.migrateIntegration(
      org,
      existing.id,
      auth.id,
      newProvider,
      existing.rootInternalId === existing.internalId
        ? auth.id
        : existing.rootInternalId
    );
  }

  // A fresh connect of a migration target (MIGRATE_PROVIDERS) for an account
  // the org already has on the source provider: adopt that channel instead of
  // creating a confusing duplicate - the channel is migrated in place exactly
  // like a reconnect, and the follow-up upsert stores the fresh tokens. A no-op
  // when nothing matches, so a genuinely new account still creates a channel.
  async migrateIntegrationOnConnect(
    org: string,
    newProvider: string,
    auth: { id: string; username: string }
  ) {
    const sources = this._integrationManager.getMigrationSources(newProvider);
    if (
      !sources.length ||
      this._integrationManager.getSocialIntegration(newProvider).isBetweenSteps
    ) {
      return;
    }

    // the account already exists on the new provider: the normal upsert
    // updates it, nothing to adopt
    if (
      await this._integrationRepository.getIntegrationByInternalId(org, auth.id)
    ) {
      return;
    }

    const existing = (
      await this._integrationRepository.getIntegrationsList(org)
    ).find(
      (p) =>
        sources.includes(p.providerIdentifier) &&
        this._integrationManager
          .getSocialIntegration(p.providerIdentifier)
          .migrationMatch(auth, p)
    );

    if (!existing) {
      return;
    }

    return this._integrationRepository.migrateIntegration(
      org,
      existing.id,
      auth.id,
      newProvider,
      existing.rootInternalId === existing.internalId
        ? auth.id
        : existing.rootInternalId
    );
  }

  async informAboutRefreshError(
    orgId: string,
    integration: Integration,
    err = ''
  ) {
    await this._notificationService.inAppNotification(
      orgId,
      `Could not refresh your ${integration.providerIdentifier} channel`,
      `Could not refresh your ${integration.providerIdentifier} channel ${err}. Please go back to the system and connect it again ${process.env.FRONTEND_URL}/launches`,
      true,
      false,
      'info'
    );
  }

  async refreshNeeded(org: string, id: string) {
    return this._integrationRepository.refreshNeeded(org, id);
  }

  async setBetweenRefreshSteps(id: string) {
    return this._integrationRepository.setBetweenRefreshSteps(id);
  }

  async refreshTokens() {
    const integrations = await this._integrationRepository.needsToBeRefreshed();
    for (const integration of integrations) {
      const provider = this._integrationManager.getSocialIntegration(
        integration.providerIdentifier
      );

      const data = await this.refreshToken(provider, integration.refreshToken!);

      if (!data) {
        const flagged = await this._integrationRepository.refreshNeeded(
          integration.organizationId,
          integration.id
        );
        if (flagged) {
          await this.informAboutRefreshError(
            integration.organizationId,
            integration
          );
        }
        continue;
      }

      const { refreshToken, accessToken, expiresIn } = data;

      await this.createOrUpdateIntegration(
        undefined,
        // a root that is a page id (older channels) names no login: other
        // organizations' channels of that page can belong to other logins
        !!provider.oneTimeToken &&
          !provider.isPageId?.(integration.rootInternalId || ''),
        integration.organizationId,
        integration.name,
        undefined,
        'social',
        integration.internalId,
        integration.providerIdentifier,
        accessToken,
        refreshToken,
        expiresIn,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        // stored only if no reconnect moved the channel meanwhile
        integration.rootInternalId
      );
    }
  }

  async disableChannel(org: string, id: string) {
    return this._integrationRepository.disableChannel(org, id);
  }

  async enableChannel(org: string, totalChannels: number, id: string) {
    const integrations = (
      await this._integrationRepository.getIntegrationsList(org)
    ).filter((f) => !f.disabled);
    if (
      !!process.env.STRIPE_PUBLISHABLE_KEY &&
      integrations.length >= totalChannels
    ) {
      throw new Error('You have reached the maximum number of channels');
    }

    return this._integrationRepository.enableChannel(org, id);
  }

  async getPostsForChannel(org: string, id: string) {
    return this._integrationRepository.getPostsForChannel(org, id);
  }

  async deleteChannel(org: string, id: string) {
    // Best-effort: revoke the grant on the platform before dropping our copy of
    // the tokens, so the user's authorization is cleared on their side too.
    // Never let a failed revoke block the deletion the user asked for.
    try {
      const getIntegration =
        await this._integrationRepository.getIntegrationById(org, id);

      if (getIntegration?.token) {
        const provider = this._integrationManager.getSocialIntegration(
          getIntegration.providerIdentifier
        );

        await provider?.revoke?.(getIntegration.token);
      }
    } catch (err) {
      console.error('Could not revoke access before deleting channel', err);
    }

    return this._integrationRepository.deleteChannel(org, id);
  }

  async disableIntegrations(org: string, totalChannels: number) {
    return this._integrationRepository.disableIntegrations(org, totalChannels);
  }

  async enableAllIntegrations(org: string) {
    return this._integrationRepository.enableAllIntegrations(org);
  }

  async checkForDeletedOnceAndUpdate(org: string, page: string) {
    return this._integrationRepository.checkForDeletedOnceAndUpdate(org, page);
  }

  async saveProviderPage(org: string, id: string, data: any) {
    const getIntegration = await this._integrationRepository.getIntegrationById(
      org,
      id
    );
    if (!getIntegration) {
      throw new HttpException('Integration not found', HttpStatus.NOT_FOUND);
    }
    const provider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    if (
      !getIntegration.inBetweenSteps &&
      !this.needsPageSelection(getIntegration, provider)
    ) {
      throw new HttpException('Invalid request', HttpStatus.BAD_REQUEST);
    }

    if (!provider.fetchPageInformation) {
      throw new HttpException(
        'Provider does not support page selection',
        HttpStatus.BAD_REQUEST
      );
    }

    let getIntegrationInformation: Awaited<
      ReturnType<NonNullable<typeof provider.fetchPageInformation>>
    >;

    try {
      getIntegrationInformation = await provider.fetchPageInformation(
        getIntegration.token,
        data
      );
    } catch (err) {
      // Providers throw plain errors carrying a user-facing explanation, for
      // example a missing role on the Facebook Page behind an Instagram
      // account. Without this the message is lost and the connect dialog only
      // sees an opaque 500, so the user is told nothing about how to fix it.
      throw new HttpException(
        err instanceof Error && err.message
          ? err.message
          : 'Could not connect this channel, please try again.',
        HttpStatus.BAD_REQUEST
      );
    }

    await this.checkForDeletedOnceAndUpdate(
      org,
      String(getIntegrationInformation.id)
    );

    // The account is already a channel of another provider (the other login
    // of the same platform): updateIntegration only takes over a channel of
    // the same provider, the save would fail on the unique account id
    const connected =
      await this._integrationRepository.getIntegrationByInternalId(
        org,
        String(getIntegrationInformation.id)
      );
    if (
      connected &&
      connected.id !== id &&
      connected.providerIdentifier !== getIntegration.providerIdentifier
    ) {
      throw new HttpException(
        'This account is already connected as another channel, please delete one of them first',
        HttpStatus.BAD_REQUEST
      );
    }

    const saved = await this._integrationRepository.updateIntegration(
      id,
      {
        picture: getIntegrationInformation.picture,
        internalId: String(getIntegrationInformation.id),
        organizationId: org,
        name: getIntegrationInformation.name,
        inBetweenSteps: false,
        token: getIntegrationInformation.access_token,
        profile: getIntegrationInformation.username,
      },
      getIntegration
    );

    if (!saved) {
      throw new HttpException('Invalid request', HttpStatus.BAD_REQUEST);
    }

    return { success: true };
  }

  // When the cached channel analytics for this window were read from the
  // network (ISO time), or null when nothing is cached (the next read is
  // live). The cache itself is upstream's (one hour); this only dates it.
  async analyticsUpdatedAt(orgId: string, integration: string, date: string) {
    const key = analyticsCacheKey(orgId, integration, date);
    return (await ioRedis.get(`${key}:at`)) || null;
  }

  // Connect links (public API): the link opens a page that explains what
  // connecting the channel means, and only from there the person is sent to
  // the platform. Like the invite links of the dashboard, only providers that
  // connect with a plain redirect can be linked.
  async createConnectLink(
    org: string,
    integration: string,
    redirectUrl?: string
  ) {
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration) ||
      this._integrationManager.isHiddenProvider(integration)
    ) {
      throw new HttpException(
        'Integration not allowed',
        HttpStatus.BAD_REQUEST
      );
    }

    if (
      !this._integrationManager
        .getLinkableSocialsIntegrations()
        .includes(integration)
    ) {
      throw new HttpException(
        'This integration cannot be connected with a link',
        HttpStatus.BAD_REQUEST
      );
    }

    const token = randomBytes(32).toString('hex');
    await ioRedis.set(
      `connectLink:${token}`,
      JSON.stringify({
        org,
        integration,
        redirectUrl,
        redirectTo: redirectUrl
          ? this.connectLinkRedirectHost(redirectUrl)
          : undefined,
      }),
      'EX',
      3600
    );

    return { url: `${process.env.FRONTEND_URL}/integrations/connect/${token}` };
  }

  // The browser is sent to this URL with the result added to its query string,
  // and the page shows its host: it has to be http(s), parse the way a browser
  // reads it and carry no fragment
  private connectLinkRedirectHost(redirectUrl: string) {
    try {
      const { protocol, host } = new URL(redirectUrl);
      if (
        ['http:', 'https:'].includes(protocol) &&
        !redirectUrl.includes('#')
      ) {
        return host;
      }
    } catch (err) {}

    throw new HttpException(
      'The redirect URL must be an http(s) URL without a fragment',
      HttpStatus.BAD_REQUEST
    );
  }

  private async loadConnectLink(token: string) {
    const link = JSON.parse(
      (await ioRedis.get(`connectLink:${token}`)) || 'null'
    ) as {
      org: string;
      integration: string;
      redirectUrl?: string;
      redirectTo?: string;
    } | null;
    if (!link) {
      throw new HttpException(
        'This connection link expired, please ask for a new one',
        HttpStatus.NOT_FOUND
      );
    }
    return link;
  }

  // The organization the channel is added to, the controller checks its plan
  async getConnectLinkOrganization(token: string) {
    return (await this.loadConnectLink(token)).org;
  }

  // What the page shows: the platform, and where the person ends up afterwards
  async getConnectLink(token: string) {
    const { integration, redirectTo } = await this.loadConnectLink(token);
    const provider = this._integrationManager.getSocialIntegration(integration);
    return {
      identifier: provider.identifier,
      name: provider.name,
      ...(redirectTo ? { redirectTo } : {}),
    };
  }

  // The person agreed: from here it is the same flow as connecting from the
  // dashboard, the platform sends them back to /integrations/social/:provider.
  // The link stays valid until it expires, so they can come back and try again
  async startConnectLink(token: string) {
    const { org, integration, redirectUrl } = await this.loadConnectLink(token);
    const provider = this._integrationManager.getSocialIntegration(integration);

    try {
      const { codeVerifier, state, url } = await provider.generateAuthUrl();

      await ioRedis.set(
        connectStateKey(state),
        serializeConnectState({ orgId: org, via: 'api' }),
        'EX',
        CONNECT_STATE_TTL_SECONDS
      );
      await ioRedis.set(`login:${state}`, codeVerifier, 'EX', 3600);
      if (redirectUrl) {
        await ioRedis.set(`redirect:${state}`, redirectUrl, 'EX', 3600);
      }

      return { url };
    } catch (err) {
      throw new HttpException(
        'Failed to generate auth URL',
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  // `fresh` skips the cache and reads the network again (a wallet workspace
  // pays for those reads, see below). A paid plan always gets the cache, as
  // before: `fresh` is ignored for it.
  async checkAnalytics(
    org: Organization,
    integration: string,
    date: string,
    forceRefresh = false,
    fresh = false
  ): Promise<AnalyticsData[]> {
    // Days to load, missing or invalid on some public API calls (same default as the app)
    const days = Number(date) > 0 ? Number(date) : 7;
    const getIntegration = await this.getIntegrationById(org.id, integration);

    if (!getIntegration) {
      throw new Error('Invalid integration');
    }

    if (getIntegration.type !== 'social') {
      return [];
    }

    if (fresh && (await this.organizationHasPaidPlan(org.id))) {
      fresh = false;
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    // A deleted channel is neither refreshed nor called
    if (getIntegration.deletedAt) {
      return [];
    }

    try {
      if (
        (dayjs(getIntegration?.tokenExpiration).isBefore(dayjs()) &&
          !integrationProvider.noRefreshBeforeCall) ||
        forceRefresh
      ) {
        const data = await this._refreshIntegrationService.refresh(
          getIntegration
        );
        if (!data) {
          return [];
        }

        const { accessToken } = data;

        if (accessToken) {
          getIntegration.token = accessToken;

          if (integrationProvider.refreshWait) {
            await timer(10000);
          }
        } else {
          await this.disconnectChannel(org.id, getIntegration);
          return [];
        }
      }

      const getIntegrationData = fresh
        ? null
        : await ioRedis.get(analyticsCacheKey(org.id, integration, date));
      if (getIntegrationData) {
        return JSON.parse(getIntegrationData);
      }

      if (integrationProvider.analytics) {
        // A wallet workspace pays for each post read (only on a cache miss,
        // above). Before X is asked its balance must be above zero (auto
        // top-up may refill it); otherwise this throws the wallet 402. The
        // reads are then charged by how many posts came back, one read per
        // post.
        const walletPays = await this.paysFromWallet(
          org.id,
          getIntegration.providerIdentifier
        );
        if (
          walletPays &&
          !(await this.assertCanReadAnalytics(
            org.id,
            getIntegration.providerIdentifier,
            'channel'
          ))
        ) {
          return [];
        }

        // A provider the wallet pays for takes a 5th argument that is told
        // which posts were read (XProvider.analytics). Other providers do not
        // take it, so it is only passed here.
        const postsRead: string[] = [];
        const loadAnalytics = walletPays
          ? await (
              integrationProvider.analytics as (
                id: string,
                accessToken: string,
                date: number,
                offset: number,
                onPostsRead: (count: number, ids: string[]) => void
              ) => Promise<AnalyticsData[]>
            ).call(
              integrationProvider,
              getIntegration.internalId,
              getIntegration.token,
              days,
              0,
              (_count: number, ids: string[]) => {
                postsRead.push(...ids);
              }
            )
          : await integrationProvider.analytics(
              getIntegration.internalId,
              getIntegration.token,
              days
            );
        if (walletPays && postsRead.length > 0) {
          // The reads already happened, so they are charged even into a
          // negative balance: one read per post, and only for posts not
          // already charged today (another window or a refresh).
          await this.chargeApiReads({
            orgId: org.id,
            identifier: getIntegration.providerIdentifier,
            postIds: postsRead,
            reference: getIntegration.id,
          });
        }

        // The same window one period earlier, for the comparison, when the
        // provider can load it, for the ranges the app offers and only when
        // there is something to compare. Otherwise no comparison. A read the
        // wallet pays for is never doubled for it.
        const previousAnalytics =
          !walletPays &&
          integrationProvider.analyticsPreviousPeriod &&
          loadAnalytics?.length &&
          integrationProvider.analyticsDays?.().includes(days)
            ? await integrationProvider
                .analytics(
                  getIntegration.internalId,
                  getIntegration.token,
                  days,
                  days
                )
                .catch((): AnalyticsData[] => [])
            : [];

        const analytics = this.withPeriodTotals(
          loadAnalytics,
          previousAnalytics,
          days
        );

        const ttl =
          !process.env.NODE_ENV || process.env.NODE_ENV === 'development'
            ? 1
            : 3600;
        await ioRedis.set(
          analyticsCacheKey(org.id, integration, date),
          JSON.stringify(analytics),
          'EX',
          ttl
        );
        await ioRedis.set(
          analyticsCacheKey(org.id, integration, date) + ':at',
          new Date().toISOString(),
          'EX',
          ttl
        );
        return analytics;
      }

      return [];
    } catch (e) {
      // The wallet refusal (402) reaches the caller, who shows the top-up.
      if (
        e instanceof HttpException &&
        e.getStatus() === HttpStatus.PAYMENT_REQUIRED
      ) {
        throw e;
      }
      // A RefreshToken error means the access token expired mid-request; retry
      // once with a forced refresh. Guard against infinite recursion.
      if (e instanceof RefreshToken && !forceRefresh) {
        return this.checkAnalytics(org, integration, date, true, fresh);
      }

      // Any other failure (token refresh error, provider outage, bad response)
      // must not 500 the whole analytics page - degrade to empty analytics for
      // this single channel and surface the real cause in the logs.
      console.error(
        `Analytics failed for integration ${integration} (${getIntegration.providerIdentifier}):`,
        e
      );
      return [];
    }
  }

  // Each metric's value for the whole period (the sum of its points, their
  // average or the latest one, as the provider says), and the same value one
  // period earlier when it was loaded
  withPeriodTotals(
    analytics: AnalyticsData[],
    previous: AnalyticsData[] = [],
    days = 0
  ): AnalyticsData[] {
    return (analytics || []).map((metric) => {
      const total = this.periodTotal(metric);
      const earlier = previous.find((p) => p.label === metric.label);

      // Platforms that report days late (YouTube, LinkedIn followers) return
      // fewer days for the current period: compare the same number of days
      // from the start of each period, not a full period with a partial one
      const comparable =
        earlier &&
        metric.data?.length > 1 &&
        earlier.data?.length > metric.data.length
          ? { ...earlier, data: earlier.data.slice(0, metric.data.length) }
          : earlier;

      const before = days ? this.periodTotal(comparable) : undefined;

      return {
        ...metric,
        ...(total !== undefined ? { total } : {}),
        ...(before !== undefined
          ? {
              previous: {
                total: before,
                from: dayjs()
                  .subtract(days * 2, 'day')
                  .format('YYYY-MM-DD'),
                to: dayjs().subtract(days, 'day').format('YYYY-MM-DD'),
              },
            }
          : {}),
      };
    });
  }

  private periodTotal(metric?: AnalyticsData): string | undefined {
    const values = (metric?.data || [])
      .map((point) => Number(point.total))
      .filter((point) => Number.isFinite(point));

    if (!metric || !values.length) {
      return undefined;
    }

    if (metric.aggregation === 'latest') {
      return String(values[values.length - 1]);
    }

    const sum = values.reduce((all, point) => all + point, 0);
    if (metric.average || metric.aggregation === 'average') {
      return String(Math.round((sum / values.length) * 100) / 100);
    }

    return String(sum);
  }

  customers(orgId: string) {
    return this._integrationRepository.customers(orgId);
  }

  async updateCustomerName(orgId: string, id: string, name: string) {
    const exists = await this._integrationRepository.getCustomerByName(
      orgId,
      name
    );
    if (exists && exists.id !== id) {
      throw new HttpException(
        'A group with this name already exists',
        HttpStatus.BAD_REQUEST
      );
    }
    return this._integrationRepository.updateCustomerName(orgId, id, name);
  }

  getPlugsByIntegrationId(org: string, integrationId: string) {
    return this._integrationRepository.getPlugsByIntegrationId(
      org,
      integrationId
    );
  }

  async organizationHasPaidPlan(orgId: string) {
    return hasAccess(
      await this._integrationRepository.organizationSubscription(orgId)
    );
  }

  // X is locked on the free plan. A paid plan opens it, and so
  // does a wallet top-up for a provider the wallet charges for, or a plan
  // that includes posts to it (WalletService.postAllowance; what is past
  // them is checked as the posts are scheduled).
  async canUseProvider(orgId: string, identifier: string) {
    return (
      !providerNeedsPaidPlan(identifier) ||
      (await this.organizationHasPaidPlan(orgId)) ||
      (await this._walletService.unlocksProvider(orgId, identifier)) ||
      (await this._walletService.includesPosts(orgId, identifier))
    );
  }

  // Whether this workspace pays for this provider's API from its wallet: it
  // is not on a paid plan, and its top-up opened the provider. Paid plans and
  // the free plan are never charged.
  // A paid API the wallet charges for, used by a workspace without a paid
  // plan. Such a workspace's calls are charged when its wallet has unlocked
  // the provider, and refused (never made unbilled) when it has not, e.g. a
  // frozen wallet that still has the channel connected.
  async paysFromWallet(orgId: string, identifier: string) {
    return (
      providerNeedsPaidPlan(identifier) &&
      !(await this.organizationHasPaidPlan(orgId)) &&
      (await this._walletService.billsProvider(identifier))
    );
  }

  // Called before a live analytics read on a paid API by a workspace that
  // pays from its wallet (a cached answer never gets here). A balance above
  // zero may read; at zero or below, auto top-up is tried (within its
  // monthly limit) and the read goes ahead if that lifts the balance above
  // zero. Otherwise throws the wallet 402 and the network must not be asked.
  // The reads are charged after they happen, into a negative balance if
  // need be, so a read can take the balance below zero by one batch at most.
  // Returns false (read nothing, quietly) when the read has no price row.
  async assertCanReadAnalytics(
    orgId: string,
    identifier: string,
    scope: 'channel' | 'post'
  ) {
    if (!(await this._walletService.unlocksProvider(orgId, identifier))) {
      throw walletPaymentRequired(
        await this._walletService.lockedProviderMessageFor(orgId, identifier)
      );
    }
    const readKey = `${providerKey(identifier)}.post_read`;
    if (!(await this._walletService.price(readKey))) {
      console.warn(
        `[wallet] No price for ${readKey}, analytics not read (organization ${orgId})`
      );
      return false;
    }
    if ((await this._walletService.balance(orgId)) > 0) {
      return true;
    }
    if (await this._walletBilling.autoTopUpFor(orgId, 1)) {
      return true;
    }
    console.warn(
      `[wallet] ${analyticsNeedsCreditsMessage(scope)} (organization ${orgId})`
    );
    throw walletPaymentRequired(analyticsNeedsCreditsMessage(scope));
  }

  // Charges a wallet workspace for a paid read or lookup, once per chargeKey.
  // Returns the charge (to refund if nothing came back), or false when the
  // wallet cannot pay or the action has no price: the call must then not be
  // made.
  async chargeApiUse(params: {
    orgId: string;
    identifier: string;
    action: PaidApiAction;
    chargeKey: string;
    reference?: string;
    quantity?: number;
    allowNegative?: boolean;
  }): Promise<string | false> {
    if (
      !(await this._walletService.unlocksProvider(
        params.orgId,
        params.identifier
      ))
    ) {
      return false;
    }
    try {
      const entry = await this._walletBilling.charge({
        organizationId: params.orgId,
        actionKey: `${providerKey(params.identifier)}.${params.action}`,
        chargeKey: params.chargeKey,
        quantity: params.quantity,
        reference: params.reference,
        allowNegative: params.allowNegative,
      });
      return entry.idempotencyKey!;
    } catch (err) {
      if (err instanceof InsufficientCreditsError) {
        console.warn(
          `[wallet] ${apiNeedsCreditsMessage(
            params.identifier
          )} (organization ${params.orgId}, ${params.chargeKey})`
        );
      } else {
        console.error(
          `[wallet] Could not charge ${params.chargeKey} for organization ${params.orgId}:`,
          err
        );
      }
      return false;
    }
  }

  // Charges the channel-analytics reads of these posts, skipping posts this
  // workspace already paid to read today (UTC). Returns the ledger entry, or
  // null when nothing new was charged.
  async chargeApiReads(params: {
    orgId: string;
    identifier: string;
    postIds: string[];
    reference?: string;
  }) {
    if (
      !params.postIds.length ||
      !(await this._walletService.unlocksProvider(
        params.orgId,
        params.identifier
      ))
    ) {
      return null;
    }
    const chargePrefix = analyticsReadPrefix(params.identifier, params.orgId);
    try {
      return await this._walletBilling.chargeItems({
        organizationId: params.orgId,
        actionKey: `${providerKey(params.identifier)}.post_read`,
        chargePrefix,
        items: params.postIds,
        unitsPerItem: READS_PER_ANALYTICS_POST,
        reference: params.reference,
        allowNegative: true,
      });
    } catch (err) {
      console.error(
        `[wallet] Could not charge ${chargePrefix} for organization ${params.orgId}:`,
        err
      );
      return null;
    }
  }

  async refundApiUse(charge: string, reason: string) {
    try {
      await this._walletService.refund(charge, reason);
    } catch (err) {
      console.error(`[wallet] REFUND FAILED for charge ${charge}:`, err);
      await walletAlert(
        `Refund failed for charge ${charge}: ${
          err instanceof Error ? err.message : err
        }`
      ).catch(() => undefined);
    }
  }

  // Runs a provider function asked for by the app (`/integrations/function`).
  // For a wallet workspace on a paid API only the account lookup behind
  // @mentions may run, charged per username and UTC day; a handle already
  // known is answered from the stored list without asking the network.
  async runProviderFunction<T>(
    orgId: string,
    integration: Integration,
    name: string,
    data: any,
    call: () => Promise<T>
  ): Promise<T | [] | false> {
    if (!(await this.paysFromWallet(orgId, integration.providerIdentifier))) {
      return call();
    }
    if (name !== 'mention') {
      return false;
    }

    const query = String(data?.query || '').trim();
    if (!query) {
      return [];
    }
    const known = await this.getMentions(integration.providerIdentifier, query);
    if (
      known.some(
        (m) => (m.username || '').toLowerCase() === query.toLowerCase()
      )
    ) {
      return [];
    }

    const charge = await this.chargeApiUse({
      orgId,
      identifier: integration.providerIdentifier,
      action: 'user_lookup',
      chargeKey: `${providerKey(integration.providerIdentifier)}lookup:${
        integration.id
      }:${query.toLowerCase()}:${dayjs.utc().format('YYYY-MM-DD')}`,
      reference: integration.id,
    });
    if (!charge) {
      return [];
    }

    const result = await call();
    if (!Array.isArray(result) || !result.length) {
      await this.refundApiUse(charge, 'Refund: no account was found');
    }
    return result;
  }

  // Why a provider the free plan locks is refused. With the workspace given,
  // a wallet on hold (after a refunded or disputed top-up) says so instead of
  // asking for a top-up.
  async lockedProviderMessage(identifier: string, orgId?: string) {
    if (orgId) {
      return this._walletService.lockedProviderMessageFor(orgId, identifier);
    }
    if (!(await this._walletService.billsProvider(identifier))) {
      return paidOnlyChannelMessage();
    }
    return walletRequiredMessage(identifier);
  }

  async processInternalPlug(
    data: {
      post: string;
      originalIntegration: string;
      integration: string;
      plugName: string;
      orgId: string;
      delay: number;
      information: any;
    },
    forceRefresh = false
  ): Promise<any> {
    const originalIntegration =
      await this._integrationRepository.getIntegrationById(
        data.orgId,
        data.originalIntegration
      );

    const getIntegration = await this._integrationRepository.getIntegrationById(
      data.orgId,
      data.integration
    );

    if (!getIntegration || !originalIntegration) {
      return;
    }

    const getAllInternalPlugs = this._integrationManager
      .getInternalPlugs(getIntegration.providerIdentifier)
      .internalPlugs.find((p: any) => p.identifier === data.plugName);

    if (!getAllInternalPlugs) {
      return;
    }

    // X automations don't run for free organizations. A workspace whose
    // wallet opened X pays for each call the plug makes.
    if (
      providerNeedsPaidPlan(getIntegration.providerIdentifier) &&
      !(await this.organizationHasPaidPlan(data.orgId))
    ) {
      if (
        !(await this._walletService.unlocksProvider(
          data.orgId,
          getIntegration.providerIdentifier
        ))
      ) {
        return;
      }
      await this.runWalletPlug({
        orgId: data.orgId,
        identifier: getIntegration.providerIdentifier,
        plugKey: `${data.plugName}:${getIntegration.id}`,
        walletActions: getAllInternalPlugs.walletActions,
        sourceIntegrationId: originalIntegration.id,
        postId: data.post,
        run: 1,
        call: (meter) =>
          // @ts-ignore
          this._integrationManager
            .getSocialIntegration(getIntegration.providerIdentifier)
            ?.[getAllInternalPlugs.methodName]?.(
              getIntegration,
              originalIntegration,
              data.post,
              data.information,
              meter
            ),
      });
      return;
    }

    const getSocialIntegration = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    // @ts-ignore
    await getSocialIntegration?.[getAllInternalPlugs.methodName]?.(
      getIntegration,
      originalIntegration,
      data.post,
      data.information
    );

    return;
  }

  async processPlugs(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    const getPlugById = await this._integrationRepository.getPlug(data.plugId);
    if (!getPlugById) {
      return true;
    }

    // X automations don't run for free organizations. A workspace whose
    // wallet opened X pays for each call the plug makes.
    if (
      providerNeedsPaidPlan(getPlugById.integration.providerIdentifier) &&
      !(await this.organizationHasPaidPlan(
        getPlugById.integration.organizationId
      ))
    ) {
      return this.processWalletPlug(getPlugById, data);
    }

    const integration = this._integrationManager.getSocialIntegration(
      getPlugById.integration.providerIdentifier
    );

    // @ts-ignore
    const process = await integration[getPlugById.plugFunction](
      getPlugById.integration,
      data.postId,
      JSON.parse(getPlugById.data).reduce((all: any, current: any) => {
        all[current.name] = current.value;
        return all;
      }, {})
    );

    if (process) {
      return true;
    }

    if (data.totalRuns === data.currentRun) {
      return true;
    }

    return false;
  }

  // Runs a global plug for a workspace that pays for the provider from its
  // wallet. Same answer as processPlugs: true when the plug is done for this
  // post, false to try again on its next run. A plug the wallet could not
  // pay for is done for this post: it fails once, with one notification, and
  // its later scheduled checks are skipped.
  private async processWalletPlug(
    plug: NonNullable<Awaited<ReturnType<IntegrationRepository['getPlug']>>>,
    data: {
      postId: string;
      delay: number;
      totalRuns: number;
      currentRun: number;
    }
  ) {
    const identifier = plug.integration.providerIdentifier;
    const orgId = plug.integration.organizationId;
    if (!(await this._walletService.unlocksProvider(orgId, identifier))) {
      return true;
    }
    const definition = this.globalPlugDefinition(identifier, plug.plugFunction);
    const result = await this.runWalletPlug({
      orgId,
      identifier,
      plugKey: plug.id,
      walletActions: definition?.walletActions,
      sourceIntegrationId: plug.integration.id,
      postId: data.postId,
      run: definition?.runEveryMilliseconds
        ? Math.max(1, Math.round(data.delay / definition.runEveryMilliseconds))
        : 1,
      call: (meter) =>
        // @ts-ignore
        this._integrationManager
          .getSocialIntegration(identifier)
          [plug.plugFunction](
            plug.integration,
            data.postId,
            JSON.parse(plug.data).reduce((all: any, current: any) => {
              all[current.name] = current.value;
              return all;
            }, {}),
            meter
          ),
    });
    if (result === 'short' || result === 'unavailable' || result) {
      return true;
    }
    return data.totalRuns === data.currentRun;
  }

  // Runs a plug for a workspace that pays for the provider from its wallet.
  // Every paid call the plug makes is charged first through the meter; a
  // plug whose actions are not all priced is not run at all (a paid call is
  // never made unbilled). Returns what the plug returned, 'short' when the
  // wallet could not pay, or 'unavailable' when an action has no price. Both
  // send one in-app notification per plug per UTC day.
  private async runWalletPlug(params: {
    orgId: string;
    identifier: string;
    plugKey: string;
    walletActions?: string[];
    sourceIntegrationId: string;
    postId: string;
    run: number;
    call: (meter: PlugMeter) => Promise<any>;
  }): Promise<any> {
    const post = await this._integrationRepository
      .postByReleaseId(params.orgId, params.sourceIntegrationId, params.postId)
      .catch((): null => null);
    const notRun = async (
      reason: PlugNotRunError['reason'],
      detail: string
    ) => {
      console.warn(
        `[wallet] Plug ${params.plugKey} did not run on ${params.postId} (organization ${params.orgId}): ${detail}`
      );
      await this.notifyPlugNotRun(
        params.orgId,
        params.identifier,
        params.plugKey,
        reason,
        post?.content
      );
    };

    const missing = await this.unpricedPlugActions(
      params.identifier,
      params.walletActions
    );
    if (missing.length) {
      await notRun('unpriced', `no price for ${missing.join(', ')}`);
      return 'unavailable';
    }

    try {
      return await params.call(
        this.plugMeter({ ...params, reference: post?.id || params.postId })
      );
    } catch (err) {
      if (err instanceof PlugNotRunError) {
        await notRun(err.reason, err.message);
        return err.reason === 'credits' ? 'short' : 'unavailable';
      }
      throw err;
    }
  }

  // The price rows a plug's actions need that are missing. A plug declaring
  // no actions cannot be priced, so it counts as missing everything.
  async unpricedPlugActions(identifier: string, walletActions?: string[]) {
    if (!walletActions?.length) {
      return ['(undeclared)'];
    }
    const missing: string[] = [];
    for (const key of plugActionKeys(identifier, walletActions)) {
      if (!(await this._walletService.price(key))) {
        missing.push(key);
      }
    }
    return missing;
  }

  // Charges each paid call a plug makes before it is made, once per run
  // (Temporal retries reuse the charge), and refunds it when the network
  // refuses the call. Throws PlugNotRunError, without calling the network,
  // when the wallet cannot pay (auto top-up is tried first) or the action
  // has no price.
  private plugMeter(params: {
    orgId: string;
    identifier: string;
    plugKey: string;
    postId: string;
    run: number;
    reference: string;
  }): PlugMeter {
    const provider = providerKey(params.identifier);
    const pay = async <T>(
      actionKey: string,
      chargeKey: string,
      call: () => Promise<T>
    ): Promise<T> => {
      let charge: string | undefined;
      if (
        !(await this._walletService.standingCharge(params.orgId, chargeKey))
      ) {
        try {
          const entry = await this._walletBilling.charge({
            organizationId: params.orgId,
            actionKey,
            chargeKey,
            reference: params.reference,
          });
          charge = entry.idempotencyKey!;
        } catch (err) {
          if (err instanceof InsufficientCreditsError) {
            throw new PlugNotRunError('credits', actionKey);
          }
          if (!(await this._walletService.price(actionKey))) {
            throw new PlugNotRunError('unpriced', actionKey);
          }
          throw err;
        }
      }
      try {
        return await call();
      } catch (err) {
        // Only what this attempt charged is given back: a standing charge
        // from an earlier attempt paid for a call that went through.
        if (charge) {
          await this.refundApiUse(charge, 'Refund: the plug did not go out');
        }
        throw err;
      }
    };
    const key = (action: string) =>
      plugChargeKey(
        params.identifier,
        params.plugKey,
        params.postId,
        params.run,
        action
      );
    return {
      read: (postId, call) =>
        pay(
          `${provider}.post_read`,
          plugReadChargeKey(params.identifier, params.orgId, postId),
          call
        ),
      post: async (text, call) =>
        pay(
          await this._walletService.postActionKey(params.identifier, text, {
            sent: true,
          }),
          key('post'),
          call
        ),
      repost: (call) => pay(`${provider}.repost`, key('repost'), call),
    };
  }

  // One in-app notification (never an email) per plug per UTC day.
  private async notifyPlugNotRun(
    orgId: string,
    identifier: string,
    plugKey: string,
    reason: PlugNotRunError['reason'],
    content?: string | null
  ) {
    const claimed = await ioRedis
      .set(plugNoticeKey(plugKey), '1', 'EX', 60 * 60 * 48, 'NX')
      .then((r) => r === 'OK')
      .catch(() => true);
    if (!claimed) {
      return;
    }
    await this._walletService.notify(
      orgId,
      plugNotRunSubject(identifier),
      plugNotRunMessage(
        identifier,
        reason,
        postExcerpt(content),
        `${process.env.FRONTEND_URL}/wallet`
      ),
      'fail'
    );
  }

  private globalPlugDefinition(identifier: string, methodName: string) {
    return this._integrationManager
      .getAllPlugs()
      .find((p) => p.identifier === identifier)
      ?.plugs.find((p: any) => p.methodName === methodName) as
      | { walletActions?: string[]; runEveryMilliseconds?: number }
      | undefined;
  }

  // Setting up or switching on a plug follows the provider's lock: open on a
  // paid plan or for a provider the free plan does not lock; for a provider
  // the wallet charges for, only after a top-up opened it (else the wallet
  // 402, which opens the top-up), and only when every paid call the plug
  // makes has a price.
  async assertCanSetPlug(
    orgId: string,
    identifier: string,
    methodName: string
  ) {
    if (
      !providerNeedsPaidPlan(identifier) ||
      (await this.organizationHasPaidPlan(orgId))
    ) {
      return;
    }
    if (!(await this._walletService.unlocksProvider(orgId, identifier))) {
      throw await this._walletService.providerLocked(
        orgId,
        identifier,
        paidOnlyChannelMessage()
      );
    }
    const missing = await this.unpricedPlugActions(
      identifier,
      this.globalPlugDefinition(identifier, methodName)?.walletActions
    );
    if (missing.length) {
      throw new HttpException(
        { message: plugUnavailableMessage() },
        HttpStatus.BAD_REQUEST
      );
    }
  }

  async createOrUpdatePlug(
    orgId: string,
    integrationId: string,
    body: PlugDto
  ) {
    const integration = await this._integrationRepository.getIntegrationById(
      orgId,
      integrationId
    );
    if (!integration) {
      throw new HttpException('Integration not found', HttpStatus.NOT_FOUND);
    }

    await this.assertCanSetPlug(
      orgId,
      integration.providerIdentifier,
      body.func
    );

    const { activated } = await this._integrationRepository.createOrUpdatePlug(
      orgId,
      integrationId,
      body
    );

    return {
      activated,
    };
  }

  async changePlugActivation(orgId: string, plugId: string, status: boolean) {
    if (status) {
      const plug = await this._integrationRepository.getPlug(plugId);
      if (plug && plug.organizationId === orgId) {
        await this.assertCanSetPlug(
          orgId,
          plug.integration.providerIdentifier,
          plug.plugFunction
        );
      }
    }
    const { id, integrationId, plugFunction } =
      await this._integrationRepository.changePlugActivation(
        orgId,
        plugId,
        status
      );

    return { id };
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._integrationRepository.getPlugs(orgId, integrationId);
  }

  async loadExisingData(
    methodName: string,
    integrationId: string,
    id: string[]
  ) {
    const exisingData = await this._integrationRepository.loadExisingData(
      methodName,
      integrationId,
      id
    );
    const loadOnlyIds = exisingData.map((p) => p.value);
    return difference(id, loadOnlyIds);
  }

  async findFreeDateTime(
    orgId: string,
    integrationsId?: string
  ): Promise<number[]> {
    const findTimes = await this._integrationRepository.getPostingTimes(
      orgId,
      integrationsId
    );
    return uniq(
      findTimes.reduce((all: any, current: any) => {
        return [
          ...all,
          ...JSON.parse(current.postingTimes).map(
            (p: { time: number }) => p.time
          ),
        ];
      }, [] as number[])
    );
  }
}
