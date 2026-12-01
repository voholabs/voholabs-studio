// The paywall at /trial-ended: what a workspace without a plan sees for each
// state of GET /base-plan, and the browser's return from Stripe Checkout.
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' } }),
}));
jest.mock('@gitroom/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, text: string, values: Record<string, any> = {}) =>
      String(text || '').replace(/{{(\w+)}}/g, (_m, k) =>
        String(values[k] ?? '')
      ),
}));
jest.mock('@gitroom/react/helpers/variable.context', () => ({
  useVariables: () => ({ isSecured: true }),
}));
jest.mock('@gitroom/frontend/components/layout/layout.context', () => ({
  setCookie: jest.fn(),
}));
jest.mock('@gitroom/frontend/components/new-layout/logo', () => ({
  Logo: () => <div>Logo</div>,
}));
jest.mock('posthog-js', () => ({ __esModule: true, default: { reset: jest.fn() } }));
// The account deletion of Settings, reused as it is.
const deleteAccount = jest.fn();
jest.mock('@gitroom/frontend/components/settings/delete-account.component', () => ({
  __esModule: true,
  default: (props: any) => {
    deleteAccount(props);
    return <button type="button">Delete Account</button>;
  },
}));

let params = new URLSearchParams();
const replace = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace, push: jest.fn() }),
  useSearchParams: () => params,
}));

let plan: any;
const mutate = jest.fn(async (next?: any) => {
  if (next) plan = next;
});
const checkout = jest.fn();
const confirm = jest.fn();
const portal = jest.fn();
let workspaces: any[] = [];
jest.mock('@gitroom/frontend/components/base-plan/base.plan.hooks', () => ({
  BASE_PLAN_KEY: 'base-plan',
  useBasePlan: () => ({ data: plan, error: undefined, mutate }),
  useBasePlanSelf: () => ({ data: { orgId: 'org-1' } }),
  useBasePlanWorkspaces: () => ({ data: workspaces }),
  useBasePlanActions: () => ({
    // The terms read again right before a window's Checkout: unchanged.
    plan: jest.fn(async () => ({ ok: true, status: 200, body: plan })),
    checkout,
    confirm,
    portal,
    cancel: jest.fn(),
    resume: jest.fn(),
    switchWorkspace: jest.fn(async () => ({ ok: true, body: {} })),
    logout: jest.fn(async () => ({ ok: true, body: {} })),
  }),
}));

import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  BasePlanPage,
  paywallView,
} from '@gitroom/frontend/components/base-plan/base.plan.page';

const OFFER = {
  currency: 'GBP',
  monthly: 900,
  yearly: 5900,
  trialDays: 7,
  trialLimits: { channels: 10, postsPerMonth: 100 },
};
const NEW_SIGNUP = {
  state: 'none',
  blocked: true,
  endsAt: null,
  offer: OFFER,
  trialEligible: true,
  subscription: null,
  refused: null,
};

// An existing workspace in its free period without a card on file.
const CARD_NEEDED = {
  state: 'card_needed',
  blocked: true,
  endsAt: '2027-01-01T00:00:00.000Z',
  offer: OFFER,
  trialEligible: false,
  subscription: null,
  refused: null,
  windowSubscribed: false,
  firstChargeAt: '2027-01-01T00:00:00.000Z',
};

beforeEach(() => {
  params = new URLSearchParams();
  plan = undefined;
  workspaces = [];
  replace.mockReset();
  mutate.mockClear();
  checkout.mockReset();
  confirm.mockReset();
  portal.mockReset();
});

