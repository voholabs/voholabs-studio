import {
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Post,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Organization, User } from '@prisma/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import {
  BasePlanExistsError,
  BasePlanService,
  BasePlanUnavailableError,
  refusalMessage,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/base.plan.service';
import { walletPaymentsEnabled } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.billing.service';
import { paywallPath } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';
import { BasePlanCheckoutDto } from '@gitroom/nestjs-libraries/dtos/billing/base.plan.dto';

type OrgWithRole = Organization & { users?: { role?: string }[] };

// Only an organization's admins move money.
const assertAdmin = (org: OrgWithRole) => {
  const role = org.users?.[0]?.role;
  if (role !== 'ADMIN' && role !== 'SUPERADMIN') {
    throw new HttpException('Only an admin of this workspace can do this', 403);
  }
};

// The signed-in user as the plan reads them. The auth middleware puts the user
// row it read from the database on the request, so the flag is never the
// client's.
const viewerOf = (user?: User) => ({ superAdmin: !!user?.isSuperAdmin });

// The base plan: the app itself, paid through Stripe. These routes stay open
// to a workspace without a plan (paywallOpenPrefixes), so it can pay.
@ApiTags('Base plan')
@Controller('/base-plan')
export class BasePlanController {
  constructor(private _basePlan: BasePlanService) {}

  // The workspace's plan, the offer and the subscription on record.
  @Get('/')
  plan(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User) {
    return this._basePlan.plan(org.id, viewerOf(user));
  }

  // Stripe Checkout for the base plan, monthly or yearly, with the trial
  // when the workspace may have it. Stripe returns to
  // /trial-ended?base=success&session_id=... or /trial-ended?base=cancelled.
  @Post('/checkout')
  async checkout(
    @GetOrgFromRequest() org: OrgWithRole,
    @GetUserFromRequest() user: User,
    @Body() body: BasePlanCheckoutDto
  ) {
    assertAdmin(org);
    try {
      return await this._basePlan.createCheckout({
        organizationId: org.id,
        email: user.email,
        name: org.name,
        interval: body.interval,
        returnUrl: `${process.env.FRONTEND_URL}${paywallPath}`,
      });
    } catch (err) {
      // A subscription that has not ended is a conflict; any other refusal
      // (no offer, a plan that already includes Studio) or a Stripe error is
      // a message to show.
      throw new HttpException(
        (err as Error).message,
        err instanceof BasePlanExistsError ? 409 : 400
      );
    }
  }

  // The browser is back from Checkout: record the subscription now (the
  // webhook may not have arrived yet). `refused` (and its `message`) says the
  // card rule turned the subscription down.
  @Get('/checkout/:sessionId')
  async checkoutReturn(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('sessionId') sessionId: string
  ) {
    if (!walletPaymentsEnabled()) {
      throw new HttpException('The plan is not available yet', 503);
    }
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId || '')) {
      throw new HttpException('Unknown checkout session', 404);
    }
    let result: Awaited<ReturnType<BasePlanService['confirmCheckout']>>;
    try {
      result = await this._basePlan.confirmCheckout(org.id, sessionId);
    } catch (err) {
      if ((err as { type?: string })?.type === 'StripeInvalidRequestError') {
        throw new HttpException('Unknown checkout session', 404);
      }
      throw err;
    }
    if (!result.found) {
      throw new HttpException('Unknown checkout session', 404);
    }
    const plan = await this._basePlan.plan(org.id, viewerOf(user));
    const refused = result.refused || plan.refused;
    const message = refusalMessage(refused);
    return { ...plan, refused, ...(message ? { message } : {}) };
  }

  // The Stripe billing portal, to update the card that pays for the plan.
  @Post('/portal')
  async portal(@GetOrgFromRequest() org: OrgWithRole) {
    assertAdmin(org);
    if (!walletPaymentsEnabled()) {
      throw new HttpException('The plan is not available yet', 503);
    }
    try {
      return await this._basePlan.billingPortal(org.id);
    } catch (err) {
      throw new HttpException((err as Error).message, 400);
    }
  }

  // The plan ends at the end of the trial or the paid span; access stays
  // until then. A free window's subscription ends at once, and the workspace
  // waits for a card again.
  @Post('/cancel')
  cancel(@GetOrgFromRequest() org: OrgWithRole, @GetUserFromRequest() user: User) {
    return this.setCancelled(org, user, true);
  }

  // Keeps the plan going after a cancel, before it ends.
  @Post('/resume')
  resume(@GetOrgFromRequest() org: OrgWithRole, @GetUserFromRequest() user: User) {
    return this.setCancelled(org, user, false);
  }

  private async setCancelled(org: OrgWithRole, user: User, cancelled: boolean) {
    assertAdmin(org);
    try {
      await this._basePlan.setCancelled(org.id, cancelled);
    } catch (err) {
      if (err instanceof BasePlanUnavailableError) {
        throw new HttpException(err.message, 400);
      }
      throw err;
    }
    return this._basePlan.plan(org.id, viewerOf(user));
  }
}
