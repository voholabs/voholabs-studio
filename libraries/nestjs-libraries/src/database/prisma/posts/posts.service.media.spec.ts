jest.mock('@gitroom/nestjs-libraries/dtos/posts/create.post.dto', () => ({}));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/media/media.service',
  () => ({
    MediaService: class {},
  })
);
jest.mock('@gitroom/nestjs-libraries/short-linking/short.link.service', () => ({
  ShortLinkService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/openai/openai.service', () => ({
  OpenaiService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}) },
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));
jest.mock('@gitroom/nestjs-libraries/track/product.analytics', () => ({
  captureOrgEvent: jest.fn(),
}));
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/post-revisions/post-revision.service',
  () => ({ PostRevisionService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.alert',
  () => ({
    walletAlert: jest.fn(async () => undefined),
  })
);
jest.mock('@sentry/nestjs', () => ({ metrics: { count: jest.fn() } }));
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';

// A media id on a post resolves inside the post's workspace.
describe('PostsService.updateMedia', () => {
  const setup = () => {
    const media: any = {
      getMediaByIdForOrg: jest.fn(async (orgId: string, id: string) =>
        id === 'm1' && orgId === 'org-1'
          ? { id, name: 'a.png', path: 'https://cdn.example.com/a.png' }
          : null
      ),
    };
    const service: any = Object.create(PostsService.prototype);
    service._mediaService = media;
    service._postRepository = { updateImages: jest.fn() };
    return { service: service as PostsService, media };
  };

  it('looks the media up in the given workspace', async () => {
    const { service, media } = setup();
    const result = await service.updateMedia(
      'p1',
      [{ id: 'm1' }],
      false,
      'org-1'
    );
    expect(media.getMediaByIdForOrg).toHaveBeenCalledWith('org-1', 'm1');
    expect(result).toHaveLength(1);
  });

  it('drops media that belongs to another workspace', async () => {
    const { service } = setup();
    const result = await service.updateMedia(
      'p1',
      [{ id: 'm1' }],
      false,
      'org-2'
    );
    expect(result).toEqual([]);
  });
});
