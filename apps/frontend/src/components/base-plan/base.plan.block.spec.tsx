// The Plan block in Settings and the header notice: where the workspace
// stands for each plan state, and nothing at all for included or Plus
// workspaces or a state this build does not know.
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
const deleteDialog = jest.fn();
jest.mock('@gitroom/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: any[]) => deleteDialog(...args),
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
const swrMutate = jest.fn();
jest.mock('swr', () => ({
  __esModule: true,
  default: jest.fn(),
  useSWRConfig: () => ({ mutate: swrMutate }),
}));
let user: any;
jest.mock('@gitroom/frontend/components/layout/user.context', () => ({
  useUser: () => user,
}));

let plan: any;
const cancel = jest.fn();
const resume = jest.fn();
const portal = jest.fn();
const checkout = jest.fn();
const latestPlan = jest.fn();
jest.mock('@gitroom/frontend/components/base-plan/base.plan.hooks', () => ({
  BASE_PLAN_KEY: 'base-plan',
  useBasePlan: () => ({ data: plan, error: undefined, mutate: jest.fn() }),
  useBasePlanActions: () => ({ plan: latestPlan, checkout, cancel, resume, portal }),
}));

import { act, fireEvent, render, screen } from '@testing-library/react';
import { BasePlanBlock } from '@gitroom/frontend/components/base-plan/base.plan.block';
import { TrialBanner } from '@gitroom/frontend/components/layout/trial.banner';

const OFFER = {
  currency: 'GBP',
  monthly: 900,
  yearly: 5900,
  trialDays: 7,
  trialLimits: { channels: 10, postsPerMonth: 100 },
};
const base = {
  blocked: false,
  endsAt: null,
  offer: OFFER,
  trialEligible: false,
  refused: null,
  subscription: null,
};
const SUB = {
  status: 'trialing',
  interval: 'month',
  nextChargeAt: '2026-12-07T10:00:00.000Z',
  cancelsAt: null,
  paymentFailed: false,
};

beforeEach(() => {
  cancel.mockReset();
  resume.mockReset();
  portal.mockReset();
  deleteDialog.mockReset();
  swrMutate.mockReset();
});

describe('Plan block', () => {
  it('shows the trial, its end, its caps, cancel and the card', async () => {
    plan = {
      ...base,
      state: 'trial',
      endsAt: '2026-12-07T10:00:00.000Z',
      subscription: SUB,
    };
    const { container } = render(<BasePlanBlock />);
    expect(screen.getByText('Trial')).not.toBeNull();
    expect(container.textContent).toMatch(
      /Your trial ends on Dec 7, 2026\. The first payment is taken then\./
    );
    expect(container.textContent).toMatch(/up to 10 accounts/);
    expect(screen.getByRole('button', { name: 'Update card' })).not.toBeNull();

    deleteDialog.mockResolvedValue(true);
    cancel.mockResolvedValue({
      ok: true,
      status: 200,
      body: { ...plan, subscription: { ...SUB, cancelsAt: SUB.nextChargeAt } },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel plan' }));
    });
    expect(deleteDialog.mock.calls[0][0]).toMatch(/Nothing is charged/);
    expect(cancel).toHaveBeenCalled();
    expect(swrMutate).toHaveBeenCalledWith(
      'base-plan',
      expect.objectContaining({ state: 'trial' }),
      { revalidate: false }
    );
  });

  it('offers to keep a cancelled trial', async () => {
    plan = {
      ...base,
      state: 'trial',
      subscription: { ...SUB, cancelsAt: SUB.nextChargeAt },
    };
    resume.mockResolvedValue({ ok: true, status: 200, body: {} });
    const { container } = render(<BasePlanBlock />);
    expect(container.textContent).toMatch(/will not turn into a paid plan/);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Keep my plan' }));
    });
    expect(deleteDialog).not.toHaveBeenCalled();
    expect(resume).toHaveBeenCalled();
  });

  it('shows the renewal of a paid plan without caps', () => {
    plan = {
      ...base,
      state: 'paid',
      subscription: { ...SUB, status: 'active', interval: 'year' },
    };
    const { container } = render(<BasePlanBlock />);
    expect(screen.getByText('Yearly')).not.toBeNull();
    expect(container.textContent).toMatch(/Your plan renews on Dec 7, 2026\./);
    expect(container.textContent).not.toMatch(/up to 10 accounts/);
  });

  it('says a paid plan payment failed', () => {
    plan = {
      ...base,
      state: 'paid',
      subscription: { ...SUB, status: 'past_due', paymentFailed: true },
    };
    const { container } = render(<BasePlanBlock />);
    expect(container.textContent).toMatch(/Your last payment failed/);
  });

  it('gives an existing workspace its date and the offer without a trial', () => {
    plan = { ...base, state: 'window', endsAt: '2027-01-01T00:00:00.000Z' };
    const { container } = render(<BasePlanBlock />);
    expect(container.textContent).toMatch(/free until Jan 1, 2027/);
    expect(container.textContent).toMatch(/no trial for existing workspaces/);
    expect(screen.getByRole('button', { name: 'Subscribe' })).not.toBeNull();
    expect(container.textContent).toMatch(/£9/);
  });

  it('offers a window a card now and the first payment at the window end', () => {
    plan = {
      ...base,
      state: 'window',
      endsAt: '2027-01-01T00:00:00.000Z',
      windowSubscribed: false,
      firstChargeAt: '2027-01-01T00:00:00.000Z',
    };
    const { container } = render(<BasePlanBlock />);
    expect(container.textContent).toMatch(/free until Jan 1, 2027/);
    expect(container.textContent).not.toMatch(/no trial for existing workspaces/);
    expect(container.textContent).toMatch(
      /Add a card now\. No charge until Jan 1, 2027\. After that it is £9 a month until you cancel\./
    );
    expect(container.textContent).not.toMatch(/You pay .* today/);
    expect(screen.getByRole('button', { name: 'Add card' })).not.toBeNull();
  });

  it('reads the terms again before Checkout and asks for a second press when they changed', async () => {
    const WINDOW = {
      ...base,
      state: 'window',
      endsAt: '2027-01-01T00:00:00.000Z',
      windowSubscribed: false,
      firstChargeAt: '2027-01-01T00:00:00.000Z',
    };
    plan = WINDOW;
    latestPlan.mockReset();
    checkout.mockReset();
    latestPlan.mockResolvedValue({
      ok: true,
      status: 200,
      body: { ...WINDOW, firstChargeAt: null },
    });
    const { container, rerender } = render(<BasePlanBlock />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add card' }));
    });
    expect(checkout).not.toHaveBeenCalled();
    expect(swrMutate).toHaveBeenCalledWith(
      'base-plan',
      expect.objectContaining({ firstChargeAt: null }),
      { revalidate: false }
    );
    expect(container.textContent).toMatch(/The terms have changed/);
    // The cache now holds the new plan: the pay-today terms show.
    plan = { ...WINDOW, firstChargeAt: null };
    rerender(<BasePlanBlock />);
    expect(container.textContent).toMatch(/You pay £9 today/);
    checkout.mockResolvedValue({ ok: false, status: 400, body: { message: 'x' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
    });
    expect(checkout).toHaveBeenCalledWith('month');
  });

  it('opens Checkout at once when the window terms are unchanged', async () => {
    plan = {
      ...base,
      state: 'window',
      endsAt: '2027-01-01T00:00:00.000Z',
      windowSubscribed: false,
      firstChargeAt: '2027-01-01T00:00:00.000Z',
    };
    latestPlan.mockReset();
    checkout.mockReset();
    latestPlan.mockResolvedValue({ ok: true, status: 200, body: plan });
    checkout.mockResolvedValue({ ok: false, status: 400, body: { message: 'x' } });
    const { container } = render(<BasePlanBlock />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add card' }));
    });
    expect(checkout).toHaveBeenCalledWith('month');
    expect(container.textContent).not.toMatch(/The terms have changed/);
  });

  it('shows the pay-today terms in the last days of a window', () => {
    plan = {
      ...base,
      state: 'window',
      endsAt: '2027-01-01T00:00:00.000Z',
      windowSubscribed: false,
      firstChargeAt: null,
    };
    const { container } = render(<BasePlanBlock />);
    expect(container.textContent).toMatch(/You pay £9 today/);
    expect(container.textContent).not.toMatch(/No charge until/);
  });

  it('asks a window waiting for its card for one, with the offer and no trial', () => {
    plan = {
      ...base,
      state: 'card_needed',
      blocked: true,
      endsAt: '2027-01-01T00:00:00.000Z',
      windowSubscribed: false,
      firstChargeAt: '2027-01-01T00:00:00.000Z',
    };
    const { container } = render(<BasePlanBlock />);
    expect(container.textContent).toMatch(/Card needed/);
    expect(container.textContent).toMatch(
      /Add a card to keep using this workspace\. It stays free until Jan 1, 2027, and nothing is charged before then\./
    );
    expect(container.textContent).toMatch(/No charge until Jan 1, 2027/);
    expect(container.textContent).not.toMatch(/days free/);
    expect(screen.getByRole('button', { name: 'Add card' })).not.toBeNull();
  });

  it('says when a card is needed while the rule is still ahead', () => {
    plan = {
      ...base,
      state: 'window',
      endsAt: '2027-01-01T00:00:00.000Z',
      windowSubscribed: false,
      firstChargeAt: '2027-01-01T00:00:00.000Z',
      cardNeededFrom: '2026-12-15T00:00:00.000Z',
    };
    const { container } = render(<BasePlanBlock />);
    expect(container.textContent).toMatch(
      /Add a card by Dec 15, 2026 to keep using this workspace\./
    );
  });

  it('shows a window with its card saved, the first payment date and cancel', async () => {
    plan = {
      ...base,
      state: 'window',
      endsAt: '2027-01-01T00:00:00.000Z',
      windowSubscribed: true,
      firstChargeAt: null,
      subscription: { ...SUB, nextChargeAt: '2027-01-01T00:00:00.000Z' },
    };
    const { container } = render(<BasePlanBlock />);
    expect(container.textContent).toMatch(
      /Your card is saved\. The first payment is taken on Jan 1, 2027\./
    );
    expect(screen.queryByRole('button', { name: 'Subscribe' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Update card' })).not.toBeNull();
    deleteDialog.mockResolvedValue(true);
    cancel.mockResolvedValue({ ok: true, status: 200, body: {} });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel plan' }));
    });
    expect(deleteDialog.mock.calls[0][0]).toBe(
      'The workspace stops working at once, until you add a card again. Nothing has been charged, and with a card it stays free until Jan 1, 2027.'
    );
    expect(cancel).toHaveBeenCalled();
  });

  it('offers to keep a cancelled window subscription', async () => {
    plan = {
      ...base,
      state: 'window',
      endsAt: '2027-01-01T00:00:00.000Z',
      windowSubscribed: true,
      subscription: {
        ...SUB,
        nextChargeAt: null,
        cancelsAt: '2027-01-01T00:00:00.000Z',
      },
    };
    resume.mockResolvedValue({ ok: true, status: 200, body: {} });
    const { container } = render(<BasePlanBlock />);
    expect(container.textContent).toMatch(
      /Your subscription is cancelled\. Nothing is charged, and the workspace stays free until Jan 1, 2027\./
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Keep my plan' }));
    });
    expect(resume).toHaveBeenCalled();
  });

  it('says Plus includes the app', () => {
    plan = { ...base, state: 'plus' };
    const { container } = render(<BasePlanBlock />);
    expect(container.textContent).toMatch(/included with your Plus subscription/);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders nothing for included or unknown states', () => {
    for (const state of ['included', 'something_new']) {
      plan = { ...base, state };
      const { container, unmount } = render(<BasePlanBlock />);
      expect(container.textContent).toBe('');
      unmount();
    }
  });
});

