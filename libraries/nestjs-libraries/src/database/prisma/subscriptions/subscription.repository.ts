import { Injectable } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaTransaction,
} from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import dayjs from 'dayjs';
import { SubscriptionTier } from '@prisma/client';

@Injectable()
export class SubscriptionRepository {
  constructor(
    private readonly _subscription: PrismaRepository<'subscription'>,
    private readonly _organization: PrismaRepository<'organization'>,
    private readonly _user: PrismaRepository<'user'>,
    private readonly _credits: PrismaRepository<'credits'>,
    private _usedCodes: PrismaRepository<'usedCodes'>,
    private _transaction: PrismaTransaction
  ) {}

  getUserAccount(userId: string) {
    return this._user.model.user.findFirst({
      where: {
        id: userId,
      },
      select: {
        account: true,
        connectedAccount: true,
      },
    });
  }

  getCode(code: string) {
    return this._usedCodes.model.usedCodes.findFirst({
      where: {
        code,
      },
    });
  }

  updateAccount(userId: string, account: string) {
    return this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        account,
      },
    });
  }

  // Whitelist an organization: the same Subscription row a paying customer
  // has. `cancelAt: null` is forever, a date is a time limited whitelist (this
  // is also what the free trial writes at signup).
  async setWhitelist(
    organizationId: string,
    cancelAt: Date | null,
    identifier: string
  ) {
    return this._subscription.model.subscription.upsert({
      where: {
        organizationId,
      },
      update: {
        subscriptionTier: 'ULTIMATE',
        totalChannels: 1000000,
        period: 'MONTHLY',
        // Written on update as well as create. Nearly every organization that
        // gets whitelisted already has a row from its free trial, so leaving
        // this out meant a paying customer kept the trial's identifier and
        // went on being counted down as though they were still trialing.
        identifier,
        cancelAt,
        deletedAt: null,
      },
      create: {
        organizationId,
        subscriptionTier: 'ULTIMATE',
        totalChannels: 1000000,
        period: 'MONTHLY',
        identifier,
        cancelAt,
      },
    });
  }

  // Expire rather than soft delete: the queries that read a subscription
  // filter on `deletedAt`, so a deleted row reads as "no subscription", which
  // means unlimited on installs without billing. An expired `cancelAt` is the
  // one state every access check agrees on.
  async removeWhitelist(organizationId: string) {
    return this._subscription.model.subscription.updateMany({
      where: {
        organizationId,
        deletedAt: null,
      },
      data: {
        cancelAt: new Date(),
      },
    });
  }

  // Expires the row only while it is the grant `identifier` names, so a caller
  // that revokes its own grant cannot end a row somebody else wrote.
  revokeByIdentifier(organizationId: string, identifier: string) {
    return this._subscription.model.subscription.updateMany({
      where: {
        organizationId,
        identifier,
        deletedAt: null,
      },
      data: {
        cancelAt: new Date(),
      },
    });
  }

  // One workspace's row, with only what tells its shape.
  getSubscriptionShape(organizationId: string) {
    return this._subscription.model.subscription.findUnique({
      where: {
        organizationId,
      },
      select: {
        subscriptionTier: true,
        cancelAt: true,
        deletedAt: true,
        identifier: true,
      },
    });
  }

  // Every row, with only what tells its shape, for the base window backfill.
  getSubscriptionShapes() {
    return this._subscription.model.subscription.findMany({
      select: {
        organizationId: true,
        subscriptionTier: true,
        cancelAt: true,
        deletedAt: true,
        identifier: true,
      },
    });
  }

  getOrganizationIdsWithoutSubscription() {
    return this._organization.model.organization.findMany({
      where: {
        subscription: {
          is: null,
        },
      },
      select: {
        id: true,
      },
    });
  }

  // The base window: a live row of a legacy tier that ended by `now` and is
  // not driven by `keepIdentifiers` becomes BASE until `until`. Everything
  // else on the row is kept. The conditions are the whole selection, so
  // running it again changes nothing.
  setBaseWindow(
    until: Date,
    now: Date,
    schedulerTiers: string[],
    keepIdentifiers: string[]
  ) {
    return this._subscription.model.subscription.updateMany({
      where: {
        deletedAt: null,
        cancelAt: {
          not: null,
          lte: now,
        },
        subscriptionTier: {
          notIn: schedulerTiers as SubscriptionTier[],
        },
        // `notIn` alone would also leave out rows without an identifier.
        OR: [
          {
            identifier: null,
          },
          {
            identifier: {
              notIn: keepIdentifiers,
            },
          },
        ],
      },
      data: {
        subscriptionTier: 'BASE',
        cancelAt: until,
      },
    });
  }

  // The base plan with no end, everything else on the row kept. Only an
  // existing row is changed, never created, never one driven by
  // `keepIdentifiers`, and only while it is not active (ended or
  // soft-deleted) or already one of `schedulerTiers`: an active row of
  // another tier is left as it is.
  setExempt(
    organizationId: string,
    keepIdentifiers: string[],
    schedulerTiers: string[],
    now: Date
  ) {
    return this._subscription.model.subscription.updateMany({
      where: {
        organizationId,
        AND: [
          {
            OR: [
              {
                identifier: null,
              },
              {
                identifier: {
                  notIn: keepIdentifiers,
                },
              },
            ],
          },
          {
            OR: [
              {
                subscriptionTier: {
                  in: schedulerTiers as SubscriptionTier[],
                },
              },
              {
                deletedAt: {
                  not: null,
                },
              },
              {
                cancelAt: {
                  lte: now,
                },
              },
            ],
          },
        ],
      },
      data: {
        subscriptionTier: 'BASE',
        cancelAt: null,
        deletedAt: null,
      },
    });
  }

  getSubscriptionByOrganizationId(organizationId: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        organizationId,
        deletedAt: null,
      },
    });
  }

  updateConnectedStatus(account: string, accountCharges: boolean) {
    return this._user.model.user.updateMany({
      where: {
        account,
      },
      data: {
        connectedAccount: accountCharges,
      },
    });
  }

  getCustomerIdByOrgId(organizationId: string) {
    return this._organization.model.organization.findFirst({
      where: {
        id: organizationId,
      },
      select: {
        paymentId: true,
      },
    });
  }

  checkSubscription(organizationId: string, subscriptionId: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        organizationId,
        identifier: subscriptionId,
        deletedAt: null,
      },
    });
  }

  deleteSubscriptionByCustomerId(customerId: string, provider: string) {
    return this._subscription.model.subscription.deleteMany({
      where: {
        provider,
        organization: {
          paymentId: customerId,
        },
      },
    });
  }

  deleteSubscriptionByOrgId(organizationId: string, provider: string) {
    return this._subscription.model.subscription.deleteMany({
      where: {
        organizationId,
        provider,
      },
    });
  }

  updateCustomerId(organizationId: string, customerId: string) {
    return this._organization.model.organization.update({
      where: {
        id: organizationId,
      },
      data: {
        paymentId: customerId,
      },
    });
  }

  updateCancelAt(organizationId: string, cancelAt: number | null) {
    return this._subscription.model.subscription.updateMany({
      where: {
        organizationId,
        deletedAt: null,
      },
      data: {
        cancelAt: cancelAt ? new Date(cancelAt * 1000) : null,
      },
    });
  }

  async getSubscriptionByOrgId(orgId: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        organizationId: orgId,
      },
    });
  }

  async getSubscriptionByCustomerId(customerId: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        organization: {
          paymentId: customerId,
        },
      },
    });
  }

  async getOrganizationByCustomerId(customerId: string) {
    return this._organization.model.organization.findFirst({
      where: {
        paymentId: customerId,
      },
    });
  }

  async createOrUpdateSubscription(
    provider: string,
    isTrailing: boolean,
    identifier: string,
    customerId: string,
    totalChannels: number,
    billing: 'STANDARD' | 'TEAM' | 'PRO' | 'ULTIMATE',
    period: 'MONTHLY' | 'YEARLY',
    cancelAt: number | null,
    code?: string,
    org?: { id: string }
  ) {
    const findOrg =
      org || (await this.getOrganizationByCustomerId(customerId))!;

    if (!findOrg) {
      return;
    }

    await this._subscription.model.subscription.upsert({
      where: {
        organizationId: findOrg.id,
        ...(!code && customerId
          ? {
              organization: {
                paymentId: customerId,
              },
            }
          : {}),
      },
      update: {
        subscriptionTier: billing,
        provider,
        totalChannels,
        period,
        identifier,
        isLifetime: !!code,
        cancelAt: cancelAt ? new Date(cancelAt * 1000) : null,
        deletedAt: null,
      },
      create: {
        organizationId: findOrg.id,
        subscriptionTier: billing,
        provider,
        isLifetime: !!code,
        totalChannels,
        period,
        cancelAt: cancelAt ? new Date(cancelAt * 1000) : null,
        identifier,
        deletedAt: null,
      },
    });

    await this._organization.model.organization.update({
      where: {
        id: findOrg.id,
      },
      data: {
        isTrailing,
        allowTrial: false,
      },
    });

    if (code) {
      await this._usedCodes.model.usedCodes.create({
        data: {
          code,
          orgId: findOrg.id,
        },
      });
    }
  }

  getSubscriptionByIdentifier(identifier: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        identifier,
        deletedAt: null,
      },
      include: {
        organization: true,
      },
    });
  }

  getSubscription(organizationId: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        organizationId,
        deletedAt: null,
      },
    });
  }

  async getCreditsFrom(
    organizationId: string,
    from: dayjs.Dayjs,
    type = 'ai_images'
  ) {
    const load = await this._credits.model.credits.groupBy({
      by: ['organizationId'],
      where: {
        organizationId,
        type,
        createdAt: {
          gte: from.toDate(),
        },
      },
      _sum: {
        credits: true,
      },
    });

    return load?.[0]?._sum?.credits || 0;
  }

  // Requests at the same moment would all see the same sum and all get a
  // credit, so the update takes the row of the organization first: the next
  // request waits on it until this one commits and then counts its credit too
  reserveCredit(
    organizationId: string,
    type: string,
    limit?: { from: dayjs.Dayjs; max: number }
  ) {
    const data = {
      organizationId,
      credits: 1,
      type,
    };

    if (!limit) {
      return this._credits.model.credits.create({
        data,
        select: { id: true },
      });
    }

    return this._transaction.model.$transaction(async (tx) => {
      await tx.organization.update({
        where: { id: organizationId },
        data: { updatedAt: new Date() },
        select: { id: true },
      });

      const used = await tx.credits.groupBy({
        by: ['organizationId'],
        where: {
          organizationId,
          type,
          createdAt: {
            gte: limit.from.toDate(),
          },
        },
        _sum: {
          credits: true,
        },
      });

      if ((used?.[0]?._sum?.credits || 0) >= limit.max) {
        return null;
      }

      return tx.credits.create({
        data,
        select: { id: true },
      });
    });
  }

  // The caller picks the id, so charging the same work twice is one row
  chargeCredits(
    id: string,
    organizationId: string,
    type: string,
    credits: number
  ) {
    return this._credits.model.credits.upsert({
      where: {
        id,
      },
      create: {
        id,
        organizationId,
        credits,
        type,
      },
      update: {},
      select: {
        id: true,
      },
    });
  }

  refundCredits(organizationId: string, id: string) {
    return this._credits.model.credits.deleteMany({
      where: {
        id,
        organizationId,
      },
    });
  }

  // A grant is a negative usage row, so past usage rows stay untouched
  grantCredits(
    organizationId: string,
    grants: { type: string; credits: number }[]
  ) {
    return this._credits.model.credits.createMany({
      data: grants.map((grant) => ({
        organizationId,
        type: grant.type,
        credits: -grant.credits,
      })),
    });
  }

  async getGrantedCreditsFrom(
    organizationId: string,
    from: dayjs.Dayjs,
    type: string
  ) {
    const load = await this._credits.model.credits.aggregate({
      where: {
        organizationId,
        type,
        credits: {
          lt: 0,
        },
        createdAt: {
          gte: from.toDate(),
        },
      },
      _sum: {
        credits: true,
      },
    });

    return -(load?._sum?.credits || 0);
  }

  deleteCreditsFrom(organizationId: string, from: dayjs.Dayjs, type: string) {
    return this._credits.model.credits.deleteMany({
      where: {
        organizationId,
        type,
        createdAt: {
          gte: from.toDate(),
        },
      },
    });
  }

  setCustomerId(orgId: string, customerId: string) {
    return this._organization.model.organization.update({
      where: {
        id: orgId,
      },
      data: {
        paymentId: customerId,
      },
    });
  }
}
