import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { Injectable } from '@nestjs/common';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { AllProvidersSettings } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/all.providers.settings';
import z from 'zod';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';
import { errorMessageForAgent } from '@gitroom/nestjs-libraries/chat/tools/post.error.shared';
import {
  attachmentUrl,
  describeMedia,
  hostExternalAttachments,
  mediaOutput,
  readPostMedia,
  trialPostCapRefusal,
  withPostLinks,
  withSanitisedContent,
} from '@gitroom/nestjs-libraries/chat/tools/post.write.shared';
import {
  onPaidPlan,
  orgFromContext,
  toCredits,
  walletPostCost,
  walletRefusal,
  walletRefusalLock,
} from '@gitroom/nestjs-libraries/chat/tools/wallet.shared';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { WalletService } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.service';

@Injectable()
export class PostsEditTool implements AgentToolInterface {
  constructor(
    private _postsService: PostsService,
    private _mediaService: MediaService,
    private _walletService: WalletService
  ) {}
  name = 'editPostTool';

  // Credits standing for a group's unsent posts, or undefined when the
  // workspace does not pay for this channel from its wallet. Never throws:
  // the cost only ever adds information.
  private async standing(
    organization: any,
    identifier: string,
    group?: string | null
  ) {
    try {
      if (
        !group ||
        !organization?.id ||
        onPaidPlan(organization) ||
        !(await this._walletService.billsProvider(identifier))
      ) {
        return undefined;
      }
      return await this._walletService.paidForGroup(organization.id, group);
    } catch (err) {
      return undefined;
    }
  }