describe('paywallView', () => {
  it('picks a view for every state', () => {
    expect(paywallView(undefined, 'none')).toBe('loading');
    expect(paywallView(NEW_SIGNUP as any, 'confirming')).toBe('confirming');
    expect(paywallView(NEW_SIGNUP as any, 'none')).toBe('start_trial');
    expect(
      paywallView({ ...NEW_SIGNUP, trialEligible: false } as any, 'none')
    ).toBe('ended');
    expect(paywallView({ ...NEW_SIGNUP, offer: null } as any, 'none')).toBe(
      'unavailable'
    );
    expect(
      paywallView(
        {
          ...NEW_SIGNUP,
          subscription: { status: 'past_due', paymentFailed: true },
        } as any,
        'none'
      )
    ).toBe('payment_failed');
    expect(
      paywallView({ ...NEW_SIGNUP, state: 'trial', blocked: false } as any, 'success')
    ).toBe('started');
    expect(
      paywallView({ ...NEW_SIGNUP, state: 'plus', blocked: false } as any, 'none')
    ).toBe('active');
    expect(paywallView(NEW_SIGNUP as any, 'success')).toBe('processing');
    expect(paywallView(NEW_SIGNUP as any, 'failed')).toBe('return_failed');
    expect(paywallView(undefined, 'failed')).toBe('return_failed');
    expect(
      paywallView({ ...NEW_SIGNUP, refused: 'card_in_use' } as any, 'success')
    ).toBe('start_trial');
    expect(paywallView(CARD_NEEDED as any, 'none')).toBe('add_card');
    expect(
      paywallView({ ...CARD_NEEDED, refused: 'card_in_use' } as any, 'success')
    ).toBe('add_card');
    expect(paywallView({ ...CARD_NEEDED, offer: null } as any, 'none')).toBe(
      'unavailable'
    );
    expect(
      paywallView(
        { ...CARD_NEEDED, state: 'window', blocked: false, windowSubscribed: true } as any,
        'success'
      )
    ).toBe('started');
  });
});

