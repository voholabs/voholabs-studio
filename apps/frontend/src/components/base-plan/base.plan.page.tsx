'use client';

import React, { FC, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { useRouter, useSearchParams } from 'next/navigation';
import posthog from 'posthog-js';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { setCookie } from '@gitroom/frontend/components/layout/layout.context';
import { Logo } from '@gitroom/frontend/components/new-layout/logo';
import DeleteAccountComponent from '@gitroom/frontend/components/settings/delete-account.component';
import { useWalletFormat } from '@gitroom/frontend/components/wallet/wallet.hooks';
import {
  BTN_PRIMARY,
  BTN_SIMPLE,
  CARD,
  Spinner,
} from '@gitroom/frontend/components/wallet/wallet.ui';
import {
  useBasePlan,
  useBasePlanActions,
  useBasePlanSelf,
  useBasePlanWorkspaces,
} from '@gitroom/frontend/components/base-plan/base.plan.hooks';
import {
  BasePlanOfferPicker,
  BasePlanTrialLimits,
  BASE_PILL,
  checkoutError,
} from '@gitroom/frontend/components/base-plan/base.plan.offer';
import {
  BasePlanRefusal,
  BasePlanState,
  windowFirstChargeAt,
} from '@gitroom/frontend/components/base-plan/base.plan.types';

// How the browser's return from Checkout went: `failed` when the return
// could not be checked (an unknown session, or payments switched off).
export type CheckoutReturn =
  | 'none'
  | 'confirming'
  | 'success'
  | 'cancelled'
  | 'failed';

// What the paywall shows, from the plan and the browser's return from
// Checkout (?base=success&session_id=... or ?base=cancelled).
export type PaywallView =
  | 'loading'
  | 'confirming'
  | 'return_failed'
  | 'processing'
  | 'started'
  | 'active'
  | 'payment_failed'
  | 'unavailable'
  | 'start_trial'
  | 'add_card'
  | 'ended';

export const paywallView = (
  plan: BasePlanState | undefined,
  returned: CheckoutReturn
): PaywallView => {
  if (returned === 'confirming') return 'confirming';
  if (returned === 'failed') return 'return_failed';
  if (!plan) return 'loading';
  if (!plan.blocked) return returned === 'success' ? 'started' : 'active';
  if (plan.subscription?.paymentFailed) return 'payment_failed';
  if (!plan.offer) return 'unavailable';
  if (returned === 'success' && !plan.refused) return 'processing';
  if (plan.state === 'card_needed') return 'add_card';
  return plan.trialEligible ? 'start_trial' : 'ended';
};

// The refusal of a card at Checkout, in the API's words when it sends them.
export const refusalText = (
  t: ReturnType<typeof useT>,
  refused: BasePlanRefusal | string | null | undefined,
  message?: string
) => {
  if (!refused) return '';
  if (message) return message;
  return refused === 'no_card'
    ? t(
        'base_plan_refused_no_card',
        'The plan can only be paid with a card. Use a card, or contact support.'
      )
    : t(
        'base_plan_refused_card_in_use',
        'This card is already used by another Voholabs Studio account. Use a different card, or contact support.'
      );
};

// A full page load into the app: nothing loaded while the paywall showed is
// kept in a cache.
const openStudio = () => {
  window.location.href = '/';
};

const Notice: FC<{ tone: 'warm' | 'danger' | 'muted'; children: ReactNode }> = ({
  tone,
  children,
}) => (
  <div
    role={tone === 'muted' ? 'status' : 'alert'}
    className={clsx(
      'rounded-[12px] px-[16px] py-[12px] text-[14px] leading-[1.55]',
      tone === 'warm' && 'border border-warmRing bg-warmSoft',
      tone === 'danger' && 'bg-dangerSoft text-danger',
      tone === 'muted' && 'bg-newBgLineColor text-textItemBlur'
    )}
  >
    {children}
  </div>
);

const Heading: FC<{ pill?: string; title: string; body?: ReactNode }> = ({
  pill,
  title,
  body,
}) => (
  <div className="flex flex-col gap-[8px]">
    {!!pill && <span className={clsx(BASE_PILL, 'self-start')}>{pill}</span>}
    <h1 className="text-[26px] mobile:text-[22px] font-[600] leading-[1.2]">
      {title}
    </h1>
    {!!body && (
      <div className="text-[15px] leading-[1.55] text-textItemBlur">{body}</div>
    )}
  </div>
);

// Nothing is deleted while there is no plan (or no card); posts that come
// due fail.
const NothingDeleted: FC<{ card?: boolean }> = ({ card }) => {
  const t = useT();
  return (
    <Notice tone="muted">
      {card
        ? t(
            'base_plan_nothing_deleted_card',
            'Nothing is deleted. Posts that come due while there is no card fail and show as failed in the calendar.'
          )
        : t(
            'base_plan_nothing_deleted',
            'Nothing is deleted. Posts that come due while there is no plan fail and show as failed in the calendar. You can reschedule them after you pay.'
          )}
    </Notice>
  );
};

const UpdateCard: FC = () => {
  const t = useT();
  const actions = useBasePlanActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const open = useCallback(async () => {
    setBusy(true);
    setError('');
    const { ok, status, body } = await actions.portal();
    if (ok && body?.url) {
      window.location.href = body.url;
      return;
    }
    setBusy(false);
    setError(checkoutError(t, status, body));
  }, [actions, t]);
  return (
    <div className="flex flex-col gap-[12px]">
      <button
        type="button"
        disabled={busy}
        onClick={open}
        className={clsx(BTN_PRIMARY, 'w-full')}
      >
        {busy && <Spinner size={16} />}
        {t('base_plan_update_card', 'Update card')}
      </button>
      {!!error && <Notice tone="danger">{error}</Notice>}
    </div>
  );
};

const PaywallBody: FC<{
  view: PaywallView;
  plan?: BasePlanState;
  refusal: string;
  cancelled: boolean;
  // The status of a return from Checkout that could not be checked.
  returnStatus?: number;
  onCheckAgain: () => void;
  onTryAgain: () => void;
}> = ({
  view,
  plan,
  refusal,
  cancelled,
  returnStatus,
  onCheckAgain,
  onTryAgain,
}) => {
  const t = useT();
  const f = useWalletFormat(plan?.offer?.currency);
  const date = (iso?: string | null) =>
    iso ? f.dayMonthYear(new Date(iso)) : '';

  const top = (
    <>
      {!!refusal && <Notice tone="danger">{refusal}</Notice>}
      {cancelled && !refusal && (
        <Notice tone="muted">
          {t(
            'base_plan_checkout_cancelled',
            'Checkout cancelled. Nothing was charged.'
          )}
        </Notice>
      )}
    </>
  );

  switch (view) {
    case 'loading':
    case 'confirming':
      return (
        <div className="flex flex-col items-center gap-[12px] py-[24px]" role="status">
          <Spinner size={28} />
          {view === 'confirming' && (
            <div className="text-[14px] text-textItemBlur">
              {t('base_plan_confirming', 'Checking your payment.')}
            </div>
          )}
        </div>
      );

    case 'return_failed':
      return (
        <>
          <Heading
            title={t(
              'base_plan_return_failed_title',
              'Your payment could not be checked'
            )}
          />
          <Notice tone="danger">
            {returnStatus === 503
              ? t(
                  'base_plan_return_unavailable',
                  'Payments are not available right now, so your payment could not be checked. Try again later, or contact support.'
                )
              : t(
                  'base_plan_return_unknown',
                  'This checkout could not be found for this workspace. Try again, or contact support if you were charged.'
                )}
          </Notice>
          <button type="button" onClick={onTryAgain} className={BTN_PRIMARY}>
            {t('base_plan_try_again', 'Try again')}
          </button>
        </>
      );

    case 'processing':
      return (
        <>
          <Heading
            title={t('base_plan_processing_title', 'Almost there')}
            body={t(
              'base_plan_processing_body',
              'Stripe is still confirming your card. This takes a few seconds.'
            )}
          />
          <button type="button" onClick={onCheckAgain} className={BTN_PRIMARY}>
            {t('base_plan_check_again', 'Check again')}
          </button>
        </>
      );

    case 'started':
      return (
        <>
          <Heading
            pill={
              plan?.state === 'trial'
                ? t('base_plan_pill_trial', 'Trial')
                : undefined
            }
            title={
              plan?.state === 'trial'
                ? t('base_plan_started_trial_title', 'Your trial has started')
                : plan?.windowSubscribed
                ? t('base_plan_started_window_title', 'Your card is saved')
                : t('base_plan_started_paid_title', 'You are subscribed')
            }
            body={
              plan?.windowSubscribed && windowFirstChargeAt(plan)
                ? t(
                    'base_plan_started_window_body',
                    'The first payment is taken on {{date}}. Until then the workspace stays free.',
                    { date: date(windowFirstChargeAt(plan)) }
                  )
                : plan?.state === 'trial' && plan.endsAt
                ? t(
                    'base_plan_started_trial_body',
                    'Nothing is charged before {{date}}. You can cancel any time before then in Settings.',
                    { date: date(plan.endsAt) }
                  )
                : t(
                    'base_plan_started_paid_body',
                    'Thank you. Your plan is active.'
                  )
            }
          />
          {plan?.state === 'trial' && <BasePlanTrialLimits offer={plan.offer} />}
          <button type="button" onClick={openStudio} className={BTN_PRIMARY}>
            {t('base_plan_open_studio', 'Open Studio')}
          </button>
        </>
      );

    case 'active':
      return (
        <>
          <Heading
            title={t('base_plan_active_title', 'Your workspace is active')}
            body={t(
              'base_plan_active_body',
              'There is nothing to pay right now.'
            )}
          />
          <button type="button" onClick={openStudio} className={BTN_PRIMARY}>
            {t('base_plan_open_studio', 'Open Studio')}
          </button>
        </>
      );

    case 'payment_failed':
      return (
        <>
          <Heading
            pill={t('base_plan_pill_payment_failed', 'Payment failed')}
            title={t('base_plan_payment_failed_title', 'Your last payment failed')}
            body={t(
              'base_plan_payment_failed_body',
              'Update your card and the payment is tried again. The workspace opens again as soon as it goes through.'
            )}
          />
          <UpdateCard />
          <NothingDeleted />
        </>
      );

    case 'unavailable':
      return (
        <>
          <Heading
            title={t('base_plan_ended_title', 'Subscribe to keep using Voholabs Studio')}
            body={t(
              'base_plan_unavailable_body',
              'Subscriptions cannot be started right now. Try again later, or contact support.'
            )}
          />
          <NothingDeleted />
        </>
      );

    case 'start_trial':
      return (
        <>
          {top}
          <Heading
            pill={t('base_plan_pill_card_needed', 'Card needed')}
            title={t('base_plan_trial_title', 'Start your {{days}} days free', {
              days: plan!.offer!.trialDays,
            })}
            body={t(
              'base_plan_trial_body',
              'Pick monthly or yearly. You can cancel any time during the trial.'
            )}
          />
          <BasePlanTrialLimits offer={plan!.offer} />
          <BasePlanOfferPicker offer={plan!.offer!} trial={true} />
        </>
      );

    case 'add_card':
      return (
        <>
          {top}
          <Heading
            pill={t('base_plan_pill_card_needed', 'Card needed')}
            title={t(
              'base_plan_card_needed_title',
              'Add a card to keep using Voholabs Studio'
            )}
            body={
              plan?.firstChargeAt
                ? t(
                    'base_plan_card_needed_body',
                    'Your workspace is free until {{date}}. Nothing is charged before then.',
                    { date: date(plan.firstChargeAt) }
                  )
                : plan?.endsAt
                ? t(
                    'base_plan_card_needed_body_ending',
                    'Your free period ends on {{date}}, so the first payment is taken when you add your card.',
                    { date: date(plan.endsAt) }
                  )
                : undefined
            }
          />
          <BasePlanOfferPicker
            offer={plan!.offer!}
            trial={false}
            firstChargeAt={plan?.firstChargeAt}
          />
          <NothingDeleted card={true} />
        </>
      );

    case 'ended':
    default:
      return (
        <>
          {top}
          <Heading
            title={t('base_plan_ended_title', 'Subscribe to keep using Voholabs Studio')}
            body={
              plan?.endsAt
                ? t(
                    'base_plan_ended_on',
                    'Your access ended on {{date}}.',
                    { date: date(plan.endsAt) }
                  )
                : t(
                    'base_plan_ended_body',
                    'This workspace has no active plan.'
                  )
            }
          />
          <BasePlanOfferPicker offer={plan!.offer!} trial={false} />
          <NothingDeleted />
        </>
      );
  }
};

// Switch workspace (when there is more than one) and log out: the only other
// ways out of the paywall.
const PaywallExits: FC = () => {
  const t = useT();
  const { isSecured } = useVariables();
  const actions = useBasePlanActions();
  const { data: self } = useBasePlanSelf();
  const { data: workspaces } = useBasePlanWorkspaces();
  const others = (workspaces || []).filter((w) => w.id !== self?.orgId);

  const [switching, setSwitching] = useState('');
  const [switchFailed, setSwitchFailed] = useState(false);
  const switchTo = useCallback(
    async (id: string) => {
      setSwitching(id);
      setSwitchFailed(false);
      const { ok } = await actions.switchWorkspace(id);
      if (ok) {
        openStudio();
        return;
      }
      setSwitching('');
      setSwitchFailed(true);
    },
    [actions]
  );

  const logout = useCallback(async () => {
    if (!isSecured) {
      setCookie('auth', '', -10);
    } else {
      await actions.logout();
    }
    try {
      if ((posthog as any).__loaded) posthog.reset();
    } catch {
      // Analytics never blocks a logout.
    }
    window.location.href = '/';
  }, [actions, isSecured]);

  return (
    <div className="flex flex-col gap-[12px]">
      {!!self && others.length > 0 && (
        <div className="flex flex-col gap-[8px]">
          <div className="text-[13px] text-textItemBlur">
            {t('base_plan_switch_workspace', 'Switch to another workspace')}
          </div>
          <div className="flex flex-wrap gap-[8px]">
            {others.map((w) => (
              <button
                key={w.id}
                type="button"
                disabled={!!switching}
                onClick={() => switchTo(w.id)}
                className={clsx(BTN_SIMPLE, 'h-[36px] text-[14px] max-w-full')}
              >
                {switching === w.id && <Spinner size={14} />}
                <span className="truncate">{w.name}</span>
              </button>
            ))}
          </div>
          {switchFailed && (
            <Notice tone="danger">
              {t(
                'base_plan_switch_failed',
                'The workspace could not be switched. Try again.'
              )}
            </Notice>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-[24px] gap-y-[8px]">
        <button
          type="button"
          onClick={logout}
          className="text-[14px] text-textItemBlur underline hover:text-newTextColor"
        >
          {t('base_plan_logout', 'Log out')}
        </button>
        {/* The account deletion of Settings, as the billing FAQ shows it. */}
        <DeleteAccountComponent isLink={true} />
      </div>
    </div>
  );
};

// The paywall at /trial-ended. It renders alone, never inside the app layout,
// and leaves for the app with a full page load.
export const BasePlanPage: FC = () => {
  const t = useT();
  const params = useSearchParams();
  const router = useRouter();
  const actions = useBasePlanActions();
  const { data: plan, error, mutate } = useBasePlan();
  const handled = useRef(false);
  const result = params.get('base');
  const sessionId = params.get('session_id');
  const [returned, setReturned] = useState<CheckoutReturn>(() =>
    result === 'success' && sessionId
      ? 'confirming'
      : result === 'cancelled'
      ? 'cancelled'
      : 'none'
  );
  const [refusal, setRefusal] = useState('');
  const [returnStatus, setReturnStatus] = useState<number>();

  useEffect(() => {
    if (handled.current || !result) return;
    handled.current = true;
    router.replace('/trial-ended');
    if (result !== 'success' || !sessionId) return;
    (async () => {
      const { ok, status, body } = await actions.confirm(sessionId);
      // An unknown session (404) or payments switched off (503): waiting
      // will not change the answer.
      if (status === 404 || status === 503) {
        setReturnStatus(status);
        setReturned('failed');
        return;
      }
      if (ok && body?.state) {
        const { message, ...state } = body;
        await mutate(state as BasePlanState, { revalidate: false });
        setRefusal(refusalText(t, body.refused, message));
      } else {
        await mutate();
      }
      setReturned('success');
    })();
  }, [result, sessionId, router, actions, mutate, t]);

  const view = paywallView(plan, returned);
  const shownRefusal =
    refusal ||
    (view === 'start_trial' || view === 'add_card' || view === 'ended'
      ? refusalText(t, plan?.refused)
      : '');

  return (
    <div className="bg-newBgColor text-newTextColor flex flex-1 min-h-screen w-full p-[12px] mobile:p-[8px]">
      <div className="flex flex-1 flex-col items-center rounded-[12px] bg-newBgColorInner px-[20px] py-[40px] mobile:px-[16px] mobile:py-[24px] custom:py-[24px]">
        <div className="w-full max-w-[560px] flex flex-col gap-[24px] custom:gap-[16px]">
          <div className="flex">
            <Logo />
          </div>
          <div className={clsx(CARD, 'p-[24px] mobile:p-[16px] flex flex-col gap-[20px] custom:gap-[14px]')}>
            {error && !plan ? (
              <Notice tone="danger">
                {t(
                  'base_plan_load_failed',
                  'Your plan could not be loaded. Reload the page to try again.'
                )}
              </Notice>
            ) : (
              <PaywallBody
                view={view}
                plan={plan}
                refusal={shownRefusal}
                cancelled={returned === 'cancelled'}
                returnStatus={returnStatus}
                onCheckAgain={() => mutate()}
                onTryAgain={() => {
                  setReturned('none');
                  mutate();
                }}
              />
            )}
          </div>
          <PaywallExits />
        </div>
      </div>
    </div>
  );
};
