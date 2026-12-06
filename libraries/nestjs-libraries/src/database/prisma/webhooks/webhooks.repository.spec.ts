import { WebhooksRepository } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.repository';

// Only integrations of the workspace are connected to a webhook.
describe('WebhooksRepository.createWebhook', () => {
  const setup = () => {
    const model: any = {
      webhooks: {
        upsert: jest.fn(async () => ({ id: 'wh-1' })),
        update: jest.fn(async () => ({})),
      },
      integration: {
        findMany: jest.fn(async ({ where }: any) =>
          where.id.in
            .filter((id: string) => id === 'mine')
            .map((id: string) => ({ id }))
        ),
      },
    };
    return {
      model,
      repository: new WebhooksRepository({ model } as any, { model } as any),
    };
  };

  it('connects the integrations of the workspace and leaves out the rest', async () => {
    const { repository, model } = setup();
    await repository.createWebhook('org-1', {
      id: 'wh-1',
      name: 'n',
      url: 'https://example.com',
      integrations: [{ id: 'mine' }, { id: 'theirs' }],
    } as any);

    expect(model.integration.findMany.mock.calls[0][0].where).toEqual({
      id: { in: ['mine', 'theirs'] },
      organizationId: 'org-1',
    });
    expect(
      model.webhooks.update.mock.calls[0][0].data.integrations.create
    ).toEqual([{ integrationId: 'mine' }]);
  });
});
