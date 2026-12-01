import {
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Request } from 'express';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { User } from '@prisma/client';
import { ApiTags } from '@nestjs/swagger';
import { ErrorsService } from '@gitroom/nestjs-libraries/database/prisma/errors/errors.service';
import { AdminStatsService } from '@gitroom/nestjs-libraries/database/prisma/admin-stats/admin-stats.service';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { WhitelistDto } from '@gitroom/nestjs-libraries/dtos/admin/whitelist.dto';
import {
  BasePlanOrganizationDto,
  BaseWindowDto,
} from '@gitroom/nestjs-libraries/dtos/admin/base.window.dto';
import { BasePlanService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/base.plan.service';
import { BanEmailDto } from '@gitroom/nestjs-libraries/dtos/admin/banned.email.dto';
import dayjs from 'dayjs';
import { WalletService } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.service';
import {
  WalletAdjustDto,
  WalletEarlyBirdPreviewDto,
  WalletGrantDto,
  WalletUnfreezeDto,
} from '@gitroom/nestjs-libraries/dtos/wallet/wallet.admin.dto';
import {
  WalletBillingService,
  walletPaymentsEnabled,
} from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.billing.service';
import { AgentConnectionService } from '@gitroom/nestjs-libraries/database/prisma/agent-connections/agent-connection.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { StoredSecretsService } from '@gitroom/nestjs-libraries/database/prisma/stored-secrets/stored-secrets.service';
import {
  PlusUnavailableError,
  WalletPlusService,
} from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.plus.service';
import { walletAlert } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.alert';
import { isGrowthViewer } from '@gitroom/nestjs-libraries/database/prisma/admin-stats/growth.viewer';

// The signed-in superadmin behind a request. While impersonating, the request
// carries the impersonated user, so this reads the id from the auth token.
const actorIdOf = (req: Request, user: User) => {
  try {
    const auth = req.headers.auth || req.cookies?.auth;
    const payload = auth
      ? (AuthService.verifyJWT(String(auth)) as { id?: string } | null)
      : null;
    return payload?.id || user.id;
  } catch {
    return user.id;
  }
};

@ApiTags('Admin')
@Controller('/admin')
export class AdminController {
  constructor(
    private _errorsService: ErrorsService,
    private _adminStatsService: AdminStatsService,
    private _subscriptionService: SubscriptionService,
    private _organizationService: OrganizationService,
    private _userService: UsersService,
    private _postsService: PostsService,
    private _walletService: WalletService,
    private _walletBilling: WalletBillingService,
    private _agentConnectionService: AgentConnectionService,
    private _integrationService: IntegrationService,
    private _walletPlus: WalletPlusService,
    private _storedSecretsService: StoredSecretsService,
    private _basePlanService: BasePlanService
  ) {}

  private assertSuperAdmin(user: User) {
    if (!user?.isSuperAdmin) {
      throw new HttpException('Unauthorized', 400);
    }
  }

  // Whitelist an organization = give it the Subscription row a paying customer
  // has. `days` empty means forever, a number gives access for that many days,
  // `remove` expires it.
  @Post('/whitelist')
  async whitelist(
    @GetUserFromRequest() user: User,
    @Body() body: WhitelistDto
  ) {
    this.assertSuperAdmin(user);

    const orgId = await this.resolveOrganization(body.org, body.email);
    if (!orgId) {
      throw new HttpException('Organization not found', 400);
    }

    if (body.remove) {
      await this._subscriptionService.removeWhitelistFromOrganization(orgId);
      return { orgId, access: false };
    }

    await this._subscriptionService.whitelistOrganization(
      orgId,
      body.days || null
    );

    return { orgId, access: true, days: body.days || null };
  }

  // The base plan window for the workspaces on an expired row: tier BASE
  // until `until`, the rest of the row kept. Forever, active, paid-grant,
  // TRIAL, BASE and soft-deleted rows and workspaces without a row are left
  // alone. Reports what it would change unless `apply` is set.
  @Post('/base-window')
  async baseWindow(
    @GetUserFromRequest() user: User,
    @Body() body: BaseWindowDto
  ) {
    this.assertSuperAdmin(user);

    const until = new Date(body.until);
    if (Number.isNaN(until.getTime()) || until.getTime() <= Date.now()) {
      throw new HttpException('until must be a date in the future', 400);
    }

    return this._subscriptionService.grantBaseWindow(until, !!body.apply);
  }

  // The base plan without an end date for one workspace (tier BASE,
  // `cancelAt` null, the rest of the row kept). Never creates a row, never
  // changes a paid grant ('apex-stripe'), and never changes an active row of
  // another tier (a whitelist or the legacy plan).
  @Post('/base-plan/exempt')
  async basePlanExempt(
    @GetUserFromRequest() user: User,
    @Body() body: BasePlanOrganizationDto
  ) {
    this.assertSuperAdmin(user);
    await this.assertOrganization(body.org);

    const result = await this._subscriptionService.exemptOrganization(body.org);
    if (result === 'noRow' || result === 'paidGrant') {
      throw new HttpException(
        'This organization has no subscription row, or its row is a paid grant',
        404
      );
    }
    if (result === 'activePlan') {
      throw new HttpException(
        'This organization already has an active plan of another tier (a whitelist or the legacy plan). Nothing was changed',
        409
      );
    }

    return { orgId: body.org, exempt: true };
  }

  // Frees the cards that paid for this workspace's base plan, so they can pay
  // for another workspace, once its base subscription has ended. Card data is
  // never read or returned.
  @Post('/base-plan/release-cards')
  async basePlanReleaseCards(
    @GetUserFromRequest() user: User,
    @Body() body: BasePlanOrganizationDto
  ) {
    this.assertSuperAdmin(user);
    const result = await this._basePlanService.releaseCards(body.org);
    if (result === 'subscriptionOpen') {
      throw new HttpException(
        'This organization has a base plan subscription that has not ended. Its cards stay claimed while it is open. Nothing was changed',
        409
      );
    }
    return { orgId: body.org, ...result };
  }

  private async resolveOrganization(org?: string, email?: string) {
    if (org) {
      return (await this._organizationService.getOrgById(org))?.id;
    }

    if (!email) {
      return undefined;
    }

    const user = await this._userService.getUserByEmail(email);
    if (!user) {
      return undefined;
    }

    return (await this._organizationService.getOrgsByUserId(user.id))?.[0]?.id;
  }

  // Sign-up and sign-in refuse a banned address. `email` is one address or
  // `@domain` for every address at exactly that domain. Banning again is a
  // no-op that keeps the first reason. There is no route to lift a ban.
  @Post('/banned-emails')
  async banEmail(@GetUserFromRequest() user: User, @Body() body: BanEmailDto) {
    this.assertSuperAdmin(user);
    return this._userService.banEmail(body.email, body.reason);
  }

  @Get('/banned-emails')
  async listBannedEmails(@GetUserFromRequest() user: User) {
    this.assertSuperAdmin(user);
    return this._userService.listBannedEmails();
  }

  @Get('/errors')
  async listErrors(
    @GetUserFromRequest() user: User,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('platform') platform?: string,
    @Query('email') email?: string,
    @Query('unknownFirst') unknownFirst?: string
  ) {
    this.assertSuperAdmin(user);
    return this._errorsService.listErrors({
      page: page ? parseInt(page, 10) : 0,
      limit: limit ? parseInt(limit, 10) : 20,
      platform: platform || undefined,
      email: email || undefined,
      unknownFirst: unknownFirst === 'true' || unknownFirst === '1',
    });
  }

  @Get('/errors/platforms')
  async listPlatforms(@GetUserFromRequest() user: User) {
    this.assertSuperAdmin(user);
    return this._errorsService.listPlatforms();
  }

  // One off repair: Sanity posts published before the article's own URL was
  // stored point at the Studio document, and any `(post:<id>)` echo to one of
  // them links there too. Reports what it would change unless `apply` is set.
  @Post('/repair-sanity-urls')
  async repairSanityUrls(
    @GetUserFromRequest() user: User,
    @Body() body: { apply?: boolean }
  ) {
    this.assertSuperAdmin(user);
    return this._postsService.repairSanityReleaseUrls(!body?.apply);
  }

  // Sign-up funnel and totals for the growth dashboard. Only the growth viewer
  // account may read it, checked against the signed-in account rather than the
  // request user, so impersonating that account does not open it.
  @Get('/growth')
  async getGrowth(@GetUserFromRequest() user: User, @Req() req: Request) {
    const actor = await this._userService.getUserById(actorIdOf(req, user));
    if (!actor?.activated || !isGrowthViewer(actor.email)) {
      throw new HttpException('Unauthorized', 403);
    }
    return this._adminStatsService.getGrowth();
  }

  @Get('/stats')
  async getStats(
    @GetUserFromRequest() user: User,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('unknownOnly') unknownOnly?: string
  ) {
    this.assertSuperAdmin(user);

    const fromDate = from ? dayjs(from) : dayjs().subtract(30, 'day');
    const toDate = to ? dayjs(to) : dayjs();

    return this._adminStatsService.getStats({
      from: fromDate.startOf('day').toDate(),
      to: toDate.endOf('day').toDate(),
      unknownOnly: unknownOnly === 'true' || unknownOnly === '1',
    });
  }

  // How many organizations have an AI agent connected over the MCP: ever, seen
  // in the last 1/7/30 days, first connected in the last 7/30 days, and by
  // client and sign-in method.
  @Get('/agent-connections')
  async agentConnections(@GetUserFromRequest() user: User) {
    this.assertSuperAdmin(user);
    return this._agentConnectionService.stats();
  }

  // One off: dates the first agent connection of organizations that posted
  // over the MCP before connections were recorded (client `unknown`). Writes
  // only the agent-connection columns and table. Reports what it would change
  // unless `apply` is set.
  @Post('/agent-connections/backfill')
  async agentConnectionsBackfill(
    @GetUserFromRequest() user: User,
    @Body() body: { apply?: boolean }
  ) {
    this.assertSuperAdmin(user);
    return this._agentConnectionService.backfill(!!body?.apply);
  }

  // One off: channel avatars kept as a copy in the bucket broke where the copy
  // was removed. Copies the current avatar from the network again for those.
  // Reports what it would change unless `apply` is set.
  @Post('/channel-pictures/renew')
  async channelPicturesRenew(
    @GetUserFromRequest() user: User,
    @Body() body: { apply?: boolean }
  ) {
    this.assertSuperAdmin(user);
    return this._integrationService.renewPictures(!!body?.apply);
  }

  // One off: encrypts the channel tokens stored before tokens were encrypted.
  // Reports what it would change unless `apply` is set.
  @Post('/channel-tokens/encrypt')
  async channelTokensEncrypt(
    @GetUserFromRequest() user: User,
    @Body() body: { apply?: boolean }
  ) {
    this.assertSuperAdmin(user);
    return this._integrationService.encryptStoredTokens(!!body?.apply);
  }

  // One off: moves the credentials kept with the older JWT_SECRET encryption
  // (service keys, OAuth client secrets and access tokens) to ENCRYPTION_KEY,
  // so JWT_SECRET can be rotated. Reports what it would change unless `apply`
  // is set.
  @Post('/stored-secrets/encrypt')
  async storedSecretsEncrypt(
    @GetUserFromRequest() user: User,
    @Body() body: { apply?: boolean }
  ) {
    this.assertSuperAdmin(user);
    return this._storedSecretsService.moveToEncryptionKey(!!body?.apply);
  }

  private async assertOrganization(organizationId: string) {
    if (!(await this._organizationService.getOrgById(organizationId))) {
      throw new HttpException('Organization not found', 404);
    }
  }

  // Wallet support. Credits are in hundredths (225 = 2.25 credits).
  // Gives credits (a GRANT entry); `unlock` also starts pay-as-you-go.
  // `idempotencyKey` makes a retry return the first entry.
  @Post('/wallet/grant')
  async walletGrant(
    @GetUserFromRequest() user: User,
    @Req() req: Request,
    @Body() body: WalletGrantDto
  ) {
    this.assertSuperAdmin(user);
    await this.assertOrganization(body.organizationId);
    const entry = await this._walletService.grant({
      organizationId: body.organizationId,
      credits: body.credits,
      reason: body.reason,
      actorId: actorIdOf(req, user),
      unlock: !!body.unlock,
      idempotencyKey: body.idempotencyKey,
    });
    return {
      entry,
      balance: await this._walletService.balance(body.organizationId),
    };
  }

  // Corrects the balance either way (an ADJUST entry); may go below zero.
  @Post('/wallet/adjust')
  async walletAdjust(
    @GetUserFromRequest() user: User,
    @Req() req: Request,
    @Body() body: WalletAdjustDto
  ) {
    this.assertSuperAdmin(user);
    await this.assertOrganization(body.organizationId);
    const entry = await this._walletService.adjust({
      organizationId: body.organizationId,
      credits: body.credits,
      reason: body.reason,
      actorId: actorIdOf(req, user),
      idempotencyKey: body.idempotencyKey,
    });
    return {
      entry,
      balance: await this._walletService.balance(body.organizationId),
    };
  }

  // Lifts the hold a refund or dispute put on a wallet. Auto top-up stays
  // off until the workspace turns it back on. Logged as a wallet alert.
  @Post('/wallet/unfreeze')
  async walletUnfreeze(
    @GetUserFromRequest() user: User,
    @Req() req: Request,
    @Body() body: WalletUnfreezeDto
  ) {
    this.assertSuperAdmin(user);
    await this.assertOrganization(body.organizationId);
    const result = await this._walletService.unfreeze(body.organizationId);
    if (!result) {
      throw new HttpException('This organization has no wallet', 404);
    }
    if (result.wasFrozen) {
      await walletAlert(
        `Wallet of org ${body.organizationId} unfrozen by ${actorIdOf(
          req,
          user
        )}: ${body.reason}`
      );
    }
    return {
      organizationId: body.organizationId,
      frozen: false,
      wasFrozen: result.wasFrozen,
      balance: await this._walletService.balance(body.organizationId),
    };
  }

  // Sends the Plus early-bird email, rendered exactly as the real one, to
  // the workspace's admins with "[Preview]" in the subject. The real email
  // stays unsent. Without a live early bird it shows a sample code.
  @Post('/wallet/plus-early-bird-email-preview')
  async walletEarlyBirdEmailPreview(
    @GetUserFromRequest() user: User,
    @Body() body: WalletEarlyBirdPreviewDto
  ) {
    this.assertSuperAdmin(user);
    await this.assertOrganization(body.organizationId);
    try {
      return await this._walletPlus.sendEarlyBirdEmailPreview(
        body.organizationId
      );
    } catch (err) {
      if (err instanceof PlusUnavailableError) {
        throw new HttpException(err.message, 400);
      }
      throw err;
    }
  }

  // Wallet payments in Stripe against top-ups in the ledger over the last
  // `days` days (1 to 90, default 7).
  @Get('/wallet/reconcile')
  async walletReconcile(
    @GetUserFromRequest() user: User,
    @Query('days') days?: string
  ) {
    this.assertSuperAdmin(user);
    if (!walletPaymentsEnabled()) {
      throw new HttpException('Wallet payments are not configured', 503);
    }
    return this._walletBilling.reconcile(Number(days) || 7);
  }

  // Balance, wallet row, Stripe customer and the last 50 entries.
  @Get('/wallet/:organizationId')
  async walletInspect(
    @GetUserFromRequest() user: User,
    @Param('organizationId') organizationId: string
  ) {
    this.assertSuperAdmin(user);
    return this._walletService.inspect(organizationId);
  }
}
