import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { ENCRYPTED_SECRET_PREFIX } from '@gitroom/helpers/auth/auth.service';
import dayjs from 'dayjs';
import { Integration, Prisma } from '@prisma/client';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { IntegrationTimeDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.time.dto';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { PlugDto } from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';
import { IntegrationPictureService } from '@gitroom/nestjs-libraries/integrations/integration.picture.service';

@Injectable()
export class IntegrationRepository {
  private storage = UploadFactory.createStorage();
  constructor(
    private _integration: PrismaRepository<'integration'>,
    private _posts: PrismaRepository<'post'>,
    private _plugs: PrismaRepository<'plugs'>,
    private _exisingPlugData: PrismaRepository<'exisingPlugData'>,
    private _customers: PrismaRepository<'customer'>,
    private _mentions: PrismaRepository<'mentions'>,
    private _organization: PrismaRepository<'organization'>
  ) {}

  // Just enough of an organization to tell its plan.
  organizationSubscription(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: { id: orgId },
      select: { subscription: true },
    });
  }

  getMentions(platform: string, q: string) {
    return this._mentions.model.mentions.findMany({
      where: {
        platform,
        OR: [
          {
            name: {
              contains: q,
              mode: 'insensitive',
            },
          },
          {
            username: {
              contains: q,
              mode: 'insensitive',
            },
          },
        ],
      },
      orderBy: {
        name: 'asc',
      },
      take: 100,
      select: {
        name: true,
        username: true,
        image: true,
      },
    });
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    if (mentions.length === 0) {
      return [] as any[];
    }
    return this._mentions.model.mentions.createMany({
      data: mentions.map((mention) => ({
        platform,
        name: mention.name,
        username: mention.username,
        image: mention.image,
      })),
      skipDuplicates: true,
    });
  }

  async checkPreviousConnections(org: string, id: string) {
    // Deleted accounts keep their integrations with an md5 hashed
    // rootInternalId, so match both the raw id and its hash to still catch
    // channels that were connected by a deleted account.
    const findIt = await this._integration.model.integration.findMany({
      where: {
        rootInternalId: {
          in: [id, createHash('md5').update(id).digest('hex')],
        },
      },
      select: {
        organizationId: true,
        id: true,
      },
    });

    if (findIt.some((f) => f.organizationId === org)) {
      return false;
    }

    return findIt.length > 0;
  }

  updateProviderSettings(org: string, id: string, settings: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        additionalSettings: settings,
      },
    });
  }

  updateCustomName(org: string, id: string, name: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        customName: name.trim() || null,
      },
    });
  }

  async setTimes(org: string, id: string, times: IntegrationTimeDto) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        postingTimes: JSON.stringify(times.time),
      },
    });
  }

  // The post a channel published as this network post id (its content, for
  // messages about it).
  postByReleaseId(orgId: string, integrationId: string, releaseId: string) {
    return this._posts.model.post.findFirst({
      where: {
        organizationId: orgId,
        integrationId,
        releaseId,
      },
      select: { id: true, content: true },
    });
  }

  getPlug(plugId: string) {
    return this._plugs.model.plugs.findFirst({
      where: {
        id: plugId,
      },
      include: {
        integration: true,
      },
    });
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        integrationId,
        organizationId: orgId,
        activated: true,
      },
      include: {
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
          },
        },
      },
    });
  }

  // `read` is the channel as it was when the page was picked: the page lookup
  // runs in between, and a channel that became another one meanwhile (another
  // provider, another id) must not get the picked page and its token
  async updateIntegration(
    id: string,
    params: Partial<Integration>,
    read: Pick<Integration, 'providerIdentifier' | 'internalId'>
  ) {
    if (
      params.picture &&
      (params.picture.indexOf(process.env.CLOUDFLARE_BUCKET_URL!) === -1 ||
        params.picture.indexOf(process.env.FRONTEND_URL!) === -1)
    ) {
      // like a connect: a picture that can't be stored never fails the save,
      // the channel keeps the picture it has
      params.picture = await this.storage
        .uploadSimple(params.picture)
        .catch((err) => {
          console.log('Failed to upload profile picture:', params.picture, err);
          return undefined;
        });
    }

    const stillPicked = {
      id,
      providerIdentifier: read.providerIdentifier,
      internalId: read.internalId,
    };

    const picked = await this._integration.model.integration.findFirst({
      where: stillPicked,
      select: {
        providerIdentifier: true,
        rootInternalId: true,
        refreshToken: true,
        tokenExpiration: true,
        scopes: true,
      },
    });

    if (!picked) {
      return null;
    }

    // Only a channel of the same provider is taken over. Another provider's
    // row with this id (whose id can be anything its server answers) would
    // keep its provider and get this login's tokens and identity; it is left
    // alone, and the update below then fails on the unique id instead.
    const existing = await this._integration.model.integration.findFirst({
      where: {
        organizationId: params.organizationId!,
        internalId: params.internalId,
        providerIdentifier: picked.providerIdentifier,
      },
    });

    // The page was picked through a fresh login: the row that keeps living
    // must also take that login's identity and refresh token, otherwise the
    // next refresh runs as the old identity and cannot find the page.
    const fresh = existing ? picked : null;

    if (existing) {
      const { count } = await this._integration.model.integration.updateMany({
        where: stillPicked,
        data: {
          internalId: `deleted_${params.internalId}_${makeId(10)}`,
          deletedAt: new Date(),
          // A deleted row keeps no credentials, see deleteChannel.
          token: '',
          refreshToken: null,
          tokenExpiration: null,
        },
      });

      if (!count) {
        return null;
      }

      await this._posts.model.post.updateMany({
        where: {
          integrationId: id,
        },
        data: {
          deletedAt: new Date(),
        },
      });
    }

    const { count } = await this._integration.model.integration.updateMany({
      where: existing
        ? { id: existing.id, providerIdentifier: picked.providerIdentifier }
        : stillPicked,
      data: {
        ...params,
        ...(fresh?.rootInternalId
          ? { rootInternalId: fresh.rootInternalId }
          : {}),
        // copied the way it is stored, and with the root even when empty: the
        // previous login's refresh token must not stay under the new root
        ...(fresh?.refreshToken || fresh?.rootInternalId
          ? { refreshToken: fresh.refreshToken }
          : {}),
        ...(fresh?.tokenExpiration
          ? { tokenExpiration: fresh.tokenExpiration }
          : {}),
        // the permissions of the login that picked the page
        ...(fresh?.scopes ? { scopes: fresh.scopes } : {}),
        disabled: false,
        deletedAt: null,
        refreshNeeded: false,
      },
    });

    return count ? { id: existing ? existing.id : id } : null;
  }

  // only a channel that still has none saved: a reconnect in the meantime
  // saved the newer ones
  fillScopes(org: string, id: string, scopes: string[]) {
    return this._integration.model.integration.updateMany({
      where: {
        id,
        organizationId: org,
        scopes: null,
        deletedAt: null,
      },
      data: {
        scopes: JSON.stringify(scopes),
      },
    });
  }

  // the permissions granted at connect, as the platform reported them
  saveScopes(org: string, id: string, scopes: string[]) {
    return this._integration.model.integration.updateMany({
      where: {
        id,
        organizationId: org,
      },
      data: {
        scopes: JSON.stringify(scopes),
      },
    });
  }

  disconnectChannel(org: string, id: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        refreshNeeded: true,
      },
    });
  }

  getIntegrationByInternalId(org: string, internalId: string) {
    return this._integration.model.integration.findFirst({
      where: {
        organizationId: org,
        internalId,
        deletedAt: null,
      },
    });
  }

  // Moves a channel to another provider in place (MIGRATE_PROVIDERS): only the
  // provider and the app-scoped ids change, so the integration id - and with it
  // scheduled posts, settings and customers - survives the migration. The
  // follow-up createOrUpdateIntegration upsert matches the new internalId and
  // stores the fresh tokens.
  async migrateIntegration(
    org: string,
    id: string,
    internalId: string,
    providerIdentifier: string,
    rootInternalId: string
  ) {
    // A soft-deleted channel can still hold the target internalId
    // (deleteChannel keeps it): rename it out of the way like updateIntegration
    // does, otherwise the organizationId_internalId unique constraint rejects
    // the migration. Live channels are rejected by the service before this.
    const existing = await this._integration.model.integration.findUnique({
      where: {
        organizationId_internalId: {
          organizationId: org,
          internalId,
        },
      },
    });

    if (existing && existing.deletedAt) {
      await this._integration.model.integration.update({
        where: {
          id: existing.id,
        },
        data: {
          internalId: `deleted_${internalId}_${makeId(10)}`,
        },
      });
    }

    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        internalId,
        providerIdentifier,
        rootInternalId,
      },
    });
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
    pictureSource: string | undefined,
    type: 'article' | 'social',
    internalId: string,
    provider: string,
    token: string,
    refreshToken = '',
    expiresIn = 999999999,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string,
    rootInternalId?: string,
    expectedRootInternalId?: string | null
  ) {
    const postTimes = timezone
      ? {
          postingTimes: JSON.stringify([
            { time: 560 - timezone },
            { time: 850 - timezone },
            { time: 1140 - timezone },
          ]),
        }
      : {};

    // A connect that lands on another provider's channel with the same id
    // replaces it: it starts from its own id as root, and keeps no refresh
    // token of the previous provider's login
    const previous =
      expectedRootInternalId === undefined
        ? await this._integration.model.integration.findUnique({
            where: {
              organizationId_internalId: { organizationId: org, internalId },
            },
            select: { providerIdentifier: true, rootInternalId: true },
          })
        : null;
    const providerChanges =
      !!previous && previous.providerIdentifier !== provider;
    const movesTo =
      rootInternalId || (providerChanges ? internalId : undefined);
    const rootChanges =
      !!previous && !!movesTo && previous.rootInternalId !== movesTo;

    const update: Prisma.IntegrationUncheckedUpdateInput = {
      ...(additionalSettings
        ? { additionalSettings: JSON.stringify(additionalSettings) }
        : {}),
      ...(customInstanceDetails ? { customInstanceDetails } : {}),
      type: type as any,
      ...(!refresh
        ? {
            inBetweenSteps: isBetweenSteps,
          }
        : {}),
      ...(pictureSource ? { pictureSource } : {}),
      // Reconnecting matches the row by internalId, so a channel connected
      // before the platform reported a different name kept the old one
      // forever while its picture and profile moved on. A token refresh
      // passes the stored name straight back, so this only takes effect when
      // someone actually reconnects the channel.
      name,
      profile: username,
      providerIdentifier: provider,
      token,
      // never wipe a stored refresh token with an empty one, unless the
      // channel moves to another login: the previous login's refresh token
      // would keep renewing its tokens under the new login's root
      ...(refreshToken || rootChanges || providerChanges
        ? { refreshToken }
        : {}),
      ...(expiresIn
        ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
        : {}),
      internalId,
      organizationId: org,
      deletedAt: null,
      refreshNeeded: false,
      // a reconnect can be done with another login: the channel moves to
      // it, otherwise the oneTimeToken copy below would hand the new
      // tokens to every channel of the previous login, in any organization
      ...(movesTo ? { rootInternalId: movesTo } : {}),
    };

    const copyToSameLogin = async (
      rootId: string | null,
      except: Prisma.IntegrationWhereInput
    ) => {
      // a channel without a root doesn't say which login it is, falling back
      // to its own id would match other logins' channels that use it as root
      if (!rootId) {
        return;
      }

      await this._integration.model.integration.updateMany({
        where: {
          NOT: except,
          rootInternalId: rootId,
          // only the same provider's ids come from the same login: another
          // provider's id can be anything its server answers, and would get
          // these tokens just by matching the string
          providerIdentifier: provider,
          // a deleted channel must not keep receiving the login's tokens
          deletedAt: null,
        },
        data: {
          token,
          refreshToken,
          refreshNeeded: false,
          ...(expiresIn
            ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
            : {}),
        },
      });
    };

    // A token renewal is only stored while the channel still has the root it
    // was read with. A reconnect in between moved it to another login, whose
    // tokens must not be overwritten, nor copied over with the previous ones.
    // A renewal never brings a deleted channel back.
    if (expectedRootInternalId !== undefined) {
      const { count } = await this._integration.model.integration.updateMany({
        where: {
          organizationId: org,
          internalId,
          rootInternalId: expectedRootInternalId,
          deletedAt: null,
        },
        data: update,
      });

      if (count && oneTimeToken) {
        await copyToSameLogin(expectedRootInternalId, {
          organizationId: org,
          internalId,
        });
      }

      return this._integration.model.integration.findFirst({
        where: { organizationId: org, internalId },
      });
    }

    const upsert = await this._integration.model.integration.upsert({
      where: {
        organizationId_internalId: {
          internalId,
          organizationId: org,
        },
      },
      create: {
        type: type as any,
        name,
        providerIdentifier: provider,
        token,
        profile: username,
        ...(pictureSource ? { pictureSource } : {}),
        inBetweenSteps: isBetweenSteps,
        refreshToken,
        ...(expiresIn
          ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
          : {}),
        internalId,
        ...postTimes,
        organizationId: org,
        refreshNeeded: false,
        // a reconnect of a channel the org doesn't have yet belongs to the
        // login, never to the page id that other organizations may share
        rootInternalId: rootInternalId || internalId,
        ...(customInstanceDetails ? { customInstanceDetails } : {}),
        additionalSettings: additionalSettings
          ? JSON.stringify(additionalSettings)
          : '[]',
      },
      update,
    });

    // `picture` is our own proxy URL, not the asset. It can only be built once
    // the row exists (the id is generated by the upsert), and it never changes
    // afterwards - which is the point: every consumer stores a URL that cannot
    // rot, while the image behind it is re-resolved from the network.
    const proxyUrl = IntegrationPictureService.proxyUrl(upsert.id);
    if (upsert.picture !== proxyUrl) {
      await this._integration.model.integration.update({
        where: { id: upsert.id },
        data: { picture: proxyUrl },
      });
      upsert.picture = proxyUrl;
    }

    if (oneTimeToken) {
      // the root of the row just written: reading it back in a second query
      // could see a root a concurrent reconnect moved in between
      await copyToSameLogin(upsert.rootInternalId, {
        id: upsert.id,
      });
    }

    return upsert;
  }

  needsToBeRefreshed() {
    return this._integration.model.integration.findMany({
      where: {
        tokenExpiration: {
          lte: dayjs().add(1, 'day').toDate(),
        },
        inBetweenSteps: false,
        deletedAt: null,
        refreshNeeded: false,
      },
    });
  }

  async setBetweenRefreshSteps(id: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
      },
      data: {
        inBetweenSteps: true,
      },
    });
  }
  // Only the attempt that flips the flag reports it, so parallel failed
  // refreshes of an already flagged channel do not notify again
  async refreshNeeded(org: string, id: string) {
    const { count } = await this._integration.model.integration.updateMany({
      where: {
        id,
        organizationId: org,
        refreshNeeded: false,
      },
      data: {
        refreshNeeded: true,
      },
    });

    return count === 1;
  }

  // Channels whose avatar is a copy in the bucket rather than the proxy URL.
  // Only the picture columns are read.
  bucketPictureChannels() {
    return this._integration.model.integration.findMany({
      where: {
        deletedAt: null,
        picture: { startsWith: `${process.env.CLOUDFLARE_BUCKET_URL}/` },
      },
      select: {
        id: true,
        providerIdentifier: true,
        picture: true,
      },
    });
  }

  // Channels whose token or refresh token is still plain text because it was
  // stored before tokens were encrypted. Deleted channels are included, as
  // older ones still hold their token.
  plainTokenChannels() {
    return this._integration.model.integration.findMany({
      where: {
        OR: [
          {
            token: { not: '' },
            NOT: { token: { startsWith: ENCRYPTED_SECRET_PREFIX } },
          },
          {
            refreshToken: { not: '' },
            NOT: { refreshToken: { startsWith: ENCRYPTED_SECRET_PREFIX } },
          },
        ],
      },
      select: {
        id: true,
        providerIdentifier: true,
        token: true,
        refreshToken: true,
      },
    });
  }

  // Writing the tokens back is what encrypts them (see PrismaService). Only
  // while the row still holds these exact values, so a token refreshed in the
  // meantime is never overwritten with the old one. Returns how many rows.
  async rewriteTokens(id: string, token: string, refreshToken: string | null) {
    const { count } = await this._integration.model.integration.updateMany({
      where: { id, token, refreshToken },
      data: { token, refreshToken },
    });
    return count;
  }

  updatePicture(id: string, picture: string, pictureSource: string) {
    return this._integration.model.integration.update({
      where: { id },
      data: { picture, pictureSource },
      select: { id: true },
    });
  }

  // `url` here is what the network returned after we pushed a new avatar to it,
  // so it belongs in pictureSource like any other network URL. `picture` stays
  // the proxy URL - it is not the image, and it never changes.
  updateNameAndUrl(id: string, name: string, url: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
      },
      data: {
        ...(name ? { name } : {}),
        ...(url ? { pictureSource: url } : {}),
      },
    });
  }

  getIntegrationById(org: string, id: string) {
    return this._integration.model.integration.findFirst({
      where: {
        organizationId: org,
        id,
      },
    });
  }

  async getIntegrationForOrder(
    id: string,
    order: string,
    user: string,
    org: string
  ) {
    const integration = await this._posts.model.post.findFirst({
      where: {
        integrationId: id,
        submittedForOrder: {
          id: order,
          messageGroup: {
            OR: [
              { sellerId: user },
              { buyerId: user },
              { buyerOrganizationId: org },
            ],
          },
        },
      },
      select: {
        integration: {
          select: {
            id: true,
            name: true,
            picture: true,
            inBetweenSteps: true,
            providerIdentifier: true,
          },
        },
      },
    });

    return integration?.integration;
  }

  async updateOnCustomerName(org: string, id: string, name: string) {
    const customer = !name
      ? undefined
      : (await this._customers.model.customer.findFirst({
          where: {
            orgId: org,
            name,
          },
        })) ||
        (await this._customers.model.customer.create({
          data: {
            name,
            orgId: org,
          },
        }));

    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        customer: !customer
          ? { disconnect: true }
          : {
              connect: {
                id: customer.id,
              },
            },
      },
    });
  }

  updateIntegrationGroup(org: string, id: string, group: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: !group
        ? {
            customer: {
              disconnect: true,
            },
          }
        : {
            customer: {
              connect: {
                id: group,
              },
            },
          },
    });
  }

  getCustomerById(orgId: string, id: string) {
    return this._customers.model.customer.findFirst({
      where: {
        id,
        orgId,
        deletedAt: null,
      },
    });
  }

  getCustomerByName(orgId: string, name: string) {
    return this._customers.model.customer.findFirst({
      where: {
        orgId,
        name,
        deletedAt: null,
      },
    });
  }

  updateCustomerName(orgId: string, id: string, name: string) {
    return this._customers.model.customer.update({
      where: {
        id,
        orgId,
      },
      data: {
        name,
      },
    });
  }

  customers(orgId: string) {
    return this._customers.model.customer.findMany({
      where: {
        orgId,
        deletedAt: null,
      },
    });
  }

  // Without the tokens: nothing that lists the channels uses them, and a list
  // that never decrypts can never fail on a token (it is also read while a
  // payment webhook changes a subscription)
  getIntegrationsList(org: string) {
    return this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
      },
      omit: {
        token: true,
        refreshToken: true,
      },
      include: {
        customer: true,
      },
    });
  }

  private async latestPostsFor(
    org: string,
    state: 'PUBLISHED' | 'ERROR',
    field: 'publishDate' | 'updatedAt',
    options: { topLevelOnly: boolean; includeDeleted: boolean },
    groups: { integrationId: string; date: Date | null }[]
  ) {
    const matches = groups.filter((group) => group.date);

    if (!matches.length) {
      return [];
    }

    return this._posts.model.post.findMany({
      where: {
        organizationId: org,
        state,
        ...(options.includeDeleted ? {} : { deletedAt: null }),
        ...(options.topLevelOnly ? { parentPostId: null } : {}),
        OR: matches.map(
          (group) =>
            ({
              integrationId: group.integrationId,
              [field]: group.date,
            } as Prisma.PostWhereInput)
        ),
      },
      orderBy: {
        id: 'asc',
      },
      select: {
        id: true,
        integrationId: true,
        publishDate: true,
        updatedAt: true,
        releaseURL: true,
        error: true,
      },
    });
  }

  private firstPerIntegration<T extends { integrationId: string }>(posts: T[]) {
    const byIntegration = new Map<string, T>();

    for (const post of posts) {
      if (!byIntegration.has(post.integrationId)) {
        byIntegration.set(post.integrationId, post);
      }
    }

    return byIntegration;
  }

  async getChannelHealth(org: string, includeDeleted = false) {
    const [integrations, lastPublished, lastErrored] = await Promise.all([
      this._integration.model.integration.findMany({
        where: {
          organizationId: org,
        },
        orderBy: {
          createdAt: 'asc',
        },
        select: {
          id: true,
          internalId: true,
          name: true,
          providerIdentifier: true,
          type: true,
          disabled: true,
          refreshNeeded: true,
          inBetweenSteps: true,
          tokenExpiration: true,
          deletedAt: true,
          createdAt: true,
          updatedAt: true,
          customer: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      }),
      this._posts.model.post.groupBy({
        by: ['integrationId'],
        where: {
          organizationId: org,
          state: 'PUBLISHED',
          ...(includeDeleted ? {} : { deletedAt: null }),
          parentPostId: null,
        },
        _max: { publishDate: true },
      }),
      this._posts.model.post.groupBy({
        by: ['integrationId'],
        where: {
          organizationId: org,
          state: 'ERROR',
          ...(includeDeleted ? {} : { deletedAt: null }),
        },
        _max: { updatedAt: true },
      }),
    ]);

    const [publishedPosts, erroredPosts] = await Promise.all([
      this.latestPostsFor(
        org,
        'PUBLISHED',
        'publishDate',
        { topLevelOnly: true, includeDeleted },
        lastPublished.map((group) => ({
          integrationId: group.integrationId,
          date: group._max.publishDate,
        }))
      ),
      this.latestPostsFor(
        org,
        'ERROR',
        'updatedAt',
        { topLevelOnly: false, includeDeleted },
        lastErrored.map((group) => ({
          integrationId: group.integrationId,
          date: group._max.updatedAt,
        }))
      ),
    ]);

    const publishedByIntegration = this.firstPerIntegration(publishedPosts);
    const erroredByIntegration = this.firstPerIntegration(erroredPosts);

    return integrations.map((integration) => {
      const published = publishedByIntegration.get(integration.id);
      const errored = erroredByIntegration.get(integration.id);

      return {
        ...integration,
        lastPublishedAt: published?.publishDate || null,
        lastPublishedPostId: published?.id || null,
        lastPublishedUrl: published?.releaseURL || null,
        lastErrorAt: errored?.updatedAt || null,
        lastErrorPostId: errored?.id || null,
        lastError: errored?.error || null,
      };
    });
  }

  async disableChannel(org: string, id: string) {
    await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: true,
      },
    });
  }

  async enableChannel(org: string, id: string) {
    await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: false,
      },
    });
  }

  getPostsForChannel(org: string, id: string) {
    return this._posts.model.post.groupBy({
      by: ['group'],
      where: {
        organizationId: org,
        integrationId: id,
        deletedAt: null,
      },
    });
  }

  // The row stays, because past posts point at it. Its credentials do not.
  // Connecting the same account again writes new ones.
  deleteChannel(org: string, id: string) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        deletedAt: new Date(),
        token: '',
        refreshToken: null,
        tokenExpiration: null,
      },
    });
  }

  async deleteIntegrationsForAccount(org: string) {
    const hash = (value: string) =>
      createHash('md5').update(value).digest('hex');

    await this._posts.model.post.updateMany({
      where: {
        organizationId: org,
        deletedAt: null,
      },
      data: {
        deletedAt: new Date(),
      },
    });

    const integrations = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
      },
    });

    // md5 is deterministic, so a hashed rootInternalId can still be matched
    // by checkPreviousConnections when the same channel is connected again
    // from a new account.
    for (const integration of integrations) {
      await this._integration.model.integration.update({
        where: {
          id: integration.id,
        },
        data: {
          name: hash(integration.name),
          internalId: hash(integration.internalId),
          rootInternalId: integration.rootInternalId
            ? hash(integration.rootInternalId)
            : null,
          token: hash(integration.token),
          refreshToken: integration.refreshToken
            ? hash(integration.refreshToken)
            : null,
          profile: integration.profile ? hash(integration.profile) : null,
          customInstanceDetails: integration.customInstanceDetails
            ? hash(integration.customInstanceDetails)
            : null,
          picture: null,
          deletedAt: integration.deletedAt || new Date(),
        },
      });
    }
  }

  async checkForDeletedOnceAndUpdate(org: string, page: string) {
    return this._integration.model.integration.updateMany({
      where: {
        organizationId: org,
        internalId: page,
        deletedAt: {
          not: null,
        },
      },
      data: {
        internalId: makeId(10),
      },
    });
  }

  async disableIntegrations(org: string, totalChannels: number) {
    const getChannels = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        disabled: false,
        deletedAt: null,
      },
      take: totalChannels,
      select: {
        id: true,
      },
    });

    for (const channel of getChannels) {
      await this._integration.model.integration.update({
        where: {
          id: channel.id,
        },
        data: {
          disabled: true,
        },
      });
    }
  }

  enableAllIntegrations(org: string) {
    return this._integration.model.integration.updateMany({
      where: {
        organizationId: org,
        disabled: true,
        deletedAt: null,
      },
      data: {
        disabled: false,
      },
    });
  }

  getPlugsByIntegrationId(org: string, id: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        organizationId: org,
        integrationId: id,
      },
    });
  }

  createOrUpdatePlug(org: string, integrationId: string, body: PlugDto) {
    return this._plugs.model.plugs.upsert({
      where: {
        organizationId: org,
        plugFunction_integrationId: {
          integrationId,
          plugFunction: body.func,
        },
      },
      create: {
        integrationId,
        organizationId: org,
        plugFunction: body.func,
        data: JSON.stringify(body.fields),
        activated: true,
      },
      update: {
        data: JSON.stringify(body.fields),
      },
      select: {
        activated: true,
      },
    });
  }

  changePlugActivation(orgId: string, plugId: string, status: boolean) {
    return this._plugs.model.plugs.update({
      where: {
        organizationId: orgId,
        id: plugId,
      },
      data: {
        activated: !!status,
      },
    });
  }

  async loadExisingData(
    methodName: string,
    integrationId: string,
    id: string[]
  ) {
    return this._exisingPlugData.model.exisingPlugData.findMany({
      where: {
        integrationId,
        methodName,
        value: {
          in: id,
        },
      },
    });
  }

  async saveExisingData(
    methodName: string,
    integrationId: string,
    value: string[]
  ) {
    return this._exisingPlugData.model.exisingPlugData.createMany({
      data: value.map((p) => ({
        integrationId,
        methodName,
        value: p,
      })),
    });
  }

  async getPostingTimes(orgId: string, integrationsId?: string) {
    return this._integration.model.integration.findMany({
      where: {
        ...(integrationsId ? { id: integrationsId } : {}),
        organizationId: orgId,
        disabled: false,
        deletedAt: null,
      },
      select: {
        postingTimes: true,
      },
    });
  }
}
