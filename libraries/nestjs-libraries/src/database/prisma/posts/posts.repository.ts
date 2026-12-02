import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { Post as PostBody } from '@gitroom/nestjs-libraries/dtos/posts/create.post.dto';
import {
  APPROVED_SUBMIT_FOR_ORDER,
  CreationMethod,
  Post,
  State,
} from '@prisma/client';
import { GetPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.dto';
import { GetPostsListDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.list.dto';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import weekOfYear from 'dayjs/plugin/weekOfYear';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';
import utc from 'dayjs/plugin/utc';
import { v4 as uuidv4 } from 'uuid';
import { capitalize } from 'lodash';
import { CreateTagDto } from '@gitroom/nestjs-libraries/dtos/posts/create.tag.dto';
import { PLUS_WALLET_SELECT } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';

dayjs.extend(isoWeek);
dayjs.extend(weekOfYear);
dayjs.extend(isSameOrAfter);
dayjs.extend(utc);

// Five links covers the threads people actually write; past that the tail
// is omitted rather than the query growing without bound.
const THREAD_DEPTH = 5;

@Injectable()
export class PostsRepository {
  constructor(
    private _post: PrismaRepository<'post'>,
    private _popularPosts: PrismaRepository<'popularPosts'>,
    private _comments: PrismaRepository<'comments'>,
    private _tags: PrismaRepository<'tags'>,
    private _tagsPosts: PrismaRepository<'tagsPosts'>,
    private _errors: PrismaRepository<'errors'>,
    private _organization: PrismaRepository<'organization'>
  ) {}

  // For the publishing health check: how many top-level posts fell due
  // between `dueFrom` and `dueTo` but are still waiting, and how many posts
  // finished (published or failed) since `activitySince`. `overdue` holds
  // at most 20 of them, `overdueLastDay` counts every post that fell due in
  // the 24 hours before `dueTo` and is still waiting, so a long stall shows
  // its real size.
  async publishingActivity(dueFrom: Date, dueTo: Date, activitySince: Date) {
    const [overdue, finished, overdueLastDay] = await Promise.all([
      this._post.model.post.findMany({
        where: {
          state: 'QUEUE',
          deletedAt: null,
          parentPostId: null,
          publishDate: { gte: dueFrom, lte: dueTo },
        },
        orderBy: { publishDate: 'asc' },
        select: { id: true, publishDate: true },
        take: 20,
      }),
      this._post.model.post.count({
        where: {
          state: { in: ['PUBLISHED', 'ERROR'] },
          updatedAt: { gte: activitySince },
        },
      }),
      this._post.model.post.count({
        where: {
          state: 'QUEUE',
          deletedAt: null,
          parentPostId: null,
          publishDate: {
            gte: new Date(dueTo.getTime() - 24 * 60 * 60 * 1000),
            lte: dueTo,
          },
        },
      }),
    ]);
    return { overdue, finished, overdueLastDay };
  }

  // Just enough of an organization to tell its plan.
  organizationSubscription(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: { id: orgId },
      select: { subscription: true },
    });
  }

  // The plan and whether a wallet exists, in one read: decides whether the
  // wallet has anything to do with this organization's posts.
  organizationBillingState(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: { id: orgId },
      select: { subscription: true, wallet: { select: { id: true } } },
    });
  }

  // Whether the workspace may use the app (`canUseApp`) and which plan's caps
  // apply: its row and the Plus fields of its wallet, nothing else.
  organizationPlanState(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: { id: orgId },
      select: {
        subscription: {
          select: {
            subscriptionTier: true,
            cancelAt: true,
            deletedAt: true,
            identifier: true,
            provider: true,
            createdAt: true,
          },
        },
        wallet: PLUS_WALLET_SELECT,
      },
    });
  }

  searchForMissingThreeHoursPosts() {
    return this._post.model.post.findMany({
      where: {
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
          deletedAt: null,
        },
        publishDate: {
          gte: dayjs.utc().subtract(2, 'day').toDate(),
          lt: dayjs.utc().toDate(),
        },
        state: 'QUEUE',
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        organizationId: true,
        integration: {
          select: {
            providerIdentifier: true,
          },
        },
        publishDate: true,
      },
    });
  }

  getPostState(id: string) {
    return this._post.model.post.findUnique({
      where: {
        id,
        deletedAt: null,
      },
      select: {
        state: true,
      },
    });
  }

  getOldPosts(orgId: string, date: string) {
    return this._post.model.post.findMany({
      where: {
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
        },
        organizationId: orgId,
        publishDate: {
          lte: dayjs(date).toDate(),
        },
        deletedAt: null,
        parentPostId: null,
      },
      orderBy: {
        publishDate: 'desc',
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }

  updateImages(id: string, images: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        image: images,
      },
    });
  }

  // `state`/`deletedAt` are what tell a post that is still on its way to being
  // published apart from one that will never get a URL at all.
  getPostUrls(orgId: string, ids: string[]) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        id: {
          in: ids,
        },
      },
      select: {
        id: true,
        releaseURL: true,
        state: true,
        deletedAt: true,
        publishDate: true,
      },
    });
  }

  /** The live posts of one group — what a delete is about to take away. */
  getPostIdsInGroup(orgId: string, group: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        group,
        deletedAt: null,
      },
      select: {
        id: true,
      },
    });
  }

  /**
   * The posts that point at any of `ids` through a `(post:<id>)` reference.
   * A reference can sit in the content or in a setting (an article's canonical
   * link, say), so both columns are searched.
   */
  getPostsReferencing(orgId: string, ids: string[]) {
    if (!ids.length) {
      return Promise.resolve([]);
    }

    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        deletedAt: null,
        OR: ids.flatMap((id) => [
          { content: { contains: `(post:${id})` } },
          { settings: { contains: `(post:${id})` } },
        ]),
      },
      select: {
        id: true,
        group: true,
        content: true,
        settings: true,
        state: true,
        publishDate: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
          },
        },
      },
    });
  }

  // Post.error persists the raw serialized workflow failure; only curated
  // provider messages are surfaced to the calendar and the public API —
  // bad_body failures whose message came from a provider handleErrors
  // mapping or a hand-written provider throw (unmapped API responses carry
  // the 'Unknown Error' placeholder instead). Internal debug strings (e.g.
  // 'Refresh channel needed') and unmapped failures come out as null, except
  // the two unconfirmed-post strings, which get the notification's text.
  curatedError(
    error?: string | null,
    integration?: { providerIdentifier: string; name: string }
  ): string | null {
    if (!error) {
      return null;
    }
    // the post may be live, but the platform never gave a final status
    if (
      error === 'Could not confirm the post status' ||
      error === 'Could not publish after several attempts'
    ) {
      return `Your post was sent to ${capitalize(
        integration?.providerIdentifier
      )}, but we couldn't confirm it was published. Please check your ${
        integration?.name
      } account before posting again to avoid duplicates.`;
    }
    try {
      const parsed = JSON.parse(error);
      const [type, message] = parsed?.cause?.failure?.message
        ? [parsed?.cause?.type, parsed?.cause?.failure?.message]
        : [
            parsed?.failure?.cause?.applicationFailureInfo?.type,
            parsed?.failure?.cause?.message,
          ];
      return type === 'bad_body' && message && message !== 'Unknown Error'
        ? message
        : null;
    } catch (err) {
      return null;
    }
  }

  async getPosts(
    orgId: string,
    query: GetPostsDto,
    options?: {
      includeMedia?: boolean;
      includeSettings?: boolean;
      includeThread?: boolean;
      includeError?: boolean;
    }
  ) {
    // A thread is a chain of child posts, one per link. Walking it row by row
    // costs a query per item; asking for a few levels up front costs one, and
    // threads are short. Anything deeper than this simply is not returned.
    const threadSelect = (depth: number): any => ({
      id: true,
      content: true,
      state: true,
      publishDate: true,
      releaseURL: true,
      image: true,
      ...(depth > 0
        ? {
            childrenPost: {
              where: { deletedAt: null },
              select: threadSelect(depth - 1),
            },
          }
        : {}),
    });
    // Use the provided start and end dates directly
    const startDate = dayjs.utc(query.startDate).toDate();
    const endDate = dayjs.utc(query.endDate).toDate();

    const whereBase = {
      AND: [
        {
          OR: [
            {
              organizationId: orgId,
            },
          ],
        },
      ],
      integration: {
        deletedAt: null as any,
        organizationId: orgId,
        ...(query.customer ? { customerId: query.customer } : {}),
      },
      deletedAt: null as Date | null,
      parentPostId: null as string | null,
    };

    const select = {
      id: true,
      content: true,
      publishDate: true,
      releaseURL: true,
      releaseId: true,
      state: true,
      error: true,
      intervalInDays: true,
      group: true,
      creationMethod: true,
      reviewed: true,
      // Off by default: the calendar renders thousands of these and these
      // two are the heaviest fields on the row. Only the callers that need
      // to know what is attached, or how the post is configured, ask.
      ...(options?.includeMedia ? { image: true } : {}),
      ...(options?.includeSettings ? { settings: true } : {}),
      ...(options?.includeThread
        ? {
            childrenPost: {
              where: { deletedAt: null },
              select: threadSelect(THREAD_DEPTH),
            },
          }
        : {}),
      tags: {
        where: {
          tag: {
            deletedAt: null as Date | null,
          },
        },
        select: {
          tag: true,
        },
      },
      integration: {
        select: {
          id: true,
          providerIdentifier: true,
          name: true,
          picture: true,
        },
      },
    };

    // The posts of the range and the repeating posts are loaded separately: as
    // one query ("in the range OR repeating") PostgreSQL can't use the
    // [organizationId, publishDate] index and reads every post of the
    // organization from disk, whatever the range is.
    const [inRange, repeating] = await Promise.all([
      this._post.model.post.findMany({
        where: {
          ...whereBase,
          publishDate: {
            gte: startDate,
            lte: endDate,
          },
          intervalInDays: null,
        },
        select,
      }),
      this._post.model.post.findMany({
        where: {
          ...whereBase,
          intervalInDays: {
            not: null,
          },
        },
        select,
      }),
    ]);

    const list: any[] = [...inRange, ...repeating];

    // This runs on the request thread, so keep it linear: push into one array
    // (spreading the accumulator on every post was quadratic and blocked the
    // event loop for seconds on large orgs), and expand repeating posts only
    // inside [startDate, endDate] instead of from their first publish date.
    const rangeStart = dayjs.utc(startDate);
    const rangeEnd = dayjs.utc(endDate);
    const result: any[] = [];

    for (const row of list) {
      const post = {
        ...row,
        // The raw failure only for the callers that ask for it, the curated
        // message (or null) for everyone else. The stored error stays on the
        // row after a retry succeeds.
        error: options?.includeError
          ? row.error
          : row.state === 'ERROR'
          ? this.curatedError(row.error, row.integration)
          : null,
      };
      if (!post.intervalInDays || post.intervalInDays < 1) {
        result.push(post);
        continue;
      }

      const firstDate = dayjs.utc(post.publishDate);
      let occurrence = firstDate;
      if (rangeStart.isAfter(firstDate)) {
        const skip = Math.ceil(
          rangeStart.diff(firstDate, 'day', true) / post.intervalInDays
        );
        occurrence = firstDate.add(skip * post.intervalInDays, 'day');
      }

      while (!occurrence.isAfter(rangeEnd)) {
        result.push({
          ...post,
          publishDate: occurrence.toDate(),
          actualDate: post.publishDate,
        });
        occurrence = occurrence.add(post.intervalInDays, 'day');
      }
    }

    return result;
  }

  async getPostsList(
    orgId: string,
    query: GetPostsListDto,
    includeError = false
  ) {
    const tally = (
      rows: { integrationId: string; _count: { _all: number } }[]
    ) =>
      rows.reduce(
        (all, row) => ({ ...all, [row.integrationId]: row._count._all }),
        {} as Record<string, number>
      );

    const page = query.page || 0;
    const limit = query.limit || 20;
    const skip = page * limit;

    const stateFilter = query.state || 'all';
    const stateAndDate =
      stateFilter === 'scheduled'
        ? {
            state: State.QUEUE,
          }
        : stateFilter === 'draft'
        ? { state: State.DRAFT }
        : stateFilter === 'published'
        ? { state: State.PUBLISHED }
        : {
            state: {
              in: [State.QUEUE, State.DRAFT, State.PUBLISHED, State.ERROR],
            },
          };

    const orderDirection: 'asc' | 'desc' =
      stateFilter === 'published' ? 'desc' : 'asc';

    const reviewedFilter = query.reviewed || 'all';
    const reviewedWhere =
      reviewedFilter === 'reviewed'
        ? { reviewed: true }
        : reviewedFilter === 'unreviewed'
        ? { reviewed: false }
        : {};

    // Everything the feed would show if neither a channel nor a review state
    // were picked. Which channels get a chip is decided over this, so the row of
    // chips is the same row whatever else is filtered - a chip that vanishes
    // because you asked for "Reviewed" takes the way back out with it.
    const channelScopeWhere = {
      AND: [
        {
          OR: [
            {
              organizationId: orgId,
            },
          ],
        },
      ],
      ...stateAndDate,
      // Published posts were already posted (publishDate in the past), so fetch
      // all of them; everything else stays upcoming. Ordering handles the rest.
      ...(stateFilter === 'published'
        ? {}
        : { publishDate: { gte: dayjs.utc().toDate() } }),
      deletedAt: null as Date | null,
      parentPostId: null as string | null,
      intervalInDays: null as number | null,

      integration: {
        deletedAt: null as any,
        organizationId: orgId,
        ...(query.customer
          ? {
              customerId: query.customer,
            }
          : {}),
        ...(query.integrations
          ? {
              id: { in: query.integrations },
            }
          : {}),
      },
    };

    // The per-channel counts still ignore the channel choice - so a number means
    // the same thing before and after you select one - but they do follow the
    // review state, so the number describes the feed you are looking at.
    const unfilteredWhere = { ...channelScopeWhere, ...reviewedWhere };

    const where = query.integration
      ? {
          ...unfilteredWhere,
          integration: {
            ...unfilteredWhere.integration,
            id: query.integration,
          },
        }
      : unfilteredWhere;

    const [posts, total, countsPerIntegration, channelRows] = await Promise.all([
      this._post.model.post.findMany({
        where,
        skip,
        take: limit,
        orderBy: {
          publishDate: orderDirection,
        },
        select: {
          id: true,
          content: true,
          publishDate: true,
          releaseURL: true,
          releaseId: true,
          state: true,
          intervalInDays: true,
          group: true,
          creationMethod: true,
          reviewed: true,
          // Only for the callers that need why a post failed.
          ...(includeError ? { error: true } : {}),
          tags: {
            where: {
              tag: {
                deletedAt: null,
              },
            },
            select: {
              tag: true,
            },
          },
          integration: {
            select: {
              id: true,
              providerIdentifier: true,
              name: true,
              picture: true,
            },
          },
        },
      }),
      this._post.model.post.count({ where }),
      this._post.model.post.groupBy({
        by: ['integrationId'],
        where: unfilteredWhere,
        _count: { _all: true },
      }),
      // Which channels have anything at all in this view, ignoring the review
      // state. With no review filter on it is the same question as the counts
      // above, so do not ask the database twice.
      reviewedFilter === 'all'
        ? null
        : this._post.model.post.groupBy({
            by: ['integrationId'],
            where: channelScopeWhere,
            _count: { _all: true },
          }),
    ]);

    return {
      posts,
      total,
      page,
      limit,
      hasMore: skip + posts.length < total,
      counts: tally(countsPerIntegration),
      channelCounts: tally(channelRows || countsPerIntegration),
    };
  }

  async deletePost(orgId: string, group: string) {
    await this._post.model.post.updateMany({
      where: {
        organizationId: orgId,
        group,
      },
      data: {
        deletedAt: new Date(),
      },
    });

    return this._post.model.post.findFirst({
      where: {
        organizationId: orgId,
        group,
        parentPostId: null,
      },
      select: {
        id: true,
      },
    });
  }

  getPostsByGroup(orgId: string, group: string) {
    return this._post.model.post.findMany({
      where: {
        group,
        ...(orgId ? { organizationId: orgId } : {}),
        deletedAt: null,
      },
      include: {
        integration: true,
        tags: {
          where: {
            tag: {
              deletedAt: null,
            },
          },
          select: {
            tag: true,
          },
        },
      },
    });
  }

  // the posts of the other channels in the batch, without the given group
  getPostsByBatch(orgId: string, batchId: string, exceptGroup: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        batchId,
        group: {
          not: exceptGroup,
        },
        deletedAt: null,
        integration: {
          deletedAt: null,
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
  }

  getPost(
    id: string,
    includeIntegration = false,
    orgId?: string,
    isFirst?: boolean
  ) {
    return this._post.model.post.findUnique({
      where: {
        id,
        ...(orgId ? { organizationId: orgId } : {}),
        deletedAt: null,
      },
      include: {
        ...(includeIntegration
          ? {
              integration: true,
              tags: {
                where: {
                  tag: {
                    deletedAt: null,
                  },
                },
                select: {
                  tag: true,
                },
              },
            }
          : {}),
        childrenPost: true,
      },
    });
  }

  /**
   * Every published post on one kind of channel, with what is needed to work
   * out where the thing it published actually lives. Feeds the repair of Sanity
   * posts whose releaseURL is the Studio document instead of the article.
   */
  getPublishedPostsByProvider(providerIdentifier: string) {
    return this._post.model.post.findMany({
      where: {
        deletedAt: null,
        parentPostId: null,
        state: 'PUBLISHED',
        integration: {
          providerIdentifier,
        },
      },
      select: {
        id: true,
        releaseURL: true,
        settings: true,
        integration: {
          select: {
            id: true,
            token: true,
          },
        },
      },
    });
  }

  /**
   * Corrects where a post says it went, without touching anything else about
   * it - unlike `updatePost`, which is the publish itself.
   */
  setReleaseURL(id: string, releaseURL: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        releaseURL,
      },
    });
  }

  updatePost(id: string, postId: string, releaseURL: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        state: 'PUBLISHED',
        releaseURL,
        releaseId: postId,
      },
    });
  }

  /**
   * The review flag belongs to the post as a whole, so a thread's children move
   * with its parent.
   */
  async setReviewed(orgId: string, id: string, reviewed: boolean) {
    const post = await this._post.model.post.findFirst({
      where: {
        id,
        organizationId: orgId,
        deletedAt: null,
      },
      select: {
        group: true,
      },
    });

    if (!post) {
      return { reviewed: false };
    }

    await this._post.model.post.updateMany({
      where: {
        organizationId: orgId,
        group: post.group,
        deletedAt: null,
      },
      data: {
        reviewed,
      },
    });

    return { reviewed };
  }

  updateReleaseId(
    id: string,
    orgId: string,
    releaseId: string,
    releaseURL?: string
  ) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
        releaseId: 'missing',
      },
      data: {
        releaseId: String(releaseId),
        ...(releaseURL ? { releaseURL } : {}),
      },
    });
  }

  updateResolvedRelease(
    id: string,
    orgId: string,
    releaseId: string,
    releaseURL: string
  ) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
      },
      data: {
        releaseId,
        releaseURL,
      },
    });
  }

  async changeState(id: string, state: State, err?: any, body?: any) {
    const update = await this._post.model.post.update({
      where: {
        id,
      },
      data: {
        state,
        ...(err
          ? { error: typeof err === 'string' ? err : JSON.stringify(err) }
          : {}),
      },
      include: {
        integration: {
          select: {
            providerIdentifier: true,
          },
        },
      },
    });

    if (state === 'ERROR' && err && body) {
      try {
        await this._errors.model.errors.create({
          data: {
            message: typeof err === 'string' ? err : JSON.stringify(err),
            organizationId: update.organizationId,
            platform: update.integration.providerIdentifier,
            postId: update.id,
            body: typeof body === 'string' ? body : JSON.stringify(body),
          },
        });
      } catch (err) {}
    }

    return update;
  }

  getErrorsByPostIds(postIds: string[]) {
    return this._errors.model.errors.findMany({
      where: {
        postId: { in: postIds },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async changeDate(
    orgId: string,
    id: string,
    date: string,
    isDraft: boolean,
    action: 'schedule' | 'update' = 'schedule'
  ) {
    return this._post.model.post.update({
      where: {
        organizationId: orgId,
        id,
      },
      data: {
        publishDate: dayjs(date).toDate(),
        // schedule: set state to QUEUE (or DRAFT if it was a draft)
        // update: don't change the state
        ...(action === 'schedule'
          ? {
              state: isDraft ? 'DRAFT' : 'QUEUE',
              releaseId: null,
              releaseURL: null,
            }
          : {}),
      },
    });
  }

  // `excludeGroups` leaves out the groups a request saves again, so an edit
  // never counts itself.
  countPostsFromDay(orgId: string, date: Date, excludeGroups: string[] = []) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        publishDate: {
          gte: date,
        },
        ...(excludeGroups.length ? { group: { notIn: excludeGroups } } : {}),
        OR: [
          {
            deletedAt: null,
            state: {
              in: ['QUEUE'],
            },
          },
          {
            state: 'PUBLISHED',
          },
        ],
      },
    });
  }

  // What one channel already has on a day, scheduled or published, top-level
  // only (comments and thread replies belong to their post). The groups being
  // re-saved in the same request are left out, so an edit never counts itself.
  countPostsForChannelOnDay(
    orgId: string,
    integrationId: string,
    from: Date,
    to: Date,
    excludeGroups: string[]
  ) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        integrationId,
        parentPostId: null,
        deletedAt: null,
        publishDate: { gte: from, lt: to },
        state: { in: ['QUEUE', 'PUBLISHED'] },
        ...(excludeGroups.length ? { group: { notIn: excludeGroups } } : {}),
      },
    });
  }

  countPostsOfOtherOrganizations(orgId: string, ids: string[]) {
    return this._post.model.post.count({
      where: {
        organizationId: {
          not: orgId,
        },
        id: {
          in: ids,
        },
      },
    });
  }

  async createOrUpdatePost(
    state: 'draft' | 'schedule' | 'now' | 'update',
    orgId: string,
    date: string,
    body: PostBody,
    tags: { value: string; label: string }[],
    creationMethod: CreationMethod,
    inter?: number,
    // Keep the existing group instead of rotating it, so open clients
    // (calendar) holding the group stay valid. Used by out-of-band updates
    // (agent / MCP / public API); the dashboard keeps the rotate-and-sweep.
    keepGroup = false,
    // Shared by the posts saved together for several channels, so opening one
    // of them in the editor brings the others.
    batchId?: string
  ) {
    const posts: Post[] = [];
    const uuid = uuidv4();
    const group = keepGroup && body.group ? body.group : uuid;

    // an edited post stays in the batch it was created in, even when it is
    // saved on its own or with a group that was rotated since
    const ids = body.value.map((value) => value.id).filter(Boolean);
    const existingBatchId =
      body.group || ids.length
        ? (
            await this._post.model.post.findFirst({
              where: {
                organizationId: orgId,
                deletedAt: null,
                batchId: {
                  not: null,
                },
                OR: [
                  ...(body.group ? [{ group: body.group }] : []),
                  ...(ids.length ? [{ id: { in: ids } }] : []),
                ],
              },
              select: {
                batchId: true,
              },
            })
          )?.batchId
        : undefined;

    for (const value of body.value) {
      // only the first post of the thread is commented on, it carries the
      // automation. Left as it is when the caller doesn't send one.
      const automation =
        !posts.length && body.automationId !== undefined
          ? { automationId: body.automationId || null }
          : {};
      const updateData = (type: 'create' | 'update') => ({
        publishDate: dayjs(date).toDate(),
        integration: {
          connect: {
            id: body.integration.id,
            organizationId: orgId,
          },
        },
        ...(posts?.[posts.length - 1]?.id
          ? {
              parentPost: {
                connect: {
                  id: posts[posts.length - 1]?.id,
                },
              },
            }
          : type === 'update'
          ? {
              parentPost: {
                disconnect: true,
              },
            }
          : {}),
        content: value.content,
        delay: value.delay || 0,
        group,
        batchId: existingBatchId || batchId,
        intervalInDays: inter ? +inter : null,
        approvedSubmitForOrder: APPROVED_SUBMIT_FOR_ORDER.NO,
        // Editing rewrites the row, so the review flag has to be sent back with
        // it or it would silently reset on every save.
        reviewed: !!body.reviewed,
        ...(type === 'create' ? { creationMethod } : {}),
        ...(state === 'update'
          ? {}
          : {
              state:
                state === 'draft' ? ('DRAFT' as const) : ('QUEUE' as const),
            }),
        image: JSON.stringify(value.image),
        settings: JSON.stringify(body.settings),
        ...automation,
        organization: {
          connect: {
            id: orgId,
          },
        },
      });

      posts.push(
        await this._post.model.post.upsert({
          // A post id only ever names a post of this organization: one that
          // belongs elsewhere is not found here, so a new post is created
          // instead of the other one being rewritten.
          where: {
            id: value.id || uuidv4(),
            organizationId: orgId,
          },
          create: { ...updateData('create') },
          update: {
            ...updateData('update'),
            lastMessage: {
              disconnect: true,
            },
            submittedForOrder: {
              disconnect: true,
            },
          },
        })
      );

      if (posts.length === 1) {
        await this._tagsPosts.model.tagsPosts.deleteMany({
          where: {
            post: {
              id: posts[0].id,
              organizationId: orgId,
            },
          },
        });

        if (tags.length) {
          const tagsList = await this._tags.model.tags.findMany({
            where: {
              orgId: orgId,
              deletedAt: null,
              name: {
                in: tags.map((tag) => tag.label).filter((f) => f),
              },
            },
          });

          if (tagsList.length) {
            await this._post.model.post.update({
              where: {
                id: posts[posts.length - 1].id,
                organizationId: orgId,
              },
              data: {
                tags: {
                  createMany: {
                    data: tagsList.map((tag) => ({
                      tagId: tag.id,
                    })),
                  },
                },
              },
            });
          }
        }
      }
    }

    const previousPost = body.group
      ? (
          await this._post.model.post.findFirst({
            where: {
              organizationId: orgId,
              group: body.group,
              deletedAt: null,
              parentPostId: null,
            },
            select: {
              id: true,
            },
          })
        )?.id!
      : undefined;

    if (body.group && !keepGroup) {
      await this._post.model.post.updateMany({
        where: {
          organizationId: orgId,
          group: body.group,
          deletedAt: null,
        },
        data: {
          parentPostId: null,
          deletedAt: new Date(),
        },
      });
    }

    // keepGroup: the updated rows still carry the old group, so sweep only the
    // rows dropped from it (removed comments) by id instead of by group.
    if (body.group && keepGroup) {
      await this._post.model.post.updateMany({
        where: {
          organizationId: orgId,
          group: body.group,
          deletedAt: null,
          id: {
            notIn: posts.map((p) => p.id),
          },
        },
        data: {
          parentPostId: null,
          deletedAt: new Date(),
        },
      });
    }

    return { previousPost, posts };
  }

  async submit(id: string, order: string, buyerOrganizationId: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        submittedForOrderId: order,
        approvedSubmitForOrder: 'WAITING_CONFIRMATION',
        submittedForOrganizationId: buyerOrganizationId,
      },
      select: {
        id: true,
        description: true,
        submittedForOrder: {
          select: {
            messageGroupId: true,
          },
        },
      },
    });
  }

  updateMessage(id: string, messageId: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        lastMessageId: messageId,
      },
    });
  }

  getPostById(id: string, org?: string) {
    return this._post.model.post.findUnique({
      where: {
        id,
        ...(org ? { organizationId: org } : {}),
      },
      include: {
        integration: true,
        submittedForOrder: {
          include: {
            posts: {
              where: {
                state: 'PUBLISHED',
              },
            },
            ordersItems: true,
            seller: {
              select: {
                id: true,
                account: true,
              },
            },
          },
        },
      },
    });
  }

  private get postTimelineSelect() {
    return {
      id: true,
      state: true,
      publishDate: true,
      createdAt: true,
      updatedAt: true,
      deletedAt: true,
      releaseId: true,
      releaseURL: true,
      error: true,
      creationMethod: true,
      group: true,
      parentPostId: true,
    } as const;
  }

  getPostTimeline(id: string, org: string) {
    return this._post.model.post.findFirst({
      where: {
        id,
        organizationId: org,
      },
      select: {
        ...this.postTimelineSelect,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            disabled: true,
            refreshNeeded: true,
            deletedAt: true,
          },
        },
        childrenPost: {
          select: this.postTimelineSelect,
          orderBy: { publishDate: 'asc' as const },
        },
        errors: {
          select: {
            id: true,
            platform: true,
            message: true,
            body: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' as const },
        },
      },
    });
  }

  findAllExistingCategories() {
    return this._popularPosts.model.popularPosts.findMany({
      select: {
        category: true,
      },
      distinct: ['category'],
    });
  }

  findAllExistingTopicsOfCategory(category: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
      },
      select: {
        topic: true,
      },
      distinct: ['topic'],
    });
  }

  findPopularPosts(category: string, topic?: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
        ...(topic ? { topic } : {}),
      },
      select: {
        content: true,
        hook: true,
      },
    });
  }

  createPopularPosts(post: {
    category: string;
    topic: string;
    content: string;
    hook: string;
  }) {
    return this._popularPosts.model.popularPosts.create({
      data: {
        category: 'category',
        topic: 'topic',
        content: 'content',
        hook: 'hook',
      },
    });
  }

  async getPostsCountsByDates(
    orgId: string,
    times: number[],
    date: dayjs.Dayjs
  ) {
    const dates = await this._post.model.post.findMany({
      where: {
        deletedAt: null,
        organizationId: orgId,
        publishDate: {
          in: times.map((time) => {
            return date.clone().add(time, 'minutes').toDate();
          }),
        },
      },
    });

    return times.filter(
      (time) =>
        date.clone().add(time, 'minutes').isAfter(dayjs.utc()) &&
        !dates.find((dateFind) => {
          return (
            dayjs
              .utc(dateFind.publishDate)
              .diff(date.clone().startOf('day'), 'minutes') == time
          );
        })
    );
  }

  getCommentsForPosts(postIds: string[]) {
    return this._comments.model.comments.findMany({
      where: {
        postId: {
          in: postIds,
        },
        deletedAt: null,
      },
      include: {
        user: {
          select: {
            name: true,
            lastName: true,
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
  }

  getCommentById(id: string) {
    return this._comments.model.comments.findFirst({
      where: {
        id,
        deletedAt: null,
      },
      include: {
        post: {
          select: {
            id: true,
            organizationId: true,
          },
        },
      },
    });
  }

  setCommentResolved(id: string, resolvedAt: Date | null) {
    return this._comments.model.comments.update({
      where: {
        id,
      },
      data: {
        resolvedAt,
      },
    });
  }

  getAnchoredCommentsForPost(postId: string) {
    return this._comments.model.comments.findMany({
      where: {
        postId,
        deletedAt: null,
        anchorStart: {
          not: null,
        },
      },
    });
  }

  detachAnchorsForPost(postId: string, ids: string[]) {
    return this._comments.model.comments.updateMany({
      where: {
        postId,
        id: {
          in: ids,
        },
      },
      data: {
        anchorStart: null,
        anchorEnd: null,
      },
    });
  }

  async getTags(orgId: string) {
    return this._tags.model.tags.findMany({
      where: {
        orgId,
        deletedAt: null,
      },
    });
  }

  createTag(orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.create({
      data: {
        orgId,
        name: body.name,
        color: body.color,
      },
    });
  }

  editTag(id: string, orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.update({
      where: {
        id,
        orgId,
      },
      data: {
        name: body.name,
        color: body.color,
      },
    });
  }

  async deleteTag(id: string, orgId: string) {
    const tag = await this._tags.model.tags.update({
      where: {
        id,
        orgId,
      },
      data: {
        deletedAt: new Date(),
      },
    });

    await this._tagsPosts.model.tagsPosts.deleteMany({
      where: {
        tagId: tag.id,
      },
    });

    return tag;
  }

  createComment(
    orgId: string,
    userId: string | null,
    postId: string,
    content: string,
    extra: {
      displayName?: string;
      parentId?: string;
      anchorStart?: number;
      anchorEnd?: number;
      anchorQuote?: string;
    } = {}
  ) {
    return this._comments.model.comments.create({
      data: {
        organizationId: orgId,
        userId,
        postId,
        content,
        displayName: extra.displayName ?? null,
        parentId: extra.parentId ?? null,
        anchorStart: extra.anchorStart ?? null,
        anchorEnd: extra.anchorEnd ?? null,
        anchorQuote: extra.anchorQuote ?? null,
      },
    });
  }

  async getPostByForWebhookId(
    postId: string,
    orgId?: string,
    integrationId?: string
  ) {
    const select = {
      id: true,
      content: true,
      publishDate: true,
      releaseURL: true,
      state: true,
      integration: {
        select: {
          id: true,
          name: true,
          providerIdentifier: true,
          picture: true,
          type: true,
        },
      },
    };

    // "Send test" passes Studio's own id. Only inside the workspace the
    // webhook belongs to.
    const posts = await this._post.model.post.findMany({
      where: {
        id: postId,
        ...(orgId ? { organizationId: orgId } : {}),
        deletedAt: null,
        parentPostId: null,
      },
      select,
    });

    if (posts.length) {
      return posts;
    }

    // The publish workflow passes the network's post id, which updatePost
    // already stored on the row as releaseId before the webhook is sent.
    return this._post.model.post.findMany({
      where: {
        releaseId: postId,
        ...(orgId ? { organizationId: orgId } : {}),
        ...(integrationId ? { integrationId } : {}),
        deletedAt: null,
        parentPostId: null,
      },
      orderBy: {
        updatedAt: 'desc' as const,
      },
      take: 1,
      select,
    });
  }

  // The channel's latest published posts that are linked to their post on
  // the platform, newest first
  async getPublishedPostsByIntegration(
    orgId: string,
    integrationId: string,
    since: Date,
    take: number
  ) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        integrationId,
        state: 'PUBLISHED',
        publishDate: {
          gte: since,
        },
        deletedAt: null,
        parentPostId: null,
        releaseId: {
          not: null,
        },
        NOT: {
          releaseId: 'missing',
        },
      },
      orderBy: {
        publishDate: 'desc',
      },
      take,
      select: {
        id: true,
        content: true,
        image: true,
        publishDate: true,
        releaseURL: true,
      },
    });
  }

  async getPostsSince(orgId: string, since: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        publishDate: {
          gte: new Date(since),
        },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }
}
