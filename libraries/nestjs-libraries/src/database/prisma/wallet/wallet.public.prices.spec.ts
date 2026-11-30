// The public price list: the price rows and top-up rules, read once a minute.
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.service',
  () => ({ WalletService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.research.prices.service',
  () => ({ WalletResearchPricesService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.plus.service',
  () => ({ WalletPlusService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/base.plan.service',
  () => ({ BasePlanService: class {} })
);

import {
  PUBLIC_PRICES_TTL_MS,
  WalletPublicPricesService,
} from '@gitroom/nestjs-libraries/database/prisma/wallet/wallet.public.prices.service';

const SECTIONS = [
  {
    key: 'channels',
    actions: [{ key: 'x.post', provider: 'x', price: 225, billing: 'PER_USE' }],
  },
];

const RESEARCH = [
  {
    id: 'reviews',
    title: 'Reviews',
    summary: 'What customers say',
    runs: 2,
    low: 90,
    high: 150,
  },
];

const PLUS_OFFER = {
  currency: 'USD',
  creditsPerPeriod: 400,
  periodDays: 30,
  topUpCreditsPerUnit: 19,
  intervals: [
    {
      interval: 'month',
      price: 1900,
      releases: 1,
      pricePerRelease: 1900,
      savingPercent: 9,
    },
  ],
};

const BASE_OFFER = {
  currency: 'GBP',
  monthly: 900,
  yearly: 5900,
  trialDays: 7,
  trialLimits: { channels: 10, postsPerMonth: 100 },
};

const build = (
  overrides: Record<string, any> = {},
  research: Record<string, any> = {},
  plusOffer: any = PLUS_OFFER,
  baseOffer: any = BASE_OFFER
) => {
  const wallet = {
    priceSections: jest.fn(async () => SECTIONS),
    topUpRules: jest.fn(async () => ({
      minAmount: 500,
      options: [500, 1000],
      creditsPerUnit: 100,
      autoOptions: [1000],
      capOptions: [5000],
      defaultThreshold: 100,
    })),
    currency: jest.fn(async () => 'USD'),
    rates: jest.fn(async () => ({
      currency: 'USD',
      creditsPerUnit: 100,
      defaultMultiplierBp: 15789,
      defaultMultiplier: 1.5789,
    })),
    ...overrides,
  };
  const plus = { offer: jest.fn(async () => plusOffer) };
  const basePlan = { offer: jest.fn(async () => baseOffer) };
  const integrations = {
    socialProviders: jest.fn(() => [
      { identifier: 'x', name: 'X' },
      { identifier: 'tiktok', name: 'TikTok' },
    ]),
  };
  const researchPrices = {
    prices: jest.fn(async () => ({ groups: RESEARCH })),
    ...research,
  };
  return {
    wallet,
    service: new WalletPublicPricesService(
      wallet as any,
      integrations as any,
      researchPrices as any,
      plus as any,
      basePlan as any
    ),
  };
};

describe('WalletPublicPricesService', () => {
  afterEach(() => jest.useRealTimers());

  it('returns the price rows, the rate and the top-up choices only', async () => {
    const { service } = build();
    expect(await service.prices()).toEqual({
      currency: 'USD',
      creditsPerUnit: 100,
      defaultMultiplierBp: 15789,
      topUp: { minAmount: 500, options: [500, 1000] },
      sections: SECTIONS,
      channels: [
        { identifier: 'x', name: 'X' },
        { identifier: 'tiktok', name: 'TikTok' },
      ],
      research: RESEARCH,
      plus: PLUS_OFFER,
      base: BASE_OFFER,
    });
  });

  it('gives the markup from its setting, and null without it', async () => {
    const { service } = build({
      rates: jest.fn(async () => {
        throw new Error('Billing setting default_multiplier_bp is not configured');
      }),
    });
    expect(await service.prices()).toMatchObject({ defaultMultiplierBp: null });
    const other = build({
      rates: jest.fn(async () => ({ defaultMultiplierBp: 12000 })),
    });
    expect(await other.service.prices()).toMatchObject({
      defaultMultiplierBp: 12000,
    });
  });

  it('shows no Plus when it is not offered', async () => {
    const { service } = build({}, {}, null);
    expect(await service.prices()).toMatchObject({ plus: null });
  });

  it('shows no base plan when it is not offered', async () => {
    const { service } = build({}, {}, PLUS_OFFER, null);
    expect(await service.prices()).toMatchObject({ base: null });
  });

  it('still lists prices without the research data', async () => {
    const { service } = build(
      {},
      {
        prices: jest.fn(async () => {
          throw new Error('gateway down');
        }),
      }
    );
    expect(await service.prices()).toMatchObject({
      sections: SECTIONS,
      research: [],
    });
  });

  it('reads the database once a minute', async () => {
    jest.useFakeTimers();
    const { service, wallet } = build();
    await service.prices();
    await service.prices();
    expect(wallet.priceSections).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(PUBLIC_PRICES_TTL_MS + 1);
    await service.prices();
    expect(wallet.priceSections).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed read', async () => {
    const priceSections = jest
      .fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue(SECTIONS);
    const { service } = build({ priceSections });
    await expect(service.prices()).rejects.toThrow('db down');
    await expect(service.prices()).resolves.toMatchObject({
      sections: SECTIONS,
    });
  });

  it('still lists prices when the top-up settings are missing', async () => {
    const { service } = build({
      topUpRules: jest.fn(async () => {
        throw new Error('not configured');
      }),
      currency: jest.fn(async () => {
        throw new Error('not configured');
      }),
    });
    expect(await service.prices()).toMatchObject({
      currency: null,
      creditsPerUnit: null,
      topUp: null,
      sections: SECTIONS,
    });
  });
});
