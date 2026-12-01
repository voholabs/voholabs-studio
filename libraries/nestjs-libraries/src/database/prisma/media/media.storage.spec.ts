jest.mock('@gitroom/nestjs-libraries/openai/openai.service', () => ({
  OpenaiService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/videos/video.manager', () => ({
  VideoManager: class {},
}));
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}), createProcessor: () => null },
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.storage.service',
  () => ({ WalletStorageService: class {} })
);

import { HttpException } from '@nestjs/common';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { storeBufferAsMedia } from '@gitroom/nestjs-libraries/chat/tools/media.upload.helper';
import { walletPaymentRequired } from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.service';
import { pricing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { getMaxSize } from '@gitroom/nestjs-libraries/upload/custom.upload.validation';
import { AUDIO_ATTACHMENT_ERROR } from '@gitroom/helpers/utils/valid.url.path';

// MediaService.assertStorage with stub services: which organizations pay for
// storage from the wallet, and that a refused upload is never stored.

const MB = 1024 * 1024;
const FREE_PLAN = { cancelAt: new Date(Date.now() - 86_400_000) };
const PAID_PLAN = {
  subscriptionTier: 'PRO',
  cancelAt: null,
  isLifetime: false,
};

const build = (opts: {
  subscription: any;
  liftsCap?: boolean;
  used?: number;
  refuse?: boolean;
}) => {
  const repository = {
    getStorageUsed: jest.fn(async () => opts.used ?? 0),
    saveFile: jest.fn(async () => ({ id: 'm1', path: '/m1.png' })),
  } as any;
  const subscriptions = {
    getSubscriptionByOrganizationId: jest.fn(async () => opts.subscription),
  } as any;
  const walletStorage = {
    liftsCap: jest.fn(async () => !!opts.liftsCap),
    rule: jest.fn(async () => ({
      price: 20,
      unitBytes: 1024 * MB,
      freeUnits: 2,
    })),
    payForUpload: jest.fn(async () => {
      if (opts.refuse) {
        throw walletPaymentRequired('Not enough credits to store this file.');
      }
      return 1;
    }),
  } as any;
  const service = new MediaService(
    repository,
    {} as any,
    subscriptions,
    {} as any,
    walletStorage
  );
  return { service, repository, walletStorage };
};

describe('MediaService.assertStorage', () => {
  it('holds a free organization without a wallet to the plan cap (413)', async () => {
    const cap = pricing.FREE.storage_mb * MB;
    const { service, walletStorage } = build({
      subscription: FREE_PLAN,
      used: cap - MB,
    });
    await expect(service.assertStorage('org-1', MB / 2)).resolves.toBe(
      undefined
    );
    const refused = await service
      .assertStorage('org-1', 2 * MB)
      .catch((err) => err);
    expect(refused).toBeInstanceOf(HttpException);
    expect(refused.getStatus()).toBe(413);
    expect(walletStorage.payForUpload).not.toHaveBeenCalled();
  });

  it('never charges a paid plan', async () => {
    const { service, walletStorage } = build({
      subscription: PAID_PLAN,
      liftsCap: true,
    });
    await service.assertStorage('org-1', 10 * MB);
    expect(walletStorage.payForUpload).not.toHaveBeenCalled();
  });

  it('has a wallet organization pay for the upload instead of the cap', async () => {
    const { service, walletStorage } = build({
      subscription: FREE_PLAN,
      liftsCap: true,
      used: 100 * 1024 * MB,
    });
    await service.assertStorage('org-1', 10 * MB);
    expect(walletStorage.payForUpload).toHaveBeenCalledWith(
      'org-1',
      10 * MB,
      {}
    );
    await service.assertStorage('org-1', 10 * MB, { charge: false });
    expect(walletStorage.payForUpload).toHaveBeenLastCalledWith(
      'org-1',
      10 * MB,
      { charge: false }
    );
  });

  it('saving a file charges nothing', async () => {
    const { service, walletStorage } = build({
      subscription: FREE_PLAN,
      liftsCap: true,
    });
    await service.saveFile('org-1', 'a.png', '/a.png', 'a.png', 5 * MB);
    expect(walletStorage.payForUpload).not.toHaveBeenCalled();
  });
});

describe('MediaService.assertStorage on the scheduler-only plans', () => {
  const future = new Date(Date.now() + 30 * 86_400_000);
  const BASE_WINDOW = {
    subscriptionTier: 'BASE',
    cancelAt: new Date('2099-01-01T00:00:00Z'),
    identifier: 'abcde',
  };
  const TRIAL = {
    subscriptionTier: 'TRIAL',
    cancelAt: future,
    provider: 'studio-stripe',
  };
  const LEGACY_EXPIRED = {
    subscriptionTier: 'ULTIMATE',
    cancelAt: new Date(Date.now() - 86_400_000),
  };

  it.each([
    ['an active BASE row', BASE_WINDOW],
    ['an active TRIAL row', TRIAL],
    ['an expired legacy row', LEGACY_EXPIRED],
  ])('has %s pay from the wallet above the cap, as the free plan does', async (_name, subscription) => {
    const { service, walletStorage } = build({
      subscription,
      liftsCap: true,
      used: 3 * 1024 * MB,
    });
    await expect(service.assertStorage('org-1', 10 * MB)).resolves.toBe(undefined);
    expect(walletStorage.payForUpload).toHaveBeenCalledWith('org-1', 10 * MB, {});
  });

  it.each([
    ['an active BASE row', BASE_WINDOW],
    ['an active TRIAL row', TRIAL],
    ['an expired legacy row', LEGACY_EXPIRED],
  ])('holds %s without a wallet to the free plan cap (413)', async (_name, subscription) => {
    const { service, walletStorage } = build({
      subscription,
      used: pricing.FREE.storage_mb * MB - MB,
    });
    const refused = await service.assertStorage('org-1', 2 * MB).catch((err) => err);
    expect(refused.getStatus()).toBe(413);
    expect(walletStorage.payForUpload).not.toHaveBeenCalled();
  });

  it('never charges an active legacy row', async () => {
    const { service, walletStorage } = build({
      subscription: { subscriptionTier: 'ULTIMATE', cancelAt: null },
      liftsCap: true,
    });
    await service.assertStorage('org-1', 10 * MB);
    expect(walletStorage.payForUpload).not.toHaveBeenCalled();
  });
});

describe('MediaService.storageUsage', () => {
  it('reports the plan cap for a free organization without a wallet', async () => {
    const { service } = build({ subscription: FREE_PLAN, used: 5 * MB });
    await expect(service.storageUsage('org-1')).resolves.toEqual({
      used: 5 * MB,
      limit: pricing.FREE.storage_mb * MB,
      included: null,
    });
  });

  it('reports the paid plan cap', async () => {
    const { service } = build({ subscription: PAID_PLAN, liftsCap: true });
    const usage = await service.storageUsage('org-1');
    expect(usage.limit).toBe(pricing.PRO.storage_mb * MB);
  });

  it('has no cap for a wallet organization, with what is included', async () => {
    const { service } = build({
      subscription: FREE_PLAN,
      liftsCap: true,
      used: 3 * 1024 * MB,
    });
    await expect(service.storageUsage('org-1')).resolves.toEqual({
      used: 3 * 1024 * MB,
      limit: null,
      included: 2 * 1024 * MB,
    });
  });
});

describe('storeBufferAsMedia when the wallet cannot pay', () => {
  // A 1x1 PNG.
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  );

  it('does not store the file and says to top up', async () => {
    const { service, repository } = build({
      subscription: FREE_PLAN,
      liftsCap: true,
      refuse: true,
    });
    const storage = { uploadFile: jest.fn() } as any;
    const result = await storeBufferAsMedia({
      storage,
      mediaService: service,
      organizationId: 'org-1',
      buffer: PNG,
    });
    expect(result.error).toContain('Not enough credits to store this file.');
    expect(result.error).toContain('/wallet');
    expect(storage.uploadFile).not.toHaveBeenCalled();
    expect(repository.saveFile).not.toHaveBeenCalled();
  });
});

