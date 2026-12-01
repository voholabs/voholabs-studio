import {
  PrismaRepository,
  PrismaTransaction,
} from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import {
  termsAcceptance,
  termsAcceptanceLog,
} from '@gitroom/nestjs-libraries/database/prisma/users/terms';
import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { Provider, Role } from '@prisma/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { UserDetailDto } from '@gitroom/nestjs-libraries/dtos/users/user.details.dto';
import { OnboardingDto } from '@gitroom/nestjs-libraries/dtos/users/onboarding.dto';
import { EmailNotificationsDto } from '@gitroom/nestjs-libraries/dtos/users/email-notifications.dto';
import { TutorialProgressDto } from '@gitroom/nestjs-libraries/dtos/users/tutorial-progress.dto';
import { TimezoneDto } from '@gitroom/nestjs-libraries/dtos/users/timezone.dto';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';

@Injectable()
export class UsersRepository {
  constructor(
    private _user: PrismaRepository<'user'>,
    private _activity: PrismaRepository<'userActivityDay'>,
    private _banned: PrismaRepository<'bannedEmail'>,
    private _transaction: PrismaTransaction
  ) {}

  // `day` is a UTC date. A second write for the same person and day is a
  // no-op.
  async markActive(userId: string, day: Date) {
    await this._activity.model.userActivityDay.createMany({
      data: [{ userId, day }],
      skipDuplicates: true,
    });
  }

  async switchUserCredentials(currentUserId: string, targetUserId: string) {
    const current = await this._user.model.user.findUnique({
      where: { id: currentUserId },
    });
    const target = await this._user.model.user.findUnique({
      where: { id: targetUserId },
    });

    if (!current || !target) {
      throw new Error('User not found');
    }

    const currentCredentials = {
      email: current.email,
      password: current.password,
      providerName: current.providerName,
      providerId: current.providerId,
      account: current.account,
      connectedAccount: current.connectedAccount,
      activated: current.activated,
    };
    const targetCredentials = {
      email: target.email,
      password: target.password,
      providerName: target.providerName,
      providerId: target.providerId,
      account: target.account,
      connectedAccount: target.connectedAccount,
      activated: target.activated,
    };

    // (email, providerName) is unique and checked per-statement, so park the
    // current user on a throwaway email first, then fill each freed slot
    await this._transaction.model.$transaction([
      this._user.model.user.update({
        where: { id: current.id },
        data: { email: `switch-${makeId(10)}-${current.email}` },
      }),
      this._user.model.user.update({
        where: { id: target.id },
        data: currentCredentials,
      }),
      this._user.model.user.update({
        where: { id: current.id },
        data: targetCredentials,
      }),
    ]);

    return {
      kept: { id: current.id, email: targetCredentials.email },
      switched: { id: target.id, email: currentCredentials.email },
    };
  }

  getImpersonateUser(name: string) {
    return this._user.model.user.findMany({
      where: {
        deletedAt: null,
        OR: [
          {
            name: {
              contains: name,
            },
          },
          {
            email: {
              contains: name,
            },
          },
          {
            id: {
              contains: name,
            },
          },
        ],
      },
      select: {
        id: true,
        name: true,
        email: true,
      },
      take: 10,
    });
  }

