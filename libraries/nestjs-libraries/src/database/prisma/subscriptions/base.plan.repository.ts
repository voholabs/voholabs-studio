import { Injectable } from '@nestjs/common';
import { Period, SubscriptionTier } from '@prisma/client';
import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';

const isUniqueViolation = (err: unknown) =>
  (err as { code?: string })?.code === 'P2002';

// What the base plan reads of a workspace: its Stripe customer for the plan,
// its subscription row and the Plus fields of its wallet (the same fields the
// access gate reads).
const PLAN_ORGANIZATION_SELECT = {
  id: true,
  baseCustomerId: true,
  subscription: {
    select: {
      subscriptionTier: true,
      totalChannels: true,
      provider: true,
      identifier: true,
      cancelAt: true,
      deletedAt: true,
      period: true,
    },
  },
  wallet: {
    select: {
      plusSubscriptionId: true,
      plusStatus: true,
      plusPeriodEnd: true,
      frozenAt: true,
    },
  },
} as const;

export interface BasePlanRowData {
  subscriptionTier: SubscriptionTier;
  totalChannels: number;
  period: Period;
  provider: string;
  identifier: string;
  cancelAt: Date;
}

@Injectable()
export class BasePlanRepository {
  constructor(
    private readonly _organization: PrismaRepository<'organization'>,
    private readonly _subscription: PrismaRepository<'subscription'>,
    private readonly _card: PrismaRepository<'subscriptionCard'>
  ) {}

  organization(organizationId: string) {
    return this._organization.model.organization.findUnique({
      where: { id: organizationId },
      select: PLAN_ORGANIZATION_SELECT,
    });
  }

  // The workspace a base plan Stripe customer belongs to.
  organizationByCustomer(customerId: string) {
    return this._organization.model.organization.findUnique({
      where: { baseCustomerId: customerId },
      select: PLAN_ORGANIZATION_SELECT,
    });
  }

  // Keeps the workspace's base plan customer, only when it has none yet.
  // True when this call stored it.
  async setCustomer(organizationId: string, customerId: string) {
    const { count } = await this._organization.model.organization.updateMany({
      where: { id: organizationId, baseCustomerId: null },
      data: { baseCustomerId: customerId },
    });
    return count > 0;
  }

  // Writes the row a base plan Stripe subscription drives.
  writeSubscription(organizationId: string, data: BasePlanRowData) {
    return this._subscription.model.subscription.upsert({
      where: { organizationId },
      create: { organizationId, ...data },
      update: { ...data, deletedAt: null },
      select: { id: true },
    });
  }

  // The workspace that has claimed a card, if any.
  async cardOwner(fingerprint: string) {
    return (
      await this._card.model.subscriptionCard.findUnique({
        where: { fingerprint },
        select: { organizationId: true },
      })
    )?.organizationId;
  }

  // Claims a card (by its Stripe fingerprint) for a workspace. 'ok' when it
  // is new or already this workspace's, 'taken' when another workspace has
  // it. The unique fingerprint makes the claim atomic: a lost race reads the
  // winner.
  async claimCard(
    fingerprint: string,
    organizationId: string
  ): Promise<'ok' | 'taken'> {
    const owner = () => this.cardOwner(fingerprint);
    const existing = await owner();
    if (existing) {
      return existing === organizationId ? 'ok' : 'taken';
    }
    try {
      await this._card.model.subscriptionCard.create({
        data: { fingerprint, organizationId },
        select: { id: true },
      });
      return 'ok';
    } catch (err) {
      if (!isUniqueViolation(err)) {
        throw err;
      }
      return (await owner()) === organizationId ? 'ok' : 'taken';
    }
  }

  // The card fingerprints a workspace has claimed.
  async cardsOf(organizationId: string) {
    return (
      await this._card.model.subscriptionCard.findMany({
        where: { organizationId },
        select: { fingerprint: true },
      })
    ).map((c) => c.fingerprint);
  }

  // Gives up every card a workspace has claimed. Returns how many.
  async releaseCards(organizationId: string) {
    const { count } = await this._card.model.subscriptionCard.deleteMany({
      where: { organizationId },
    });
    return count;
  }
}
