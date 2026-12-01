// The Studio plan on the public /pricing page: prices from the API, the
// trial with its caps, and that Plus includes it.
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
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock('@gitroom/frontend/components/base-plan/base.plan.hooks', () => ({
  useBasePlanActions: () => ({}),
}));

import { render, screen } from '@testing-library/react';
import { BasePlanPublicCard } from '@gitroom/frontend/components/base-plan/base.plan.public';

const OFFER = {
  currency: 'GBP',
  monthly: 900,
  yearly: 5900,
  trialDays: 7,
  trialLimits: { channels: 10, postsPerMonth: 100 },
};

describe('Studio plan on /pricing', () => {
  it('shows both prices, the trial, its caps and Plus', () => {
    const { container } = render(
      <BasePlanPublicCard offer={OFFER} signedIn={false} />
    );
    const text = container.textContent || '';
    expect(text).toMatch(/£9a month/);
    expect(text).toMatch(/£59a year/);
    expect(text).toMatch(/Save 45%/);
    expect(text).toMatch(/7-day free trial, card required/);
    expect(text).toMatch(/up to 10 connected accounts and 100 posts a month/);
    expect(text).toMatch(/Plus includes the Studio plan/);
    expect(text).not.toMatch(/[—!]/);
    expect(
      screen.getByRole('link', { name: 'Start your free trial' }).getAttribute('href')
    ).toBe('/auth');
  });

  it('links a signed-in visitor to their plan', () => {
    render(<BasePlanPublicCard offer={OFFER} signedIn={true} />);
    expect(
      screen.getByRole('link', { name: 'See your plan' }).getAttribute('href')
    ).toBe('/settings?tab=plan');
  });
});