describe('storeBufferAsMedia with an mp3', () => {
  // An ID3 header and one MPEG audio frame header: sniffed as audio/mpeg.
  const MP3 = Buffer.concat([
    Buffer.from('ID3'),
    Buffer.from([3, 0, 0, 0, 0, 0, 0]),
    Buffer.from([0xff, 0xfb, 0x90, 0x64]),
    Buffer.alloc(400),
  ]);
  const storage = () =>
    ({
      uploadFile: jest.fn(async (file: any) => ({
        originalname: file.originalname,
        path: `/uploads/${file.originalname}`,
      })),
    } as any);

  it('stores it as audio and has the wallet pay for it like any upload', async () => {
    const { service, repository, walletStorage } = build({
      subscription: FREE_PLAN,
      liftsCap: true,
    });
    const uploads = storage();
    const result = await storeBufferAsMedia({
      storage: uploads,
      mediaService: service,
      organizationId: 'org-1',
      buffer: MP3,
      fileName: 'voice-over.mp3',
    });
    expect(result.error).toBeUndefined();
    expect(uploads.uploadFile).toHaveBeenCalledWith(
      expect.objectContaining({
        mimetype: 'audio/mpeg',
        originalname: 'voice-over.mp3',
      })
    );
    expect(walletStorage.payForUpload).toHaveBeenCalledWith(
      'org-1',
      MP3.length,
      {}
    );
    expect(repository.saveFile).toHaveBeenCalledWith(
      'org-1',
      'voice-over.mp3',
      '/uploads/voice-over.mp3',
      undefined,
      MP3.length,
      'audio'
    );
  });

  it('is held to the free plan storage cap', async () => {
    const { service, repository } = build({
      subscription: FREE_PLAN,
      used: pricing.FREE.storage_mb * MB,
    });
    const uploads = storage();
    const result = await storeBufferAsMedia({
      storage: uploads,
      mediaService: service,
      organizationId: 'org-1',
      buffer: MP3,
    });
    expect(result.error).toContain('media library is full');
    expect(uploads.uploadFile).not.toHaveBeenCalled();
    expect(repository.saveFile).not.toHaveBeenCalled();
  });

  it('is refused, and not stored, when it is about to become a post attachment', async () => {
    const { service, repository, walletStorage } = build({
      subscription: PAID_PLAN,
    });
    const uploads = storage();
    const result = await storeBufferAsMedia({
      storage: uploads,
      mediaService: service,
      organizationId: 'org-1',
      buffer: MP3,
      postAttachment: true,
    });
    expect(result.error).toBe(AUDIO_ATTACHMENT_ERROR);
    expect(uploads.uploadFile).not.toHaveBeenCalled();
    expect(walletStorage.payForUpload).not.toHaveBeenCalled();
    expect(repository.saveFile).not.toHaveBeenCalled();
  });

  it('has a 50 MB size cap', () => {
    expect(getMaxSize('audio/mpeg')).toBe(50 * MB);
  });
});
