export const dynamic = 'force-dynamic';
import { Suspense } from 'react';
import { Metadata } from 'next';
import { BasePlanPage } from '@gitroom/frontend/components/base-plan/base.plan.page';

export const metadata: Metadata = {
  title: 'Voholabs Studio',
  description: '',
};

// The paywall and the return from Stripe Checkout. Outside the (site) route
// group on purpose: that layout loads the calendar, the wallet and the rest
// of the app, which a workspace without a plan is refused.
export default function TrialEnded() {
  return (
    <Suspense>
      <BasePlanPage />
    </Suspense>
  );
}
