'use client';

import React, { FC } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useWalletFormat } from '@gitroom/frontend/components/wallet/wallet.hooks';
import {
  BTN_PRIMARY,
  CARD,
  CheckIcon,
  Num,
} from '@gitroom/frontend/components/wallet/wallet.ui';
import {
  BASE_PILL,
  yearlySaving,
} from '@gitroom/frontend/components/base-plan/base.plan.offer';
import { BasePlanOffer } from '@gitroom/frontend/components/base-plan/base.plan.types';

// The Studio plan on the public /pricing page (`base` on GET /public/prices):
// the monthly and yearly price, the trial and its caps, and that Plus
// includes it.
export const BasePlanPublicCard: FC<{
  offer: BasePlanOffer;
  signedIn: boolean;
}> = ({ offer, signedIn }) => {
  const t = useT();
  const f = useWalletFormat(offer.currency);
  const saving = yearlySaving(offer);
  const prices = [
    {
      key: 'month',
      label: t('base_plan_monthly', 'Monthly'),
      price: offer.monthly,
      per: t('base_plan_per_month', 'a month'),
    },
    {
      key: 'year',
      label: t('base_plan_yearly', 'Yearly'),
      price: offer.yearly,
      per: t('base_plan_per_year', 'a year'),
    },
  ];
  const points = [
    offer.trialDays > 0
      ? t(
          'base_plan_public_trial',
          '{{days}}-day free trial, card required. Cancel before it ends and you pay nothing.',
          { days: offer.trialDays }
        )
      : '',
    offer.trialLimits
      ? t(
          'base_plan_public_trial_limits',
          'During the trial: up to {{channels}} connected accounts and {{posts}} posts a month.',
          {
            channels: offer.trialLimits.channels,
            posts: offer.trialLimits.postsPerMonth,
          }
        )
      : '',
    t(
      'base_plan_public_includes',
      'Scheduling, the calendar, team members, webhooks, the public API and the MCP.'
    ),
    t(
      'base_plan_public_plus',
      'Plus includes the Studio plan, so Plus subscribers pay nothing more for it.'
    ),
  ].filter(Boolean);

  return (
    <div
      className={clsx(
        CARD,
        'bg-newBgColorInner p-[24px] mobile:p-[16px] flex flex-col gap-[20px]'
      )}
    >
      <div className="flex items-center justify-between gap-[8px] flex-wrap">
        <h2 className="text-[22px] font-[600]">
          {t('base_plan_public_title', 'Studio plan')}
        </h2>
        {offer.trialDays > 0 && (
          <span className={BASE_PILL}>
            {t('base_plan_public_pill', '{{days}} days free', {
              days: offer.trialDays,
            })}
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-[12px] mobile:grid-cols-1">
        {prices.map((p) => (
          <div
            key={p.key}
            className="flex flex-col gap-[6px] rounded-[12px] border border-newTableBorder p-[16px]"
          >
            <span className="flex items-center justify-between gap-[8px]">
              <span className="text-[14px] font-[600]">{p.label}</span>
              {p.key === 'year' && saving > 0 && (
                <span className={BASE_PILL}>
                  {t('base_plan_save', 'Save {{percent}}%', {
                    percent: saving,
                  })}
                </span>
              )}
            </span>
            <span className="flex items-baseline gap-[6px]">
              <Num className="text-[28px] font-[700]">
                {f.moneyShort(p.price)}
              </Num>
              <span className="text-[13px] text-textItemBlur">{p.per}</span>
            </span>
          </div>
        ))}
      </div>

      <ul className="flex flex-col gap-[8px] text-[14px] leading-[1.55]">
        {points.map((point) => (
          <li key={point} className="flex gap-[8px]">
            <span className="text-warm pt-[4px] shrink-0">
              <CheckIcon />
            </span>
            <span>{point}</span>
          </li>
        ))}
      </ul>

      <Link
        href={signedIn ? '/settings?tab=plan' : '/auth'}
        className={clsx(BTN_PRIMARY, 'self-start')}
      >
        {signedIn
          ? t('base_plan_public_see_plan', 'See your plan')
          : t('base_plan_public_start', 'Start your free trial')}
      </Link>
    </div>
  );
};