describe('Paywall page', () => {
  it('offers the trial with prices and caps from the API', async () => {
    plan = NEW_SIGNUP;
    const { container } = render(<BasePlanPage />);
    expect(screen.getByText('Start your 7 days free')).not.toBeNull();
    expect(container.textContent).toMatch(/£9/);
    expect(container.textContent).toMatch(/£59/);
    expect(container.textContent).toMatch(/up to 10 accounts/);
    expect(container.textContent).toMatch(/100 posts a month/);
    expect(container.textContent).toMatch(/Nothing is charged for 7 days/);
    // No em dashes and no exclamation marks in the copy.
    expect(container.textContent).not.toMatch(/[—!]/);

    checkout.mockResolvedValue({ ok: true, status: 200, body: { url: '' } });
    fireEvent.click(screen.getByRole('radio', { name: /Yearly/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start 7 days free' }));
    });
    expect(checkout).toHaveBeenCalledWith('year');
  });

  it('shows the API message when Checkout is refused', async () => {
    plan = NEW_SIGNUP;
    checkout.mockResolvedValue({
      ok: false,
      status: 409,
      body: { message: 'Studio is included with your Plus subscription.' },
    });
    render(<BasePlanPage />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start 7 days free' }));
    });
    expect(
      screen.getByText('Studio is included with your Plus subscription.')
    ).not.toBeNull();
  });

  it('offers a subscription without a trial once access has ended', () => {
    plan = {
      ...NEW_SIGNUP,
      trialEligible: false,
      endsAt: '2027-01-01T00:00:00.000Z',
    };
    const { container } = render(<BasePlanPage />);
    expect(
      screen.getByText('Subscribe to keep using Voholabs Studio')
    ).not.toBeNull();
    expect(container.textContent).toMatch(/ended on Jan 1, 2027/);
    expect(screen.getByRole('button', { name: 'Subscribe' })).not.toBeNull();
    expect(container.textContent).not.toMatch(/days free/);
    expect(container.textContent).toMatch(/Nothing is deleted/);
    expect(container.textContent).toMatch(/fail and show as failed/);
    expect(container.textContent).not.toMatch(/held|paused|resume/i);
  });

  it('asks a free period without a card for one, with no charge until its end', async () => {
    plan = CARD_NEEDED;
    workspaces = [
      { id: 'org-1', name: 'Mine' },
      { id: 'org-2', name: 'Team' },
    ];
    const { container } = render(<BasePlanPage />);
    expect(screen.getByText('Card needed')).not.toBeNull();
    expect(
      screen.getByText('Add a card to keep using Voholabs Studio')
    ).not.toBeNull();
    expect(container.textContent).toMatch(
      /Your workspace is free until Jan 1, 2027\. Nothing is charged before then\./
    );
    expect(container.textContent).toMatch(
      /No charge until Jan 1, 2027\. After that it is £9 a month until you cancel\./
    );
    expect(container.textContent).toMatch(
      /A card can pay for one Voholabs Studio account only\./
    );
    expect(container.textContent).toMatch(
      /Nothing is deleted\. Posts that come due while there is no card fail and show as failed in the calendar\./
    );
    expect(container.textContent).not.toMatch(/days free|trial/i);
    expect(container.textContent).not.toMatch(/[—!]/);
    // The same ways out as any blocked workspace.
    expect(screen.getByRole('button', { name: 'Team' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Log out' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Delete Account' })).not.toBeNull();

    checkout.mockResolvedValue({ ok: true, status: 200, body: { url: '' } });
    fireEvent.click(screen.getByRole('radio', { name: /Yearly/ }));
    expect(container.textContent).toMatch(/After that it is £59 a year/);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add card' }));
    });
    expect(checkout).toHaveBeenCalledWith('year');
  });

  it('says a card that was refused leaves the workspace waiting for one', () => {
    plan = { ...CARD_NEEDED, refused: 'card_in_use' };
    render(<BasePlanPage />);
    expect(
      screen.getByText(
        'This card is already used by another Voholabs Studio account. Use a different card, or contact support.'
      )
    ).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Add card' })).not.toBeNull();
  });

  it('charges at once when the free period ends within two days', () => {
    plan = {
      ...CARD_NEEDED,
      endsAt: '2026-12-02T00:00:00.000Z',
      firstChargeAt: null,
    };
    const { container } = render(<BasePlanPage />);
    expect(container.textContent).toMatch(
      /Your free period ends on Dec 2, 2026, so the first payment is taken when you add your card\./
    );
    expect(container.textContent).toMatch(/You pay £9 today/);
    expect(screen.getByRole('button', { name: 'Subscribe' })).not.toBeNull();
  });

  it('asks for a new card after a failed payment', async () => {
    plan = {
      ...NEW_SIGNUP,
      state: 'none',
      trialEligible: false,
      subscription: {
        status: 'past_due',
        interval: 'month',
        nextChargeAt: null,
        cancelsAt: null,
        paymentFailed: true,
      },
    };
    portal.mockResolvedValue({ ok: false, status: 500, body: {} });
    render(<BasePlanPage />);
    expect(screen.getByText('Your last payment failed')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Subscribe' })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Update card' }));
    });
    expect(portal).toHaveBeenCalled();
    expect(screen.getByText('Checkout could not open. Try again.')).not.toBeNull();
  });

  it('says the card is in use when the return from Checkout refuses it', async () => {
    params = new URLSearchParams('base=success&session_id=cs_1');
    plan = NEW_SIGNUP;
    confirm.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        ...NEW_SIGNUP,
        refused: 'card_in_use',
        message: 'This card is already used by another account.',
      },
    });
    await act(async () => {
      render(<BasePlanPage />);
    });
    expect(confirm).toHaveBeenCalledWith('cs_1');
    expect(replace).toHaveBeenCalledWith('/trial-ended');
    expect(
      screen.getByText('This card is already used by another account.')
    ).not.toBeNull();
    // The offer stays, to try another card.
    expect(screen.getByRole('button', { name: 'Start 7 days free' })).not.toBeNull();
  });

  it('shows a plain error with Try again when the return names an unknown session', async () => {
    params = new URLSearchParams('base=success&session_id=cs_x');
    plan = NEW_SIGNUP;
    confirm.mockResolvedValue({
      ok: false,
      status: 404,
      body: { message: 'Unknown checkout session' },
    });
    const { container } = await act(async () => render(<BasePlanPage />));
    expect(confirm).toHaveBeenCalledWith('cs_x');
    expect(screen.getByText('Your payment could not be checked')).not.toBeNull();
    expect(
      screen.getByText(/could not be found for this workspace/)
    ).not.toBeNull();
    expect(container.textContent).not.toMatch(/Almost there|Check again/);
    expect(container.textContent).not.toMatch(/[—!]/);
    // Try again goes back to the plan, read afresh.
    mutate.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    });
    expect(mutate).toHaveBeenCalled();
    expect(screen.queryByText('Your payment could not be checked')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start 7 days free' })).not.toBeNull();
  });

  it('shows a plain error with Try again when payments are off', async () => {
    params = new URLSearchParams('base=success&session_id=cs_y');
    plan = NEW_SIGNUP;
    confirm.mockResolvedValue({ ok: false, status: 503, body: {} });
    const { container } = await act(async () => render(<BasePlanPage />));
    expect(screen.getByText('Your payment could not be checked')).not.toBeNull();
    expect(screen.getByText(/Payments are not available right now/)).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).not.toBeNull();
    expect(container.textContent).not.toMatch(/Almost there/);
  });

  it('still says Almost there when the return could not be read for another reason', async () => {
    params = new URLSearchParams('base=success&session_id=cs_z');
    plan = NEW_SIGNUP;
    confirm.mockResolvedValue({ ok: false, status: 500, body: {} });
    await act(async () => {
      render(<BasePlanPage />);
    });
    expect(screen.getByText('Almost there')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Check again' })).not.toBeNull();
  });

  it('words a refusal from the plan itself when the API sends no message', () => {
    plan = { ...NEW_SIGNUP, refused: 'card_in_use' };
    render(<BasePlanPage />);
    expect(screen.getByText(/already used by another Voholabs Studio account/)).not.toBeNull();
  });

  it('confirms a started trial and opens Studio with a full page load', async () => {
    params = new URLSearchParams('base=success&session_id=cs_2');
    plan = NEW_SIGNUP;
    confirm.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        ...NEW_SIGNUP,
        state: 'trial',
        blocked: false,
        trialEligible: false,
        endsAt: '2026-12-08T00:00:00.000Z',
      },
    });
    await act(async () => {
      render(<BasePlanPage />);
    });
    expect(screen.getByText('Your trial has started')).not.toBeNull();
    expect(screen.getByText(/Nothing is charged before Dec 8, 2026/)).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Open Studio' })).not.toBeNull();
  });

  it('confirms a window subscription with its first payment date', async () => {
    params = new URLSearchParams('base=success&session_id=cs_3');
    plan = undefined;
    confirm.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        ...NEW_SIGNUP,
        state: 'window',
        blocked: false,
        trialEligible: false,
        endsAt: '2027-01-01T00:00:00.000Z',
        windowSubscribed: true,
        subscription: {
          status: 'trialing',
          interval: 'month',
          nextChargeAt: '2027-01-01T00:00:00.000Z',
          cancelsAt: null,
          paymentFailed: false,
        },
      },
    });
    await act(async () => {
      render(<BasePlanPage />);
    });
    expect(screen.getByText('Your card is saved')).not.toBeNull();
    expect(
      screen.getByText(/The first payment is taken on Jan 1, 2027\. Until then the workspace stays free\./)
    ).not.toBeNull();
    expect(screen.queryByText('You are subscribed')).toBeNull();
  });

  it('says nothing was charged after a cancelled Checkout', () => {
    params = new URLSearchParams('base=cancelled');
    plan = NEW_SIGNUP;
    render(<BasePlanPage />);
    expect(screen.getByText('Checkout cancelled. Nothing was charged.')).not.toBeNull();
  });

  it('sends an active workspace back to the app', () => {
    plan = { ...NEW_SIGNUP, state: 'paid', blocked: false };
    render(<BasePlanPage />);
    expect(screen.getByText('Your workspace is active')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Subscribe|days free/ })).toBeNull();
  });

  it('lists the other workspaces to switch to', () => {
    plan = NEW_SIGNUP;
    workspaces = [
      { id: 'org-1', name: 'Mine' },
      { id: 'org-2', name: 'Team' },
    ];
    render(<BasePlanPage />);
    expect(screen.getByRole('button', { name: 'Team' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Mine' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Log out' })).not.toBeNull();
  });

  it('offers the account deletion of Settings beside Log out', () => {
    for (const state of [NEW_SIGNUP, { ...NEW_SIGNUP, trialEligible: false }]) {
      plan = state;
      workspaces = [];
      deleteAccount.mockClear();
      const { unmount } = render(<BasePlanPage />);
      expect(screen.getByRole('button', { name: 'Log out' })).not.toBeNull();
      expect(screen.getByRole('button', { name: 'Delete Account' })).not.toBeNull();
      expect(deleteAccount).toHaveBeenCalledWith({ isLink: true });
      unmount();
    }
  });
});
