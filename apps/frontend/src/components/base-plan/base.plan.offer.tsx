'use client';

import React, { FC, useCallback, useState } from 'react';
import clsx from 'clsx';
import { useSWRConfig } from 'swr';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useWalletFormat } from '@gitroom/frontend/components/wallet/wallet.hooks';
import {
  BTN_PRIMARY,
  CheckIcon,
  Num,
  Spinner,
} from '@gitroom/frontend/components/wallet/wallet.ui';
import {
  BASE_PLAN_KEY,
  useBasePlanActions,
} from '@gitroom/frontend/components/base-plan/base.plan.hooks';
import {
  BasePlanInterval,
  BasePlanOffer,
} from '@gitroom/frontend/components/base-plan/base.plan.types';

// Anything paid speaks in the warm gold (the same as the wallet locks).
export const BASE_PILL =
  'inline-flex items-center h-[22px] px-[8px] rounded-full text-[11px] font-[700] whitespace-nowrap bg-warmSoft text-warm';

// Whole percent the yearly price saves against twelve monthly payments.
export const yearlySaving = (offer: BasePlanOffer) =>
  offer.monthly > 0
    ? Math.max(0, Math.floor(100 - (offer.yearly * 100) / (offer.monthly * 12)))
    : 0;

// What the API says went wrong, else a sentence that fits the status.
export const checkoutError = (
  t: ReturnType<typeof useT>,
  status: number,
  body: any
) =>
  (typeof body?.message === 'string' && body.message) ||
  (status === 403
    ? t(
        'base_plan_admin_only',
        'Only an admin of this workspace can change its plan. Ask an admin.'
      )
    : t('base_plan_checkout_failed', 'Checkout could not open. Try again.'));