  run() {
    return createTool({
      id: 'editPostTool',
      description: `Changes a post that is already on the calendar, in place, by its "id" from postsList.
This is where a post's text is rewritten; deleting and re-creating it would drop its attachments and give it a new id. The post keeps its id, its channel, its settings and, above all, its attachments: anything not passed is left exactly as it was, so editing the words of a post that carries a video keeps that video on it.
Only the fields passed change. "content" replaces the text of the post itself; "comments" replaces the thread items / comments after it; "attachments" replaces the media on the post; "date" moves it; "settings" is merged over the settings it already has, so one key can be fixed without resending the rest.
The output reports the post as it now stands, including its attachments, so the media can be checked.

What it does to the schedule:
- A queued post stays queued and its publishing job is rebuilt around the new content. If its date has already passed, it can go out immediately unless a future "date" is passed.
- A draft stays a draft.
- A post that has ALREADY PUBLISHED can only be corrected on the calendar. The message live on the social network is not touched, and the output says so ("livePostUnchanged").

"clearAttachments" removes media; an empty "attachments" array counts as "no change", so it cannot silently strip a video.

On a workspace that pays for the channel from its wallet, editing a queued post re-prices only what changed: "cost" is the difference taken now (negative when credits were given back). When the credits (with auto top-up) fall short, nothing is changed and the error carries the top-up link.`,
      mcp: {
        annotations: {
          title: 'Edit Scheduled Post',
          readOnlyHint: false,
          // Replaces the text, media or time of a post that is already
          // scheduled; the previous version is not kept.
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      inputSchema: z.object({
        id: z
          .string()
          .describe('The id of the post to edit (from postsList)'),
        content: z
          .string()
          .optional()
          .describe(
            "The new content of the post, HTML, each line wrapped in <p> — possible tags: h1, h2, h3, u, strong, li, ul, p (u and strong cannot be combined); a long-form article (see the integration schema) also keeps ol, em, blockquote, pre/code, hr and figure/figcaption. Omitted, the text stays as it is. \"(post:<postId>)\" embeds another post's live URL."
          ),
        attachments: z
          .array(attachmentUrl)
          .optional()
          .describe(
            'Replaces the ENTIRE media list of the post with exactly these (URLs / media library paths); an external URL is copied into the media library before saving, so the post stores a durable path instead of a link that can expire. A partial list drops everything left out: one path sent to a three-image post leaves one image. replacePostAsset swaps a single image or video and keeps the rest. Omitted, the media already attached stays, which is what a text-only rewrite needs. An empty array is ignored; clearAttachments removes media.'
          ),
        clearAttachments: z
          .boolean()
          .optional()
          .describe(
            'Remove every attachment from the post, for when the user wants the media gone.'
          ),
        comments: z
          .array(
            z.object({
              content: z
                .string()
                .describe('The content of this thread item / comment, HTML'),
              attachments: z
                .array(attachmentUrl)
                .optional()
                .describe(
                  'Replaces the media on this item. Left out, the item at this position keeps the media it already had.'
                ),
              clearAttachments: z
                .boolean()
                .optional()
                .describe('Remove every attachment from this item'),
              linkToPostIds: z
                .array(z.string())
                .optional()
                .describe(
                  "Ids of other posts whose live URL appears in this item, appended as \"(post:<id>)\" when the content does not already reference them"
                ),
            })
          )
          .optional()
          .describe(
            'Replaces every thread item / comment that follows the post: the list passed becomes the whole thread, so changing one item means resending EVERY item with its exact current content, and an item left out is deleted. replacePostAsset with commentIndex changes one item\'s image or video without resending anything. Omitted, the thread is left alone; an empty array deletes it all. Items map by position onto the existing ones, so a comment keeps its media unless told otherwise.'
          ),
        date: z
          .string()
          .optional()
          .describe(
            'New publish date, UTC ISO string. Left out, the current one stays.'
          ),
        settings: z
          .array(
            z.object({
              key: z.string().describe('Name of the settings key to change'),
              value: z.any().describe('Value of the key'),
            })
          )
          .optional()
          .describe(
            'Channel settings to change, from integrationSchema. Merged over the settings the post already has, so it takes only the keys that change.'
          ),
        linkToPostIds: z
          .array(z.string())
          .optional()
          .describe(
            "Ids of other posts whose live URL appears in this post, appended as \"(post:<id>)\" when the content does not already reference them. The URL is filled in when this post publishes."
          ),
      }),
      outputSchema: z.object({
        id: z.string().optional(),
        group: z
          .string()
          .nullable()
          .optional()
          .describe(
            'The group id after the edit — editing gives the post a new group, and this is the one it has from now on'
          ),
        state: z.string().optional(),
        publishDate: z.string().optional(),
        content: z.string().optional(),
        attachments: z.array(mediaOutput).optional(),
        comments: z
          .array(
            z.object({
              id: z.string(),
              content: z.string(),
              attachments: z.array(mediaOutput),
            })
          )
          .optional(),
        cost: z
          .number()
          .optional()
          .describe(
            'Credits the edit took from the wallet now (negative: given back). Only on a workspace that pays for this channel from its wallet'
          ),
        costWhenScheduled: z
          .number()
          .optional()
          .describe(
            'For a draft: what it will take from the wallet once it is put on the schedule. Nothing is charged for a draft.'
          ),
        livePostUnchanged: z
          .boolean()
          .optional()
          .describe(
            'The post had already published: only the calendar entry was corrected, the message on the social network is untouched'
          ),
        error: z.string().optional(),
        locked: z
          .boolean()
          .optional()
          .describe('The channel needs Plus and this workspace does not have it'),
        reason: z.literal('plus').optional(),
        upgradeUrl: z.string().optional().describe('The Plus page'),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        try {
          const organizationId = JSON.parse(
            (context?.requestContext as any)?.get('organization') as string
          ).id;

          const existing = await this._postsService.getPostsRecursively(
            inputData.id,
            true,
            organizationId,
            true
          );

          const current = existing?.[0] as any;

          if (!current) {
            return { error: `Could not find a post with id ${inputData.id}` };
          }

          if (current.parentPostId) {
            return {
              error:
                'That id belongs to a thread item, not to the post itself. Pass the id postsList returns for the post, and change its thread items with "comments".',
            };
          }

          const integrationId =
            current.integration?.id || current.integrationId || '';

          if (!integrationId) {
            return {
              error:
                'This post has no channel attached, so there is nothing to edit against.',
            };
          }

          const changesNothing =
            inputData.content === undefined &&
            inputData.attachments === undefined &&
            inputData.comments === undefined &&
            inputData.settings === undefined &&
            !inputData.clearAttachments &&
            !inputData.date;

          if (changesNothing) {
            return {
              error:
                'Nothing to change — pass at least one of content, attachments, clearAttachments, comments, date or settings.',
            };
          }

          // Copy-on-attach: any attachment not already on our own storage is
          // fetched and re-hosted before anything is written, so a temporary
          // external URL can never be saved onto a post. Throws (caught
          // below) when a URL cannot be copied — the post is untouched then.
          const hosted = await hostExternalAttachments({
            mediaService: this._mediaService,
            organizationId,
            paths: [
              ...(inputData.attachments || []),
              ...(inputData.comments || []).flatMap(
                (comment) => comment.attachments || []
              ),
            ],
          });
          const rehost = (path: string) => hosted.get(path) ?? path;

          // An empty attachments array reads as "no attachments" but almost
          // always means "I had nothing to say about the media". Treat it as
          // no change, so rewriting the text of a post can never strip its
          // video by omission; clearAttachments is the explicit way to remove.
          const replacementFor = (item: {
            attachments?: string[];
            clearAttachments?: boolean;
          }) =>
            item.clearAttachments
              ? []
              : item.attachments?.length
              ? item.attachments.map((path: string) => ({
                  id: makeId(10),
                  path: rehost(path),
                }))
              : undefined;

          const items = existing.map((post: any) => ({
            id: post.id,
            content: post.content || '',
            delay: post.delay || 0,
            image: readPostMedia(post),
          }));

          const [post, ...comments] = items;

          const value = withSanitisedContent([
            {
              ...post,
              content: withPostLinks({
                content:
                  inputData.content === undefined
                    ? post.content
                    : inputData.content,
                linkToPostIds: inputData.linkToPostIds,
              }),
              image: replacementFor(inputData) ?? post.image,
            },
            ...(inputData.comments === undefined
              ? comments
              : inputData.comments.map((comment: any, index: number) => {
                  // Positional: the second comment sent edits the second
                  // comment that is there, and keeps its media and its id.
                  const previous = comments[index];

                  return {
                    id: previous?.id || makeId(10),
                    delay: previous?.delay || 0,
                    content: withPostLinks(comment),
                    image: replacementFor(comment) ?? previous?.image ?? [],
                  };
                })),
          ]);

          const currentSettings = (() => {
            try {
              return JSON.parse(current.settings || '{}') || {};
            } catch (err) {
              return {};
            }
          })();

          const settings = {
            ...currentSettings,
            ...(inputData.settings || []).reduce(
              (acc: AllProvidersSettings, s: { key: string; value: any }) => ({
                ...acc,
                [s.key]: s.value,
              }),
              {} as AllProvidersSettings
            ),
            __type:
              current.integration?.providerIdentifier ||
              currentSettings.__type,
          } as AllProvidersSettings;

          // A published post can only be corrected on the calendar: 'update'
          // leaves the state alone and does not start a publishing workflow.
          const type =
            current.state === 'DRAFT'
              ? 'draft'
              : current.state === 'QUEUE'
              ? 'schedule'
              : 'update';

          // Same server-side validation the dashboard and integrationSchedulePostTool run.
          const [validation] = await this._postsService.validatePosts(
            organizationId,
            [
              {
                integration: { id: integrationId },
                settings,
                value: value.map((v) => ({
                  content: v.content,
                  image: v.image,
                })),
              },
            ]
          );

          if (validation.emptyContent) {
            return {
              error: `${validation.name}: Your post should have at least one character or one image.`,
            };
          }

          if (type !== 'draft') {
            if (!validation.valid) {
              return {
                error: `${validation.name}: ${
                  validation.settingsError || 'Please fix your settings'
                }, please fix it, and try editPostTool again.`,
              };
            }

            if (validation.errors !== true) {
              return {
                error: `${validation.name}: ${validation.errors}, please fix it, and try editPostTool again.`,
              };
            }

            if (validation.tooLong) {
              return {
                error: `${validation.name}: The maximum characters is ${validation.maximumCharacters}, please fix it, and try editPostTool again.`,
              };
            }
          }

          const organization = orgFromContext(context);
          const identifier =
            current.integration?.providerIdentifier || (settings as any).__type || '';
          const paidBefore =
            type === 'schedule'
              ? await this.standing(organization, identifier, current.group)
              : undefined;

          await this._postsService.createPost(
            organizationId,
            {
              type,
              date:
                inputData.date || new Date(current.publishDate).toISOString(),
              // The stored content is already shortlinked if it ever was, and
              // re-running it would shorten the links a second time.
              shortLink: false,
              tags: (current.tags || []).map((t: any) => ({
                value: t.tag?.id,
                label: t.tag?.name,
              })),
              ...(current.intervalInDays
                ? { inter: current.intervalInDays }
                : {}),
              posts: [
                {
                  integration: { id: integrationId },
                  // Passing the existing group is what makes this an edit: the
                  // rows are upserted under a new group, and whatever still
                  // carries the old one — a comment that was dropped — is soft
                  // deleted.
                  group: current.group,
                  reviewed: !!current.reviewed,
                  settings,
                  value,
                },
              ],
            } as any,
            'MCP'
          );

          const [updated, ...updatedComments] =
            (await this._postsService.getPostsRecursively(
              inputData.id,
              true,
              organizationId,
              true
            )) as any[];

          return {
            id: updated?.id || inputData.id,
            group: updated?.group ?? null,
            state: updated?.state || current.state,
            publishDate: new Date(
              updated?.publishDate || current.publishDate
            ).toISOString(),
            content: updated?.content || '',
            attachments: describeMedia(updated),
            comments: (updatedComments || []).map((comment: any) => ({
              id: comment.id,
              content: comment.content || '',
              attachments: describeMedia(comment),
            })),
            ...(paidBefore !== undefined
              ? await (async () => {
                  const paidAfter = await this.standing(
                    organization,
                    identifier,
                    updated?.group ?? current.group
                  );
                  return paidAfter === undefined
                    ? {}
                    : { cost: toCredits(paidAfter - paidBefore) };
                })()
              : {}),
            ...(type === 'draft'
              ? await (async () => {
                  const cost = await walletPostCost(
                    this._walletService,
                    organization,
                    identifier,
                    value.map((v) => v.content)
                  );
                  return cost === undefined
                    ? {}
                    : { costWhenScheduled: toCredits(cost) };
                })()
              : {}),
            ...(type === 'update' ? { livePostUnchanged: true } : {}),
          };
        } catch (err) {
          const refusal = walletRefusal(err);
          if (refusal) {
            return { error: refusal, ...walletRefusalLock(err) };
          }
          const capRefusal = trialPostCapRefusal(err);
          if (capRefusal) {
            return { error: capRefusal };
          }
          return {
            error: `Failed to edit the post: ${
              onPaidPlan(orgFromContext(context))
                ? err instanceof Error
                  ? err.message
                  : 'Unexpected error'
                : errorMessageForAgent(err)
            }`,
          };
        }
      },
    });
  }
}
