import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  RawBodyRequest,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { TrackService } from '@gitroom/nestjs-libraries/track/track.service';
import { RealIP } from 'nestjs-real-ip';
import { UserAgent } from '@gitroom/nestjs-libraries/user/user.agent';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { Request, Response } from 'express';
import { applyTrackCookies } from '@gitroom/nestjs-libraries/track/track.cookies';
import { AgentGraphInsertService } from '@gitroom/nestjs-libraries/agent/agent.graph.insert.service';
import { timingSafeEqual } from 'crypto';
import { Readable, pipeline } from 'stream';
import { promisify } from 'util';
import { OnlyURL } from '@gitroom/nestjs-libraries/dtos/webhooks/webhooks.dto';
import {
  safeFetch,
  SafeFetchError,
} from '@gitroom/nestjs-libraries/dtos/webhooks/safe.fetch';
import { CreatePublicCommentDto } from '@gitroom/nestjs-libraries/dtos/comments/add.comment.dto';
import { AutomationService } from '@gitroom/nestjs-libraries/database/prisma/automations/automation.service';

const pump = promisify(pipeline);

@ApiTags('Public')
@Controller('/public')
export class PublicController {
  constructor(
    private _trackService: TrackService,
    private _agentGraphInsertService: AgentGraphInsertService,
    private _postsService: PostsService,
    private _automationService: AutomationService
  ) {}
  @Post('/agent')
  async createAgent(@Body() body: { text: string; apiKey: string }) {
    if (!process.env.AGENT_API_KEY || typeof body?.apiKey !== 'string') {
      return;
    }
    const given = Buffer.from(body.apiKey);
    const expected = Buffer.from(process.env.AGENT_API_KEY);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return;
    }
    return this._agentGraphInsertService.newPost(body.text);
  }

  // The platform checks the callback when its webhooks are subscribed
  @Get('/automations/:platform')
  async verifyAutomationWebhook(
    @Param('platform') platform: string,
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response
  ) {
    const verification = await this._automationService.verifyWebhook(
      platform,
      req
    );
    if (typeof verification !== 'string') {
      return res.status(403).send();
    }

    return res.status(200).type('text/plain').send(verification);
  }

  // Comments and messages of the channels, signed by the platform
  @Post('/automations/:platform')
  async automationWebhook(
    @Param('platform') platform: string,
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response
  ) {
    if (!this._automationService.receivesWebhooks(platform)) {
      return res.status(404).send();
    }

    if ((await this._automationService.verifyWebhook(platform, req)) !== true) {
      // a wrong app secret would drop every event without a trace
      this._automationService.logRejectedWebhook().catch(() => {});
      return res.status(403).send();
    }

    // parsed only once the signature is valid
    let payload: any;
    try {
      payload = JSON.parse(req.rawBody!.toString('utf8'));
    } catch (err) {
      return res.status(400).send();
    }

    try {
      return res
        .status(200)
        .json(await this._automationService.processWebhook(platform, payload));
    } catch (err) {
      // the platform delivers the events again
      console.error(
        `[automations] could not queue a webhook of ${platform}:`,
        (err as Error)?.message
      );
      return res.status(500).send();
    }
  }

  @Get(`/posts/:id`)
  async getPreview(@Param('id') id: string) {
    // only what the preview page shows goes out: the batch links the posts in
    // the dashboard and the rest of the row (settings, release data) is not
    // part of the page
    return Promise.all(
      (await this._postsService.getPostsRecursively(id, true)).map(
        async (p) => ({
          id: p.id,
          organizationId: p.organizationId,
          publishDate: p.publishDate,
          content: p.content,
          image: p.image,
          creationMethod: p.creationMethod,
          // The account alone does not say where the post lands: a Discord
          // connection is a whole server, and this is the channel within it.
          target: await this._postsService.describeTarget(p.integration, p.settings),
          // A long-form article shows its title and cover, which the settings
          // hold rather than the content.
          article: this._postsService.describeArticle(p.integration, p.settings),
          ...(p.integration
            ? {
                integration: {
                  id: p.integration.id,
                  name: p.integration.name,
                  picture: p.integration.picture,
                  providerIdentifier: p.integration.providerIdentifier,
                  profile: p.integration.profile,
                },
              }
            : {}),
        })
      )
    );
  }

  @Get(`/posts/:id/comments`)
  async getComments(@Param('id') postId: string) {
    return { comments: await this._postsService.getComments(postId) };
  }

  @Post(`/posts/:id/comments`)
  async createComment(
    @Param('id') postId: string,
    @Body() body: CreatePublicCommentDto,
    @RealIP() ip: string
  ) {
    return this._postsService.createPublicComment(postId, body, null, ip);
  }

  @Post('/t')
  async trackEvent(
    @Res() res: Response,
    @Req() req: Request,
    @RealIP() ip: string,
    @UserAgent() userAgent: string,
    @Body()
    body: { fbclid?: string; tt: TrackEnum; additional: Record<string, any> }
  ) {
    const { uniqueId, fbc, fbp } = applyTrackCookies(req, res, body.fbclid);
    this._trackService
      .track(
        uniqueId,
        ip,
        userAgent,
        body.tt,
        body.additional,
        fbc,
        undefined,
        fbp
      )
      .catch((err) => {});

    res.status(200).json({
      track: uniqueId,
    });
  }

  @Get('/stream')
  async streamFile(
    @Query() query: OnlyURL,
    @Res() res: Response,
    @Req() req: Request
  ) {
    const { url } = query;

    // Only https URLs whose path (not query string) names an .mp4 file.
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return res.status(400).send('Invalid video URL');
    }
    if (
      parsed.protocol !== 'https:' ||
      !parsed.pathname.toLowerCase().endsWith('.mp4')
    ) {
      return res.status(400).send('Invalid video URL');
    }

    const ac = new AbortController();
    const onClose = () => ac.abort();
    req.on('aborted', onClose);
    res.on('close', onClose);

    // safeFetch re-validates every redirect hop and connects through the
    // SSRF-safe dispatcher. This route needs no sign-in, so the guard stays
    // on even where DISABLE_SSRF_PROTECTION is set.
    let r: globalThis.Response;
    try {
      r = await safeFetch(
        parsed.toString(),
        { signal: ac.signal },
        {
          timeoutMs: 60_000,
          // A long video keeps streaming past the timeout; the client
          // closing the connection aborts it instead.
          timeoutCoversBody: false,
          maxRedirects: 5,
          allowedContentTypes: [
            'video/',
            'application/octet-stream',
            'binary/octet-stream',
          ],
          ignoreOptOut: true,
        }
      );
    } catch (err) {
      if (err instanceof SafeFetchError) {
        return res.status(err.status).send(err.message);
      }
      if (ac.signal.aborted) return;
      return res.status(502).send('Upstream error');
    }

    if (!r.ok && r.status !== 206) {
      await r.body?.cancel().catch(() => undefined);
      return res.status(r.status >= 400 ? r.status : 502).send('Upstream error');
    }

    // Never pass the upstream type through: this response is served from
    // the app's own origin.
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');

    const contentRange = r.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    const len = r.headers.get('content-length');
    if (len) res.setHeader('Content-Length', len);

    const acceptRanges = r.headers.get('accept-ranges') ?? 'bytes';
    res.setHeader('Accept-Ranges', acceptRanges);

    if (r.status === 206) res.status(206); // Partial Content for range responses

    if (!r.body) {
      return res.end();
    }

    try {
      await pump(Readable.fromWeb(r.body as any), res);
    } catch (err) {}
  }
}