describe('Header notice', () => {
  it('counts down the trial and links to the plan', () => {
    user = {
      plan: {
        state: 'trial',
        blocked: false,
        endsAt: new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString(),
      },
    };
    render(<TrialBanner />);
    const link = screen.getByRole('link');
    expect(link.textContent).toBe('3 days left in trial');
    expect(link.getAttribute('href')).toBe('/settings?tab=plan');
  });

  it('shows the end of the free period with its date', () => {
    user = {
      plan: { state: 'window', blocked: false, endsAt: '2027-01-01T00:00:00.000Z' },
    };
    render(<TrialBanner />);
    expect(screen.getByRole('link').textContent).toBe('Free until Jan 1, 2027');
  });

  it('no longer offers to subscribe once the window subscription is set up', () => {
    user = {
      plan: { state: 'window', blocked: false, endsAt: '2027-01-01T00:00:00.000Z' },
    };
    const { unmount } = render(<TrialBanner />);
    expect(screen.getByRole('link').getAttribute('title')).toBe('Subscribe');
    unmount();
    user = {
      plan: {
        state: 'window',
        blocked: false,
        endsAt: '2027-01-01T00:00:00.000Z',
        windowSubscribed: true,
      },
    };
    render(<TrialBanner />);
    const link = screen.getByRole('link');
    expect(link.textContent).toBe('Free until Jan 1, 2027');
    expect(link.getAttribute('title')).toBe('Your plan');
  });

  it('asks for a card by its date while the card rule is still ahead', () => {
    user = {
      plan: {
        state: 'window',
        blocked: false,
        endsAt: '2027-01-01T00:00:00.000Z',
        cardNeededFrom: '2026-12-15T00:00:00.000Z',
      },
    };
    const { unmount } = render(<TrialBanner />);
    const link = screen.getByRole('link');
    expect(link.textContent).toBe('Add a card by Dec 15, 2026');
    expect(link.getAttribute('href')).toBe('/settings?tab=plan');
    unmount();
    // With its card on file it reads as before.
    user = {
      plan: {
        state: 'window',
        blocked: false,
        endsAt: '2027-01-01T00:00:00.000Z',
        windowSubscribed: true,
        cardNeededFrom: null,
      },
    };
    render(<TrialBanner />);
    expect(screen.getByRole('link').textContent).toBe('Free until Jan 1, 2027');
  });

  it('shows nothing for included, Plus, paid, card needed, none or unknown', () => {
    for (const state of ['included', 'plus', 'paid', 'card_needed', 'none', 'something_new']) {
      user = {
        trialEndsAt: '2027-01-01T00:00:00.000Z',
        plan: { state, blocked: false, endsAt: '2027-01-01T00:00:00.000Z' },
      };
      const { container, unmount } = render(<TrialBanner />);
      expect(container.textContent).toBe('');
      unmount();
    }
  });

  it('falls back to trialEndsAt without a plan field', () => {
    user = {
      trialEndsAt: new Date(Date.now() + 20 * 3600 * 1000).toISOString(),
    };
    render(<TrialBanner />);
    expect(screen.getByRole('link').textContent).toBe('1 day left in trial');
  });
});
