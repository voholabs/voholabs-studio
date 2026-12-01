import { readFileSync } from 'fs';
import { join } from 'path';
import { mcpPaymentRequired } from '@gitroom/nestjs-libraries/chat/mcp.paywall';

const past = new Date(Date.now() - 86400000);
const future = new Date(Date.now() + 86400000);
const expired = { subscriptionTier: 'ULTIMATE', cancelAt: past };
const plus = {
  plusSubscriptionId: 'sub_plus',
  plusStatus: 'active',
  plusPeriodEnd: future,
  frozenAt: null,
};

const answer = (org: any) => {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
  return { answered: mcpPaymentRequired(org, res), res };
};

describe('mcpPaymentRequired', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    process.env = { ...OLD_ENV, FRONTEND_URL: 'https://studio.example.com' };
    delete process.env.PAYWALL_ENFORCED;
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.WINDOW_CARD_REQUIRED_FROM;
  });
  afterEach(() => {
    process.env = OLD_ENV;
  });

  it('turns nobody away with the paywall off', () => {
    for (const subscription of [
      expired,
      { subscriptionTier: 'TRIAL', cancelAt: past },
      null,
    ]) {
      const { answered, res } = answer({ id: 'o', subscription });
      expect(answered).toBe(false);
      expect(res.status).not.toHaveBeenCalled();
    }
  });

  it('answers a workspace without a plan with 402 once the paywall is on', () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const { answered, res } = answer({ id: 'o', subscription: expired });
    expect(answered).toBe(true);
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({
      error: 'payment_required',
      error_description: expect.stringContaining(
        'https://studio.example.com/trial-ended'
      ),
    });
  });

  it('answers a window without a card with 402 once the paywall is on', () => {
    const window = { subscriptionTier: 'BASE', provider: 'stripe', cancelAt: future };
    expect(answer({ id: 'o', subscription: window }).answered).toBe(false);
    process.env.PAYWALL_ENFORCED = 'true';
    const { answered, res } = answer({ id: 'o', subscription: window });
    expect(answered).toBe(true);
    expect(res.status).toHaveBeenCalledWith(402);
    process.env.WINDOW_CARD_REQUIRED_FROM = future.toISOString();
    expect(answer({ id: 'o', subscription: window }).answered).toBe(false);
  });

  it('words the 402 for the state: no plan, or a window without a card', () => {
    process.env.PAYWALL_ENFORCED = 'true';
    const window = {
      subscriptionTier: 'BASE',
      provider: 'stripe',
      cancelAt: new Date('2027-01-01T00:00:00.000Z'),
    };
    expect(answer({ id: 'o', subscription: expired }).res.json).toHaveBeenCalledWith({
      error: 'payment_required',
      error_description:
        'Your workspace has no active plan. Choose a plan at https://studio.example.com/trial-ended to carry on.',
    });
    expect(answer({ id: 'o', subscription: window }).res.json).toHaveBeenCalledWith({
      error: 'payment_required',
      error_description:
        'This workspace needs a card on file to keep working. Add one at https://studio.example.com/trial-ended: nothing is charged before 1 January 2027.',
    });
  });

  it('lets an active row, no row and Plus through with the paywall on', () => {
    process.env.PAYWALL_ENFORCED = 'true';
    for (const org of [
      { id: 'o', subscription: { ...expired, cancelAt: null } },
      { id: 'o', subscription: { subscriptionTier: 'BASE', cancelAt: null } },
      {
        id: 'o',
        subscription: {
          subscriptionTier: 'BASE',
          provider: 'studio-stripe-window',
          cancelAt: future,
        },
      },
      { id: 'o', subscription: { subscriptionTier: 'BASE', cancelAt: future }, wallet: plus },
      { id: 'o', subscription: null },
      { id: 'o', subscription: expired, wallet: plus },
    ]) {
      expect(answer(org).answered).toBe(false);
    }
  });
});

// Every MCP route that serves a workspace checks its plan before the rate
// limit; only the self-hosted relay, which has no workspace here, does not.
describe('start.mcp paywall wiring', () => {
  const source = readFileSync(join(__dirname, 'start.mcp.ts'), 'utf8');

  it('checks the plan wherever a workspace is rate limited', () => {
    const limited = source.match(/await rateLimited\((auth|req\.auth),/g) || [];
    const checked =
      source.match(/mcpPaymentRequired\((auth|req\.auth), res\)/g) || [];
    expect(limited.length).toBe(4);
    expect(checked.length).toBe(limited.length);
  });
});
