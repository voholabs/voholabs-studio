import 'reflect-metadata';

// The access helpers are imported by repositories and middleware that Nest
// builds at boot. If one of those imports leads back to a provider file while
// it is still loading, that provider's constructor metadata holds `undefined`
// and Nest stops with "can't resolve dependencies". Node loads files in the
// order they are first required, so each case starts from a file a real boot
// can reach first and then checks the providers along the chain.

const prisma = '@gitroom/nestjs-libraries/database/prisma';

// The files a boot may load before the providers below.
const entries = [
  `${prisma}/organizations/organization.repository`,
  `${prisma}/subscriptions/trial`,
  `${prisma}/oauth/oauth.repository`,
  `${prisma}/posts/posts.repository`,
  '@gitroom/nestjs-libraries/chat/mcp.paywall',
];

// Each provider and the file it is exported from.
const providers: Array<[string, string]> = [
  [`${prisma}/notifications/notification.service`, 'NotificationService'],
  [`${prisma}/wallet/wallet.service`, 'WalletService'],
  [`${prisma}/organizations/organization.repository`, 'OrganizationRepository'],
  [`${prisma}/organizations/organization.service`, 'OrganizationService'],
  [`${prisma}/oauth/oauth.repository`, 'OAuthRepository'],
  [`${prisma}/posts/posts.repository`, 'PostsRepository'],
  [`${prisma}/subscriptions/subscription.service`, 'SubscriptionService'],
  [`${prisma}/subscriptions/base.plan.repository`, 'BasePlanRepository'],
];

const missingParams = (entry: string) => {
  const missing: string[] = [];
  jest.isolateModules(() => {
    require(entry);
    for (const [file, name] of providers) {
      const provider = require(file)[name];
      expect(provider).toBeDefined();
      const params: unknown[] =
        Reflect.getMetadata('design:paramtypes', provider) || [];
      // A compiled build records an unresolved class as `undefined`. These
      // specs compile each file on its own (isolatedModules), which records
      // it as `Object` instead; no constructor below takes a plain Object.
      params.forEach((param, index) => {
        if (param === undefined || param === Object) {
          missing.push(`${name} [${index}]`);
        }
      });
    }
  });
  return missing;
};

describe('provider metadata whatever file loads first', () => {
  it.each(entries)('has every constructor parameter after %s', (entry) => {
    expect(missingParams(entry)).toEqual([]);
  });
});
