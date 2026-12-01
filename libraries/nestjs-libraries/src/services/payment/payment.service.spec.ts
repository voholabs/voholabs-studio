jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);

import { PaymentService } from '@gitroom/nestjs-libraries/services/payment/payment.service';

// Account deletion against stub providers: which ones are asked to cancel.

const setup = (row: { provider: string } | null) => {
  const providers = ['stripe', 'revenuecat'].map((name) => ({
    name,
    provider: { cancelAllSubscriptions: jest.fn(async () => undefined) },
  }));
  const manager = {
    getProviders: jest.fn(() => providers),
    getProvider: jest.fn(() => {
      throw new Error('getProvider is not used for a deletion');
    }),
  };
  const subscriptions = {
    getSubscriptionByOrganizationId: jest.fn(async () => row),
  };
  const service = new PaymentService(manager as any, subscriptions as any);
  const asked = () =>
    providers
      .filter(({ provider }) => provider.cancelAllSubscriptions.mock.calls.length)
      .map(({ name }) => name);
  return { service, asked };
};

describe('PaymentService.cancelAllSubscriptions', () => {
  it('asks only the provider the subscription row names', async () => {
    const { service, asked } = setup({ provider: 'stripe' });
    await service.cancelAllSubscriptions('org-1');
    expect(asked()).toEqual(['stripe']);
  });

  it('asks every provider when there is no row', async () => {
    const { service, asked } = setup(null);
    await service.cancelAllSubscriptions('org-1');
    expect(asked()).toEqual(['stripe', 'revenuecat']);
  });

  it('asks every provider, without failing, when the row names no payment provider', async () => {
    const { service, asked } = setup({ provider: 'studio-stripe' });
    await expect(service.cancelAllSubscriptions('org-1')).resolves.toBeUndefined();
    expect(asked()).toEqual(['stripe', 'revenuecat']);
  });
});
