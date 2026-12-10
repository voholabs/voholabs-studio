'use client';

import React, { FC, useCallback, useState } from 'react';
import clsx from 'clsx';
import { useSWRConfig } from 'swr';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { useWalletFormat } from '@gitroom/frontend/components/wallet/wallet.hooks';
import {
  BTN_SIMPLE,
  CARD,
  Spinner,
} from '@gitroom/frontend/components/wallet/wallet.ui';
import {
  BASE_PLAN_KEY,
  useBasePlan,
  useBasePlanActions,
} from '@gitroom/frontend/components/base-plan/base.plan.hooks';
import {
  BasePlanOfferPicker,
  BasePlanTrialLimits,
  BASE_PILL,
  checkoutError,
} from '@gitroom/frontend/components/base-plan/base.plan.offer';
import {
  BasePlanState,
  windowFirstChargeAt,
} from '@gitroom/frontend/components/base-plan/base.plan.types';

// The states that have a Plan block in Settings. `included`, and any state
// this build does not know, show none.
export const PLAN_BLOCK_STATES = ['trial', 'paid', 'window', 'card_needed', 'plus'];

const PlanActions: FC<{ plan: BasePlanState }> = ({ plan }) => {
  const t = useT();
  const { mutate } = useSWRConfig();
  const actions = useBasePlanActions();
  const [busy, setBusy] = useState<'' | 'cancel' | 'resume' | 'card'>('');
  const [error, setError] = useState('');
  const f = useWalletFormat(plan.offer?.currency);
  const sub = plan.subscription;
  const ending = !!sub?.cancelsAt;
  const windowEndsAt = windowFirstChargeAt(plan);

  const run = useCallback(
    async (kind: 'cancel' | 'resume') => {
      if (
        kind === 'cancel' &&
        !(await deleteDialog(
          plan.state === 'trial'
            ? t(
                'base_plan_cancel_trial_message',
                'The trial keeps running until its last day, then the workspace stops. Nothing is charged.'
              )
            : plan.windowSubscribed && windowEndsAt
            ? t(
                'base_plan_cancel_window_stops',
                'The workspace stops working at once, until you add a card again. Nothing has been charged, and with a card it stays free until {{date}}.',
                { date: f.dayMonthYear(new Date(windowEndsAt)) }
              )
            : t(
                'base_plan_cancel_paid_message',
                'The plan keeps running until the end of this period, then the workspace stops. Nothing is deleted.'
              ),
          t('base_plan_cancel_confirm', 'Cancel plan'),
          t('base_plan_cancel_title', 'Cancel your plan?')
        ))
      ) {
        return;
      }
      setBusy(kind);
      setError('');
      const { ok, status, body } =
        kind === 'cancel' ? await actions.cancel() : await actions.resume();
      setBusy('');
      if (!ok) {
        setError(checkoutError(t, status, body));
        return;
      }
      if (body?.state) {
        await mutate(BASE_PLAN_KEY, body, { revalidate: false });
      } else {
        await mutate(BASE_PLAN_KEY);
      }
      // The header notice and the Settings tabs read the plan from the user.
      await mutate('/user/self');
    },
    [actions, f, mutate, plan.state, plan.windowSubscribed, t, windowEndsAt]
  );

  const updateCard = useCallback(async () => {
    setBusy('card');
    setError('');
    const { ok, status, body } = await actions.portal();
    if (ok && body?.url) {
      window.location.href = body.url;
      return;
    }
    setBusy('');
    setError(checkoutError(t, status, body));
  }, [actions, t]);

  if (!sub) {
    return null;
  }

  return (
    <div className="flex flex-col gap-[12px]">
      <div className="flex flex-wrap gap-[8px]">
        <button
          type="button"
          disabled={!!busy}
          onClick={() => run(ending ? 'resume' : 'cancel')}
          className={BTN_SIMPLE}
        >
          {(busy === 'cancel' || busy === 'resume') && <Spinner size={16} />}
          {ending
            ? t('base_plan_resume', 'Keep my plan')
            : t('base_plan_cancel', 'Cancel plan')}
        </button>
        <button
          type="button"
          disabled={!!busy}
          onClick={updateCard}
          className={BTN_SIMPLE}
        >
          {busy === 'card' && <Spinner size={16} />}
          {t('base_plan_update_card', 'Update card')}
        </button>
      </div>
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

// The posts the paid plan includes, as used this month, one line per channel
// charged per post. Nothing when the plan includes none.
const IncludedPostsUsed: FC<{ plan: BasePlanState }> = ({ plan }) => {
  const t = useT();
  if (!plan.includedPostsUsed?.length) {
    return null;
  }
  return (
    <div className="flex flex-col gap-[4px] text-[14px] leading-[1.55]">
      {plan.includedPostsUsed.map((usage) => (
        <div key={usage.provider} className="tabular-nums">
          {t(
            'base_plan_included_posts_used',
            '{{name}} posts this month: {{used}} of {{limit}} (links: {{linksUsed}} of {{linksLimit}})',
            {
              name: usage.name,
              used: usage.posts.used,
              limit: usage.posts.limit,
              linksUsed: usage.links.used,
              linksLimit: usage.links.limit,
              interpolation: { escapeValue: false },
            }
          )}
        </div>
      ))}
    </div>
  );
};

// What the line under the heading says for a running subscription.
const subscriptionLine = (
  t: ReturnType<typeof useT>,
  plan: BasePlanState,
  date: (iso: string) => string
) => {
  const sub = plan.subscription;
  if (sub?.paymentFailed) {
    return t(
      'base_plan_block_payment_failed',
      'Your last payment failed. Update your card and the payment is tried again.'
    );
  }
  if (plan.windowSubscribed) {
    if (sub?.cancelsAt) {
      return t(
        'base_plan_block_window_cancelled',
        'Your subscription is cancelled. Nothing is charged, and the workspace stays free until {{date}}.',
        { date: date(sub.cancelsAt) }
      );
    }
    const firstCharge = windowFirstChargeAt(plan);
    return firstCharge
      ? t(
          'base_plan_block_window_card',
          'Your card is saved. The first payment is taken on {{date}}.',
          { date: date(firstCharge) }
        )
      : '';
  }
  if (sub?.cancelsAt) {
    return plan.state === 'trial'
      ? t(
          'base_plan_block_trial_ends',
          'Your trial ends on {{date}}. It will not turn into a paid plan.',
          { date: date(sub.cancelsAt) }
        )
      : t(
          'base_plan_block_ends',
          'Your plan ends on {{date}}. It will not renew.',
          { date: date(sub.cancelsAt) }
        );
  }
  if (sub?.nextChargeAt) {
    return plan.state === 'trial'
      ? t(
          'base_plan_block_first_charge',
          'Your trial ends on {{date}}. The first payment is taken then.',
          { date: date(sub.nextChargeAt) }
        )
      : t('base_plan_block_renews', 'Your plan renews on {{date}}.', {
          date: date(sub.nextChargeAt),
        });
  }
  return '';
};

// The Plan block in Settings: where the workspace stands, the next charge,
// cancel or keep, the card, and for an existing workspace the offer.
export const BasePlanBlock: FC = () => {
  const t = useT();
  const { data: plan, error } = useBasePlan();
  const f = useWalletFormat(plan?.offer?.currency);
  const date = (iso: string) => f.dayMonthYear(new Date(iso));

  if (error) {
    return (
      <div className="text-[14px] text-textItemBlur">
        {t('base_plan_load_failed', 'Your plan could not be loaded. Reload the page to try again.')}
      </div>
    );
  }
  if (!plan) {
    return (
      <div className="flex justify-center py-[24px]">
        <Spinner size={24} />
      </div>
    );
  }
  if (!PLAN_BLOCK_STATES.includes(plan.state)) {
    return null;
  }

  const pill =
    plan.state === 'trial'
      ? t('base_plan_pill_trial', 'Trial')
      : plan.state === 'paid'
      ? plan.subscription?.interval === 'year'
        ? t('base_plan_yearly', 'Yearly')
        : t('base_plan_monthly', 'Monthly')
      : plan.state === 'plus'
      ? t('base_plan_pill_plus', 'Plus')
      : plan.state === 'card_needed'
      ? t('base_plan_pill_card_needed', 'Card needed')
      : t('base_plan_pill_window', 'Free period');

  return (
    <div className={clsx(CARD, 'p-[24px] mobile:p-[16px] flex flex-col gap-[16px]')}>
      <div className="flex items-center justify-between gap-[8px] flex-wrap">
        <div className="text-[18px] font-[600]">
          {t('base_plan_block_title', 'Your plan')}
        </div>
        <span className={BASE_PILL}>{pill}</span>
      </div>

      {plan.state === 'plus' && (
        <div className="text-[14px] leading-[1.55]">
          {t(
            'base_plan_block_plus',
            'The app is included with your Plus subscription. There is nothing more to pay for it.'
          )}
        </div>
      )}

      {plan.state === 'window' && plan.windowSubscribed && (
        <>
          <div className="text-[14px] leading-[1.55]">
            {subscriptionLine(t, plan, date)}
          </div>
          <PlanActions plan={plan} />
        </>
      )}

      {plan.state === 'card_needed' && (
        <>
          <div className="text-[14px] leading-[1.55]">
            {plan.firstChargeAt
              ? t(
                  'base_plan_block_card_needed',
                  'Add a card to keep using this workspace. It stays free until {{date}}, and nothing is charged before then.',
                  { date: date(plan.firstChargeAt) }
                )
              : t(
                  'base_plan_block_card_needed_now',
                  'Add a card to keep using this workspace. The first payment is taken when you add it.'
                )}
          </div>
          {plan.offer && (
            <BasePlanOfferPicker
              offer={plan.offer}
              trial={false}
              firstChargeAt={plan.firstChargeAt}
            />
          )}
        </>
      )}

      {plan.state === 'window' && !plan.windowSubscribed && (
        <>
          <div className="text-[14px] leading-[1.55]">
            {plan.cardNeededFrom && (
              <>
                {t(
                  'base_plan_block_card_by',
                  'Add a card by {{date}} to keep using this workspace.',
                  { date: date(plan.cardNeededFrom) }
                )}{' '}
              </>
            )}
            {plan.endsAt
              ? t(
                  'base_plan_block_window',
                  'This workspace is free until {{date}}. After that it needs a subscription to keep working.',
                  { date: date(plan.endsAt) }
                )
              : t(
                  'base_plan_block_window_no_date',
                  'This workspace is free for now. Later it needs a subscription to keep working.'
                )}{' '}
            {!plan.firstChargeAt &&
              t(
                'base_plan_block_window_no_trial',
                'There is no trial for existing workspaces, so the first payment is taken when you subscribe.'
              )}
          </div>
          {plan.offer && (
            <BasePlanOfferPicker
              offer={plan.offer}
              trial={false}
              firstChargeAt={plan.firstChargeAt}
            />
          )}
        </>
      )}

      {(plan.state === 'trial' || plan.state === 'paid') && (
        <>
          <div className="text-[14px] leading-[1.55]">
            {subscriptionLine(t, plan, date)}
          </div>
          {plan.state === 'trial' && <BasePlanTrialLimits offer={plan.offer} />}
          <IncludedPostsUsed plan={plan} />
          <PlanActions plan={plan} />
        </>
      )}

      {plan.state === 'plus' && <IncludedPostsUsed plan={plan} />}
    </div>
  );
};
