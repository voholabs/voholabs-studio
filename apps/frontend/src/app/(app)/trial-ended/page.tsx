export const dynamic = 'force-dynamic';
import { Suspense } from 'react';
import { Metadata } from 'next';
import { BasePlanPage } from '@gitroom/frontend/components/base-plan/base.plan.page';
import { MantineWrapper } from '@gitroom/react/helpers/mantine.wrapper';
import { Toaster } from '@gitroom/react/toaster/toaster';

export const metadata: Metadata = {
  title: 'Voholabs Studio',
  description: '',
};

// The paywall and the return from Stripe Checkout. Outside the (site) route
// group on purpose: that layout loads the calendar, the wallet and the rest
// of the app, which a workspace without a plan is refused. The modal and
// toast hosts are the ones the sign-in pages use, for the account deletion's
// confirmation and its errors.
export default function TrialEnded() {
  return (
    <MantineWrapper>
      <Toaster />
      <Suspense>
        <BasePlanPage />
      </Suspense>
    </MantineWrapper>
  );
}
