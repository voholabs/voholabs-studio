'use client';

import { FC } from 'react';
import dayjs from 'dayjs';
import Link from 'next/link';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useWalletFormat } from '@gitroom/frontend/components/wallet/wallet.hooks';
import { PLAN_SETTINGS_URL } from '@gitroom/frontend/components/base-plan/base.plan.types';

const PILL =
  'flex items-center text-[12px] font-[500] px-[10px] py-[4px] rounded-[6px] bg-warmSoft text-warm whitespace-nowrap hover:brightness-110';

// The header notice for the Studio plan: days left in the trial, or the date
// an existing workspace's free period ends (offering to subscribe, unless its
// subscription is already set up), or, while the card rule is still ahead,
// the date a card is needed by. Nothing for any other plan
// (included, Plus, paid, or a state this build does not know). Without
// `plan` (an older backend) it counts down `trialEndsAt` as before.
export const TrialBanner: FC = () => {
  const user = useUser();
  const t = useT();
  const f = useWalletFormat();

  const state = user?.plan ? user.plan.state : user?.trialEndsAt ? 'trial' : '';
  const endsAt = user?.plan ? user.plan.endsAt : user?.trialEndsAt;

  if (!endsAt || (state !== 'trial' && state !== 'window')) {
    return null;
  }

  if (state === 'window' && user?.plan?.cardNeededFrom && !user.plan.windowSubscribed) {
    return (
      <Link
        href={PLAN_SETTINGS_URL}
        className={PILL}
        title={t('base_plan_add_card', 'Add card')}
      >
        {t('base_plan_banner_card_by', 'Add a card by {{date}}', {
          date: f.dayMonthYear(new Date(user.plan.cardNeededFrom)),
        })}
      </Link>
    );
  }

  if (state === 'window') {
    return (
      <Link
        href={PLAN_SETTINGS_URL}
        className={PILL}
        title={
          user?.plan?.windowSubscribed
            ? t('base_plan_block_title', 'Your plan')
            : t('base_plan_banner_subscribe', 'Subscribe')
        }
      >
        {t('base_plan_banner_window', 'Free until {{date}}', {
          date: f.dayMonthYear(new Date(endsAt)),
        })}
      </Link>
    );
  }

  // Rounded up, so a fresh 7 day trial reads "7 days left" and not "6".
  const daysLeft = Math.max(
    0,
    Math.ceil(dayjs(endsAt).diff(dayjs(), 'hour') / 24)
  );

  return (
    <Link href={PLAN_SETTINGS_URL} className={PILL}>
      {daysLeft === 0
        ? t('trial_last_day', 'Trial ends today')
        : `${daysLeft} ${
            daysLeft === 1
              ? t('trial_day_left', 'day left in trial')
              : t('trial_days_left', 'days left in trial')
          }`}
    </Link>
  );
};