// Monthly or yearly, then Stripe Checkout. With `trial` the button starts the
// free days; with `firstChargeAt` (a free window) the card is added now and
// the first payment is taken on that date; otherwise it is taken at Checkout.
// A window's terms are read again right before Checkout: when the window has
// come too close to its end to wait for it, the new terms are shown and the
// button has to be pressed again.
export const BasePlanOfferPicker: FC<{
  offer: BasePlanOffer;
  trial: boolean;
  firstChargeAt?: string | null;
}> = ({ offer, trial, firstChargeAt }) => {
  const t = useT();
  const f = useWalletFormat(offer.currency);
  const actions = useBasePlanActions();
  const { mutate } = useSWRConfig();
  const [interval, setPicked] = useState<BasePlanInterval>('month');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [termsChanged, setTermsChanged] = useState(false);
  const saving = yearlySaving(offer);

  const start = useCallback(async () => {
    setBusy(true);
    setError('');
    setTermsChanged(false);
    if (firstChargeAt) {
      const latest = await actions.plan();
      if (
        latest.ok &&
        latest.body?.state &&
        (latest.body.firstChargeAt || null) !== firstChargeAt
      ) {
        await mutate(BASE_PLAN_KEY, latest.body, { revalidate: false });
        setBusy(false);
        setTermsChanged(true);
        return;
      }
    }
    const { ok, status, body } = await actions.checkout(interval);
    if (ok && body?.url) {
      window.location.href = body.url;
      return;
    }
    setBusy(false);
    setError(checkoutError(t, status, body));
  }, [actions, firstChargeAt, interval, mutate, t]);

  const options: {
    key: BasePlanInterval;
    label: string;
    price: number;
    per: string;
  }[] = [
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

  return (
    <div className="flex flex-col gap-[16px]">
      <div
        role="radiogroup"
        aria-label={t('base_plan_billing_period', 'Billing period')}
        className="grid grid-cols-2 gap-[12px] mobile:grid-cols-1"
      >
        {options.map((o) => {
          const selected = interval === o.key;
          return (
            <button
              key={o.key}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => setPicked(o.key)}
              className={clsx(
                'flex flex-col items-start gap-[6px] rounded-[12px] border p-[16px] text-start transition-colors',
                selected
                  ? 'border-warm bg-warmHover'
                  : 'border-newTableBorder hover:bg-boxHover'
              )}
            >
              <span className="flex w-full items-center justify-between gap-[8px]">
                <span className="text-[14px] font-[600]">{o.label}</span>
                {o.key === 'year' && saving > 0 ? (
                  <span className={BASE_PILL}>
                    {t('base_plan_save', 'Save {{percent}}%', {
                      percent: saving,
                    })}
                  </span>
                ) : (
                  selected && (
                    <span className="text-warm">
                      <CheckIcon />
                    </span>
                  )
                )}
              </span>
              <span className="flex items-baseline gap-[6px]">
                <Num className="text-[24px] font-[700]">
                  {f.moneyShort(o.price)}
                </Num>
                <span className="text-[13px] text-textItemBlur">{o.per}</span>
              </span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        disabled={busy}
        onClick={start}
        className={clsx(BTN_PRIMARY, 'w-full')}
      >
        {busy && <Spinner size={16} />}
        {trial
          ? t('base_plan_start_trial', 'Start {{days}} days free', {
              days: offer.trialDays,
            })
          : firstChargeAt
          ? t('base_plan_add_card', 'Add card')
          : t('base_plan_subscribe', 'Subscribe')}
      </button>

      <div className="text-[13px] leading-[1.55] text-textItemBlur flex flex-col gap-[4px]">
        <span>
          {trial
            ? t(
                'base_plan_trial_terms',
                'Add a card to start. Nothing is charged for {{days}} days. Cancel before then and you pay nothing. After that it is {{price}} {{per}} until you cancel.',
                {
                  days: offer.trialDays,
                  price: f.moneyShort(
                    interval === 'year' ? offer.yearly : offer.monthly
                  ),
                  per:
                    interval === 'year'
                      ? t('base_plan_per_year', 'a year')
                      : t('base_plan_per_month', 'a month'),
                }
              )
            : firstChargeAt
            ? t(
                'base_plan_window_terms',
                'Add a card now. No charge until {{date}}. After that it is {{price}} {{per}} until you cancel.',
                {
                  date: f.dayMonthYear(new Date(firstChargeAt)),
                  price: f.moneyShort(
                    interval === 'year' ? offer.yearly : offer.monthly
                  ),
                  per:
                    interval === 'year'
                      ? t('base_plan_per_year', 'a year')
                      : t('base_plan_per_month', 'a month'),
                }
              )
            : t(
                'base_plan_paid_terms',
                'You pay {{price}} today, then {{price}} {{per}} until you cancel.',
                {
                  price: f.moneyShort(
                    interval === 'year' ? offer.yearly : offer.monthly
                  ),
                  per:
                    interval === 'year'
                      ? t('base_plan_per_year', 'a year')
                      : t('base_plan_per_month', 'a month'),
                }
              )}
        </span>
        <span>
          {t(
            'base_plan_one_card',
            'A card can pay for one Voholabs Studio account only.'
          )}
        </span>
      </div>

      {termsChanged && (
        <div
          role="status"
          className="rounded-[8px] bg-warmSoft text-warm px-[12px] py-[10px] text-[14px]"
        >
          {t(
            'base_plan_terms_changed',
            'The terms have changed. Check them and press the button again.'
          )}
        </div>
      )}

      {!!error && (
        <div
          role="alert"
          className="rounded-[8px] bg-dangerSoft text-danger px-[12px] py-[10px] text-[14px]"
        >
          {error}
        </div>
      )}
    </div>
  );
};

// The trial's caps, when the API sends them.
export const BasePlanTrialLimits: FC<{ offer: BasePlanOffer | null }> = ({
  offer,
}) => {
  const t = useT();
  const limits = offer?.trialLimits;
  if (!limits) {
    return null;
  }
  return (
    <div className="text-[14px] leading-[1.55]">
      {t(
        'base_plan_trial_limits',
        'During the trial you can connect up to {{channels}} accounts and schedule up to {{posts}} posts a month.',
        { channels: limits.channels, posts: limits.postsPerMonth }
      )}
    </div>
  );
};
