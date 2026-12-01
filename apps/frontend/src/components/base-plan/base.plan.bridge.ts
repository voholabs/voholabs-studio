'use client';

import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { PLAN_SETTINGS_URL } from '@gitroom/frontend/components/base-plan/base.plan.types';

// The plan caps a 402 can name: connected accounts and posts a month (the
// trial's limits). The body carries `section` from the subscription filter.
const PLAN_CAP_SECTIONS = ['channel', 'posts_per_month'];

export const isPlanCapRefusal = (body?: { section?: string; wallet?: boolean }) =>
  !!body && !body.wallet && PLAN_CAP_SECTIONS.includes(body.section || '');

// A plan cap refusal (the 402 handler): the API's message, with one way on to
// the Plan block in Settings.
export const openPlanRefusal = async (
  body: { message?: string },
  t: (key: string, text: string) => string
) => {
  if (
    await deleteDialog(
      body.message || t('base_plan_cap_reached', 'Your plan has reached its limit.'),
      t('base_plan_cap_open', 'See your plan'),
      t('base_plan_cap_title', 'Plan limit')
    )
  ) {
    window.location.href = PLAN_SETTINGS_URL;
  }
};
