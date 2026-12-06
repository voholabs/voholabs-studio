jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/posts/posts.service',
  () => ({
    PostsService: class {},
  })
);
jest.mock('@gitroom/nestjs-libraries/track/track.service', () => ({
  TrackService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/agent/agent.graph.insert.service', () => ({
  AgentGraphInsertService: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/automations/automation.service',
  () => ({ AutomationService: class {} })
);

import { PublicController } from '@gitroom/backend/api/routes/public.controller';

describe('PublicController.getPreview', () => {
  it('returns only what the preview page shows', async () => {
    const row = {
      id: 'p1',
      organizationId: 'org-1',
      publishDate: new Date('2026-01-01'),
      content: '<p>hi</p>',
      image: '[]',
      creationMethod: 'HUMAN',
      settings: '{"secret":"x"}',
      releaseURL: 'https://example.com/1',
      releaseId: 'r1',
      error: 'boom',
      batchId: 'b1',
      automationId: 'a1',
      childrenPost: [] as unknown[],
      integration: {
        id: 'i1',
        name: 'Chan',
        picture: 'pic',
        providerIdentifier: 'x',
        profile: 'chan',
        token: 'token',
        refreshToken: 'refresh',
      },
    };
    const posts: any = {
      getPostsRecursively: jest.fn(async () => [row]),
      describeTarget: jest.fn(async () => null),
      describeArticle: jest.fn(() => null),
    };
    const controller = new PublicController(
      {} as any,
      {} as any,
      posts,
      {} as any
    );

    const [preview] = await controller.getPreview('p1');

    expect(Object.keys(preview).sort()).toEqual(
      [
        'article',
        'content',
        'creationMethod',
        'id',
        'image',
        'integration',
        'organizationId',
        'publishDate',
        'target',
      ].sort()
    );
    expect(preview.integration).toEqual({
      id: 'i1',
      name: 'Chan',
      picture: 'pic',
      providerIdentifier: 'x',
      profile: 'chan',
    });
  });
});
