import { AuthProviderManager } from '@gitroom/backend/services/auth/providers/providers.manager';

describe('AuthProviderManager.getProvider', () => {
  it('answers 400 for a provider that does not exist', () => {
    const manager = new AuthProviderManager({ get: jest.fn() } as any);
    expect.assertions(1);
    try {
      manager.getProvider('nope');
    } catch (e: any) {
      expect(e.getStatus()).toBe(400);
    }
  });
});
