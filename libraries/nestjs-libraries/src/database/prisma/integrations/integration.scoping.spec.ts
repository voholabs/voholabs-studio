jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository',
  () => ({ IntegrationRepository: class {} })
);
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}) },
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));

import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';

// A plug or a group is only written for ids that belong to the caller's
// workspace.
const setup = () => {
  const repository: any = {
    getIntegrationById: jest.fn(async (org: string, id: string) =>
      org === 'org-1' && id === 'int-1' ? { id, providerIdentifier: 'x' } : null
    ),
    getCustomerById: jest.fn(async (org: string, id: string) =>
      org === 'org-1' && id === 'cus-1' ? { id } : null
    ),
    createOrUpdatePlug: jest.fn(async () => ({ activated: true })),
    updateIntegrationGroup: jest.fn(async () => ({ id: 'int-1' })),
  };
  const service: any = Object.create(IntegrationService.prototype);
  service._integrationRepository = repository;
  service.assertCanSetPlug = jest.fn(async () => undefined);
  return { service: service as IntegrationService, repository };
};

describe('plug scoping', () => {
  it('saves a plug for an integration of the workspace', async () => {
    const { service, repository } = setup();
    await expect(
      service.createOrUpdatePlug('org-1', 'int-1', { func: 'f' } as any)
    ).resolves.toEqual({ activated: true });
    expect(repository.createOrUpdatePlug).toHaveBeenCalled();
  });

  it('refuses an integration of another workspace', async () => {
    const { service, repository } = setup();
    await expect(
      service.createOrUpdatePlug('org-2', 'int-1', { func: 'f' } as any)
    ).rejects.toMatchObject({ status: 404 });
    expect(repository.createOrUpdatePlug).not.toHaveBeenCalled();
  });
});

describe('group scoping', () => {
  it('moves an integration into a group of the workspace', async () => {
    const { service, repository } = setup();
    await service.updateIntegrationGroup('org-1', 'int-1', 'cus-1');
    expect(repository.updateIntegrationGroup).toHaveBeenCalledWith(
      'org-1',
      'int-1',
      'cus-1'
    );
  });

  it('refuses a group of another workspace', async () => {
    const { service, repository } = setup();
    await expect(
      service.updateIntegrationGroup('org-2', 'int-1', 'cus-1')
    ).rejects.toMatchObject({ status: 404 });
    expect(repository.updateIntegrationGroup).not.toHaveBeenCalled();
  });

  it('still clears the group when none is given', async () => {
    const { service, repository } = setup();
    await service.updateIntegrationGroup('org-1', 'int-1', '');
    expect(repository.updateIntegrationGroup).toHaveBeenCalledWith(
      'org-1',
      'int-1',
      ''
    );
  });
});