  getUserById(id: string) {
    return this._user.model.user.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    });
  }

  /**
   * The same question as getUserByEmail, without the LOCAL filter.
   *
   * That filter belongs to password login, where finding a Google account by
   * email would be a way in past its provider. It does not belong to "does this
   * address already have an account here", which is a different question and
   * the one provisioning asks. Kept as a separate method so the login path is
   * not widened by accident.
   */
  getUserByEmailAnyProvider(email: string) {
    return this._user.model.user.findFirst({
      where: { email },
    });
  }

  // The account that signs in through one of `providers` for this address,
  // oldest first. Password login reaches it only once its owner set a password
  // through a reset link sent to that address.
  getProviderUserByEmail(email: string, providers: Provider[]) {
    return this._user.model.user.findFirst({
      where: {
        email: {
          equals: email,
          mode: 'insensitive',
        },
        providerName: { in: providers.filter((p) => p !== Provider.LOCAL) },
        deletedAt: null,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  // The address of an account closed for abuse: sign-up and sign-in refuse it.
  // A row starting with `@` (`@example.com`) covers every address at exactly
  // that domain, not its subdomains or its parent domain.
  isEmailBanned(email: string) {
    const at = email.lastIndexOf('@');
    const domain = at < 0 ? '' : `@${email.slice(at + 1).trim()}`;
    return this._banned.model.bannedEmail.findFirst({
      where: {
        OR: [email, domain]
          .filter((value) => value.length > 1)
          .map((value) => ({
            email: { equals: value, mode: 'insensitive' as const },
          })),
      },
      select: { id: true },
    });
  }

  // Banning the same value again keeps the first row and its reason.
  banEmail(email: string, reason?: string) {
    return this._banned.model.bannedEmail.upsert({
      where: { email },
      create: { email, reason: reason || null },
      update: {},
      select: { email: true },
    });
  }

  listBannedEmails() {
    return this._banned.model.bannedEmail.findMany({
      select: { email: true, reason: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  getUserByEmail(email: string) {
    return this._user.model.user.findFirst({
      where: {
        email: {
          equals: email,
          mode: 'insensitive',
        },
        providerName: Provider.LOCAL,
        deletedAt: null,
      },
      include: {
        picture: {
          select: {
            id: true,
            path: true,
          },
        },
      },
    });
  }

  getUserWithActiveSubscriptionByEmail(email: string, excludeUserId: string) {
    return this._user.model.user.findFirst({
      where: {
        email,
        id: { not: excludeUserId },
        deletedAt: null,
        organizations: {
          some: {
            role: Role.SUPERADMIN,
            organization: {
              subscription: { is: { deletedAt: null } },
            },
          },
        },
      },
      select: { id: true, email: true, providerName: true },
    });
  }

  activateUser(id: string) {
    return this._user.model.user.update({
      where: {
        id,
      },
      data: {
        activated: true,
      },
    });
  }

  getUserByProvider(providerId: string, provider: Provider) {
    return this._user.model.user.findFirst({
      where: {
        providerId,
        providerName: provider,
        deletedAt: null,
      },
    });
  }

  async deleteAccount(userId: string) {
    const user = await this._user.model.user.findUnique({
      where: {
        id: userId,
      },
    });

    if (!user || user.deletedAt) {
      return;
    }

    const hash = (value: string) =>
      createHash('md5').update(value).digest('hex');

    // Hash the identifying fields instead of removing the row, the random
    // suffix keeps [email, providerName] unique if the same email is deleted
    // more than once
    return this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        email: `deleted_${hash(user.email.toLowerCase())}_${makeId(5)}`,
        password: null,
        name: user.name ? hash(user.name) : null,
        lastName: user.lastName ? hash(user.lastName) : null,
        providerId: user.providerId ? hash(user.providerId) : null,
        bio: null,
        ip: null,
        agent: null,
        account: null,
        pictureId: null,
        // Signs out every session that was open on the account.
        sessionsRevokedAt: new Date(),
        deletedAt: new Date(),
      },
    });
  }

  // Any provider: a Google account adds a password the same way, through a
  // reset link sent to its address.
  updatePassword(id: string, password: string) {
    return this._user.model.user.update({
      where: {
        id,
      },
      data: {
        password: AuthService.hashPassword(password),
        // A new password signs out every session that was open before it.
        sessionsRevokedAt: new Date(),
      },
    });
  }

  changeAudienceSize(userId: string, audience: number) {
    return this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        audience,
      },
    });
  }

  async getPersonal(userId: string) {
    const user = await this._user.model.user.findUnique({
      where: {
        id: userId,
      },
      select: {
        id: true,
        name: true,
        bio: true,
        picture: {
          select: {
            id: true,
            path: true,
          },
        },
      },
    });

    return user;
  }

  async changePersonal(userId: string, body: UserDetailDto) {
    await this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        name: body.fullname,
        bio: body.bio,
        picture: body.picture
          ? {
              connect: {
                id: body.picture.id,
              },
            }
          : {
              disconnect: true,
            },
      },
    });
  }

  // Only the first finish counts: a second one changes nothing (count 0).
  completeOnboarding(userId: string, body: OnboardingDto) {
    return this._user.model.user.updateMany({
      where: {
        id: userId,
        onboardedAt: null,
      },
      data: {
        attribution: body.attribution || null,
        onboardedAt: new Date(),
      },
    });
  }

  // Stamps the first play, and only ever raises the furthest percent, so a
  // replay from the start or an out-of-order request never lowers it.
  async recordTutorialProgress(userId: string, body: TutorialProgressDto) {
    await this._user.model.user.updateMany({
      where: { id: userId, tutorialStartedAt: null },
      data: { tutorialStartedAt: new Date() },
    });
    await this._user.model.user.updateMany({
      where: {
        id: userId,
        OR: [
          { tutorialWatchedPercent: null },
          { tutorialWatchedPercent: { lt: body.percent } },
        ],
      },
      data: { tutorialWatchedPercent: body.percent },
    });
  }

  acceptTerms(userId: string, ip?: string, userAgent?: string) {
    return this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        ...termsAcceptance(ip),
        ...termsAcceptanceLog('gate', ip, userAgent),
      },
      select: {
        id: true,
      },
    });
  }

  async getEmailNotifications(userId: string) {
    return this._user.model.user.findUnique({
      where: {
        id: userId,
      },
      select: {
        sendSuccessEmails: true,
        sendFailureEmails: true,
        sendStreakEmails: true,
      },
    });
  }

  async updateEmailNotifications(userId: string, body: EmailNotificationsDto) {
    await this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        sendSuccessEmails: body.sendSuccessEmails,
        sendFailureEmails: body.sendFailureEmails,
        sendStreakEmails: body.sendStreakEmails,
      },
    });
  }

  async updateTimezone(userId: string, body: TimezoneDto) {
    await this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        timezoneName: body.timezoneName || null,
      },
      select: {
        id: true,
      },
    });
  }
}
