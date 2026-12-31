import { ENABLED_PROVIDERS } from '@gitroom/nestjs-libraries/integrations/enabled.providers';
import {
  IntegrationManager,
  socialIntegrationList,
} from '@gitroom/nestjs-libraries/integrations/integration.manager';

describe('getLinkableSocialsIntegrations', () => {
  const linkable = new IntegrationManager().getLinkableSocialsIntegrations();

  it('offers the channels the Add Channel screen connects with a redirect', () => {
    expect([...linkable].sort()).toEqual(
      ENABLED_PROVIDERS.filter((p) => p !== 'sanity').sort()
    );
  });

  it('leaves out the channels shown as coming soon', () => {
    const comingSoon = socialIntegrationList
      .map((p) => p.identifier)
      .filter((p) => !ENABLED_PROVIDERS.includes(p));
    expect(comingSoon).toContain('tiktok-business');
    expect(linkable.filter((p) => comingSoon.includes(p))).toEqual([]);
  });
});
