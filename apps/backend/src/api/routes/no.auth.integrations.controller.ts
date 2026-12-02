import {
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { ConnectIntegrationDto } from '@gitroom/nestjs-libraries/dtos/integrations/connect.integration.dto';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import { ApiTags } from '@nestjs/swagger';
import { NotEnoughScopesFilter } from '@gitroom/nestjs-libraries/integrations/integration.missing.scopes';
import {
  AuthService,
  encryptSecret,
} from '@gitroom/helpers/auth/auth.service';
import { AuthTokenDetails } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { NotEnoughScopes } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { IntegrationPictureService } from '@gitroom/nestjs-libraries/integrations/integration.picture.service';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import {
  canFinishConnect,
  ConnectStateRecord,
  connectStateKey,
  CONNECT_STATE_TTL_SECONDS,
  parseConnectState,
  serializeConnectState,
} from '@gitroom/nestjs-libraries/integrations/connect.state';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { ThrottlerRealIpGuard } from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import { PermissionsService } from '@gitroom/backend/services/auth/permissions/permissions.service';

@ApiTags('Integrations')
@Controller('/integrations')
export class NoAuthIntegrationsController {
  constructor(
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _organizationService: OrganizationService,
    private _integrationPictureService: IntegrationPictureService,
    private _usersService: UsersService,
    private _permissionsService: PermissionsService
  ) {}

  /**
   * A connect started from a signed-in session can only be finished by a
   * signed-in member of the organization it was started for, so a channel only
   * ever lands in a workspace its owner belongs to. Reads the same `auth`
   * cookie or header the rest of the app does. See connect.state.ts.
   */
  private async assertConnectAllowed(req: Request, record: ConnectStateRecord) {
    const allowed = await canFinishConnect(
      record,
      (req.headers?.auth as string) || req.cookies?.auth,
      {
        verifyJWT: (token) => AuthService.verifyJWT(token),
        getUserById: (id) => this._usersService.getUserById(id),
        getOrgsByUserId: (userId) =>
          this._organizationService.getOrgsByUserId(userId),
      }
    );

    if (!allowed) {
      const msg =
        'Sign in to the workspace that started this connection, then try again';
      throw new HttpException({ msg, message: msg }, 403);
    }
  }

  /**
   * A channel's avatar, proxied from the network.
   *
   * Unauthenticated on purpose, and it has to be: the same picture is rendered
   * on the public preview page. Nothing here is private - it is the same image
   * the network already serves to anyone - and the only thing the id reveals is
   * that a channel exists.
   *
   * On a miss it falls through to the placeholder rather than erroring, so a
   * revoked token or a deleted account shows the default avatar instead of a
   * broken image.
   */
  @Get('/:id/picture')
  async getIntegrationPicture(@Param('id') id: string, @Res() res: Response) {
    const picture = await this._integrationPictureService.getPicture(id);

    if (!picture) {
      res.redirect(302, `${process.env.FRONTEND_URL}/no-picture.jpg`);
      return;
    }

    res.setHeader('Content-Type', picture.contentType);
    res.setHeader('Access-Control-Allow-Origin', '*');
    // The proxy already caches in Redis for a day; letting the browser hold it
    // for an hour keeps a calendar full of channels from re-asking on every
    // navigation, while still picking up a changed avatar the same day.
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(picture.buffer);
  }

  @Get('/')
  getIntegrations() {
    return this._integrationManager.getAllIntegrations();
  }

  @Post('/social-connect/:integration')
  @CheckPolicies([AuthorizationActions.Create, Sections.CHANNEL])
  @UseFilters(new NotEnoughScopesFilter())
  async connectSocialMedia(
    @Req() req: Request,
    @Param('integration') integration: string,
    @Body() body: ConnectIntegrationDto
  ) {
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration)
    ) {
      throw new Error('Integration not allowed');
    }

    const integrationProvider =
      this._integrationManager.getSocialIntegration(integration);

    const getCodeVerifier = integrationProvider.customFields
      ? 'none'
      : await ioRedis.get(`login:${body.state}`);
    if (!getCodeVerifier) {
      // The state expires after an hour and is deleted once used (page reload)
      throw new HttpException(
        'This connection link expired or was already used, please connect the channel again',
        400
      );
    }

    const stateRecord = parseConnectState(
      await ioRedis.get(connectStateKey(body.state))
    );
    // A record that already carries a channel has been used: it is only good
    // for choosing that channel's page now.
    if (!stateRecord || stateRecord.integrationId) {
      throw new Error('Organization not found');
    }

    await this.assertConnectAllowed(req, stateRecord);

    const organization = stateRecord.orgId;
    const org = await this._organizationService.getOrgById(organization);

    // Connecting is free on every plan, X included, however the connection
    // was started (app, public API, CLI); posting to X is what needs Plus.

    if (!integrationProvider.customFields) {
      await ioRedis.del(`login:${body.state}`);
    }

    const details = integrationProvider.externalUrl
      ? await ioRedis.get(`external:${body.state}`)
      : undefined;

    if (details) {
      await ioRedis.del(`external:${body.state}`);
    }

    const refresh = await ioRedis.get(`refresh:${body.state}`);
    if (refresh) {
      await ioRedis.del(`refresh:${body.state}`);
    }

    const onboarding = await ioRedis.get(`onboarding:${body.state}`);
    if (onboarding) {
      await ioRedis.del(`onboarding:${body.state}`);
    }

    // the login that did a reconnect, the channel's root moves to it
    let reconnectedBy: string | undefined;

    const {
      error,
      accessToken,
      expiresIn,
      refreshToken,
      id,
      name,
      picture,
      username,
      additionalSettings,
      scopes,
      // eslint-disable-next-line no-async-promise-executor
    } = await new Promise<AuthTokenDetails>(async (res) => {
      try {
        const auth = await integrationProvider.authenticate(
          {
            code: body.code,
            codeVerifier: getCodeVerifier,
            refresh: body.refresh,
          },
          details ? JSON.parse(details) : undefined
        );

        if (typeof auth === 'string') {
          return res({
            error: auth,
            accessToken: '',
            id: '',
            name: '',
            picture: '',
            username: '',
            additionalSettings: [],
          });
        }

        if (refresh && integrationProvider.reConnect) {
          console.log('reconnect');
          try {
            const newAuth = await integrationProvider.reConnect(
              auth.id,
              refresh,
              auth.accessToken
            );
            reconnectedBy = auth.id ? String(auth.id) : undefined;
            // keep the fresh refresh token and expiration from the new
            // authentication, otherwise the stored refresh token is wiped and
            // the channel breaks again as soon as the access token expires
            return res({
              ...newAuth,
              refreshToken: auth.refreshToken,
              expiresIn: auth.expiresIn,
              scopes: auth.scopes,
            });
          } catch (err: any) {
            return res({
              error: err.message,
              accessToken: '',
              id: '',
              name: '',
              picture: '',
              username: '',
              additionalSettings: [],
            });
          }
        }

        return res(auth);
      } catch (err) {
        if (err instanceof NotEnoughScopes) {
          return res({
            error: err.message,
            accessToken: '',
            id: '',
            name: '',
            picture: '',
            username: '',
            additionalSettings: [],
          });
        }

        console.log(`Authentication failed for ${integration}:`, err);
        return res({
          error: 'Authentication failed',
          accessToken: '',
          id: '',
          name: '',
          picture: '',
          username: '',
          additionalSettings: [],
        });
      }
    });

    if (error) {
      throw new NotEnoughScopes(error);
    }

    if (!id) {
      throw new NotEnoughScopes('Invalid API key');
    }

    let validName = name;
    if (!validName) {
      if (username) {
        validName = username.split('.')[0] ?? username;
      } else {
        validName = `Channel_${String(id).slice(0, 8)}`;
      }
    }

    if (
      process.env.STRIPE_PUBLISHABLE_KEY &&
      org.isTrailing &&
      (await this._integrationService.checkPreviousConnections(
        org.id,
        String(id)
      ))
    ) {
      throw new HttpException('', 412);
    }

    // Fetch pages if this is a two-step provider and not a refresh. Runs before
    // the channel is saved, so a failed fetch never leaves a channel behind
    let pages: any[] = [];
    if (integrationProvider.isBetweenSteps && !refresh) {
      try {
        // Check which method the provider uses (pages or companies)
        const fetchMethod =
          'pages' in integrationProvider
            ? 'pages'
            : 'companies' in integrationProvider
            ? 'companies'
            : null;

        if (fetchMethod) {
          // @ts-ignore - dynamic method call
          pages = await integrationProvider[fetchMethod](accessToken);
        }
      } catch (err) {
        console.log('Failed to fetch pages:', err);
        throw new NotEnoughScopes(
          err instanceof NotEnoughScopes
            ? err.message
            : 'We could not load the pages or accounts of this channel right now, please try connecting it again in a few minutes'
        );
      }
    }

    if (refresh && String(id) !== String(refresh)) {
      // A reconnect that returns a different id is either the wrong account or
      // a channel migrating to another provider (MIGRATE_PROVIDERS) - the two
      // apps return different app-scoped ids, so the channel is matched by
      // profile and moved in place. Throws for anything else. Runs after every
      // check that can reject the connect, so a rejection can never leave a
      // half-migrated channel behind.
      await this._integrationService.migrateIntegration(
        org.id,
        refresh,
        integration,
        { id: String(id), username }
      );
    } else if (!refresh) {
      // A fresh connect of a migration target for an account the org already
      // has on the source provider adopts that channel instead of creating a
      // duplicate. No-op for everything else.
      await this._integrationService.migrateIntegrationOnConnect(
        org.id,
        integration,
        { id: String(id), username }
      );
    }

    // The guard skips this route (no org on the request), and the plan was
    // checked when the auth URL was made, up to an hour ago
    if (
      !(await this._integrationService.getIntegrationByInternalId(
        org.id,
        String(id)
      ))
    ) {
      const ability = await this._permissionsService.check(
        org.id,
        org.createdAt,
        'USER',
        [[AuthorizationActions.Create, Sections.CHANNEL]]
      );
      if (!ability.can(AuthorizationActions.Create, Sections.CHANNEL)) {
        throw new NotEnoughScopes(
          'This workspace reached the channel limit of its plan, it has to be upgraded before another channel can be added'
        );
      }
    }

    const createUpdate =
      await this._integrationService.createOrUpdateIntegration(
        additionalSettings,
        // tokens are shared by login, never by a page id: a page has several
        // administrators, each with a login of their own
        !!integrationProvider.oneTimeToken &&
          !integrationProvider.isPageId?.(String(reconnectedBy || id)),
        org.id,
        validName.trim(),
        picture,
        'social',
        String(id),
        integration,
        accessToken,
        refreshToken,
        expiresIn,
        username,
        refresh ? false : integrationProvider.isBetweenSteps,
        body.refresh,
        +body.timezone,
        details
          ? encryptSecret(details)
          : integrationProvider.customFields
          ? encryptSecret(
              Buffer.from(body.code, 'base64').toString()
            )
          : integrationProvider.isChromeExtension
          ? encryptSecret(
              Buffer.from(body.code, 'base64').toString()
            )
          : undefined,
        // a oneTimeToken provider shares its tokens by root, so every connect
        // states it: the login that reconnected, or the id it connected with
        // (its login) when there was no page to reconnect
        reconnectedBy ||
          (integrationProvider.oneTimeToken &&
          !(refresh && integrationProvider.reConnect)
            ? String(id)
            : undefined)
      );

    // lets the dashboard ask for a reconnect when a feature needs more
    if (scopes) {
      await this._integrationService
        .saveScopes(org.id, createUpdate.id, scopes)
        .catch(() => {});
    }

    // The state has done its job. A two-step provider still needs it for
    // choosing the page, but only for this one channel; anything else is done.
    if (integrationProvider.isBetweenSteps && !refresh) {
      await ioRedis.set(
        connectStateKey(body.state),
        serializeConnectState({ ...stateRecord, integrationId: createUpdate.id }),
        'EX',
        CONNECT_STATE_TTL_SECONDS
      );
    } else {
      await ioRedis.del(connectStateKey(body.state));
    }
    if (integrationProvider.customFields) {
      await ioRedis.del(`login:${body.state}`);
    }

    this._refreshIntegrationService
      .startRefreshWorkflow(org.id, createUpdate.id, integrationProvider)
      .catch((err) => {
        console.log(err);
      });

    const webhookUrl = await ioRedis.get(`webhookUrl:${body.state}`);
    if (webhookUrl) {
      try {
        await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            params: AuthService.signJWT({
              apiKey: org.apiKey,
            }),
          }),
          // @ts-ignore — undici option, not in lib.dom fetch types
          dispatcher: getSsrfSafeDispatcher(),
        });
      } catch (err) {}

      await ioRedis.del(`webhookUrl:${body.state}`);
    }

    const returnURL = await ioRedis.get(`redirect:${body.state}`);
    if (returnURL) {
      await ioRedis.del(`redirect:${body.state}`);
    }

    const extensionToken = integrationProvider.isChromeExtension
      ? AuthService.signJWT({
          integrationId: createUpdate.id,
          organizationId: org.id,
          internalId: String(id),
          provider: integration,
        })
      : undefined;

    // Never leak stored credentials (signed/encrypted secrets) back to the
    // caller. These columns hold the integration access token, refresh token
    // and encrypted custom instance details and must stay server-side.
    const {
      token: _token,
      refreshToken: _refreshToken,
      customInstanceDetails: _customInstanceDetails,
      ...safeIntegration
    } = createUpdate as any;

    return {
      ...safeIntegration,
      onboarding: onboarding === 'true',
      pages,
      ...(returnURL ? { returnURL } : {}),
      ...(extensionToken ? { extensionToken } : {}),
    };
  }

  @Post('/public/provider/:id/connect')
  async saveProviderPage(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: any
  ) {
    if (!body.state) {
      throw new Error('Invalid state');
    }

    const stateRecord = parseConnectState(
      await ioRedis.get(connectStateKey(body.state))
    );
    if (!stateRecord) {
      throw new Error('Organization not found');
    }

    // Only the channel this state just connected. A record without one is
    // either still unused or was written before records said which channel,
    // and only the latter is let through.
    if (
      stateRecord.integrationId
        ? stateRecord.integrationId !== id
        : stateRecord.via !== 'legacy'
    ) {
      throw new HttpException('Integration not found', 404);
    }

    await this.assertConnectAllowed(req, stateRecord);

    const org = await this._organizationService.getOrgById(stateRecord.orgId);

    const saved = await this._integrationService.saveProviderPage(
      org.id,
      id,
      body
    );

    await ioRedis.del(connectStateKey(body.state));

    return saved;
  }

  // The page of a connect link (POST /public/v1/integrations/connect), the
  // person who opens it may have no Studio account
  @Get('/public/connect/:token')
  getConnectLink(@Param('token') token: string) {
    return this._integrationService.getConnectLink(token);
  }

  // Capped per IP, since every attempt asks the platform for a new auth URL
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 30, ttl: 3600000 } })
  @Post('/public/connect/:token')
  async startConnectLink(@Param('token') token: string) {
    // There is no org on the request for @CheckPolicies, and the link can be
    // older than the last channel the plan allows (or come from the MCP)
    const org = await this._organizationService.getOrgById(
      await this._integrationService.getConnectLinkOrganization(token)
    );
    if (!org || org.deletedAt) {
      throw new HttpException(
        'This connection link expired, please ask for a new one',
        404
      );
    }

    const ability = await this._permissionsService.check(
      org.id,
      org.createdAt,
      'USER',
      [[AuthorizationActions.Create, Sections.CHANNEL]]
    );
    if (!ability.can(AuthorizationActions.Create, Sections.CHANNEL)) {
      throw new HttpException(
        'This workspace reached the channel limit of its plan, it has to be upgraded before another channel can be added',
        400
      );
    }

    return this._integrationService.startConnectLink(token);
  }

  @Post('/extension-refresh')
  async extensionRefreshCookies(
    @Body() body: { jwt: string; cookies: string }
  ) {
    let payload: any;
    try {
      payload = AuthService.verifyJWT(body.jwt);
    } catch {
      throw new HttpException('Invalid token', 401);
    }

    const { integrationId, organizationId, internalId, provider } = payload;
    if (
      !integrationId ||
      typeof integrationId !== 'string' ||
      !organizationId ||
      typeof organizationId !== 'string' ||
      !internalId ||
      typeof internalId !== 'string' ||
      !provider ||
      typeof provider !== 'string' ||
      'timeLimit' in payload || // team invite token
      'expires' in payload // password reset token
    ) {
      throw new HttpException('Invalid token payload', 400);
    }

    const integration = await this._integrationService.getIntegrationById(
      organizationId,
      integrationId
    );
    if (
      !integration ||
      integration.internalId !== internalId ||
      integration.providerIdentifier !== provider
    ) {
      throw new HttpException('Integration not found', 404);
    }

    const integrationProvider =
      this._integrationManager.getSocialIntegration(provider);
    if (!integrationProvider?.isChromeExtension) {
      throw new HttpException('Not a Chrome extension integration', 400);
    }

    const authResult = await integrationProvider.authenticate({
      code: body.cookies,
      codeVerifier: '',
    });

    if (typeof authResult === 'string') {
      throw new HttpException(authResult, 400);
    }

    if (String(authResult.id) !== String(integration.internalId)) {
      await this._integrationService.refreshNeeded(
        organizationId,
        integrationId
      );
      return { success: false, reason: 'account_mismatch' };
    }

    await this._integrationService.createOrUpdateIntegration(
      undefined,
      false,
      organizationId,
      integration.name,
      undefined,
      'social',
      integration.internalId,
      integration.providerIdentifier,
      authResult.accessToken,
      '',
      authResult.expiresIn,
      undefined,
      false,
      undefined,
      undefined,
      // stored encrypted like connectSocialMedia does, never signed: the
      // cookies JSON comes from the request
      encryptSecret(Buffer.from(body.cookies, 'base64').toString())
    );

    return { success: true };
  }
}
