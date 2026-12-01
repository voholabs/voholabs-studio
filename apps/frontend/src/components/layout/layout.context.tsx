'use client';

import { ReactNode, useCallback } from 'react';
import { FetchWrapperComponent } from '@gitroom/helpers/utils/custom.fetch';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { useDecisionModal } from '@gitroom/frontend/components/layout/new-modal';
import { useReturnUrl } from '@gitroom/frontend/app/(app)/auth/return.url.component';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { openWalletRefusal } from '@gitroom/frontend/components/wallet/wallet.bridge';
import {
  isPlanCapRefusal,
  openPlanRefusal,
} from '@gitroom/frontend/components/base-plan/base.plan.bridge';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
export default function LayoutContext(params: { children: ReactNode }) {
  if (params?.children) {
    // eslint-disable-next-line react/no-children-prop
    return <LayoutContextInner children={params.children} />;
  }
  return <></>;
}
export function setCookie(cname: string, cvalue: string, exdays: number) {
  if (typeof document === 'undefined') {
    return;
  }
  const d = new Date();
  d.setTime(d.getTime() + exdays * 24 * 60 * 60 * 1000);
  const expires = 'expires=' + d.toUTCString();
  document.cookie = cname + '=' + cvalue + ';' + expires + ';path=/';
}
function LayoutContextInner(params: { children: ReactNode }) {
  const returnUrl = useReturnUrl();
  const { backendUrl, isGeneral, isSecured } = useVariables();
  const t = useT();
  const decision = useDecisionModal();
  const afterRequest = useCallback(
    async (url: string, options: RequestInit, response: Response) => {
      if (
        typeof window !== 'undefined' &&
        (window.location.href.includes('/p/') ||
          window.location.pathname.startsWith('/provider/'))
      ) {
        return true;
      }
      const headerAuth =
        response?.headers?.get('auth') || response?.headers?.get('Auth');
      const showOrg =
        response?.headers?.get('showorg') || response?.headers?.get('Showorg');
      const impersonate =
        response?.headers?.get('impersonate') ||
        response?.headers?.get('Impersonate');
      const logout =
        response?.headers?.get('logout') || response?.headers?.get('Logout');
      if (headerAuth) {
        setCookie('auth', headerAuth, 365);
      }
      if (showOrg) {
        setCookie('showorg', showOrg, 365);
      }
      if (impersonate) {
        setCookie('impersonate', impersonate, 365);
      }
      if (logout && !isSecured) {
        setCookie('auth', '', -10);
        setCookie('showorg', '', -10);
        setCookie('impersonate', '', -10);
        window.location.href = '/';
        return true;
      }
      const reloadOrOnboarding =
        response?.headers?.get('reload') ||
        response?.headers?.get('onboarding');
      if (reloadOrOnboarding) {
        const getAndClear = returnUrl.getAndClear();
        if (getAndClear) {
          window.location.href = getAndClear;
          return true;
        }
      }
      if (response?.headers?.get('onboarding')) {
        window.location.href = isGeneral
          ? '/launches?onboarding=true'
          : '/analytics?onboarding=true';
        return true;
      }

      if (response?.headers?.get('reload')) {
        // a stale org or impersonation was refused, the backend can't clear
        // cookies set here
        if (response.status === 403 && !isSecured) {
          setCookie('showorg', '', -10);
          setCookie('impersonate', '', -10);
        }
        window.location.reload();
        return true;
      }

      if (response.status === 401 || response?.headers?.get('logout')) {
        if (!isSecured) {
          setCookie('auth', '', -10);
          setCookie('showorg', '', -10);
          setCookie('impersonate', '', -10);
        }
        // On the consent screen an AI assistant sent the user to, reload the
        // same address once: signed out, it leads to the login page and back
        // here. A second 401 in a row falls back to the usual redirect.
        let retryConsent = false;
        try {
          retryConsent =
            window.location.pathname.startsWith('/oauth/authorize') &&
            !sessionStorage.getItem('oauth_consent_retry');
          if (retryConsent) {
            sessionStorage.setItem('oauth_consent_retry', '1');
          }
        } catch {}
        window.location.href = retryConsent
          ? window.location.pathname + window.location.search
          : '/';
      }
      if (response.status === 406) {
        if (
          await deleteDialog(
            "This feature is not available during the trial. You can end the trial now: your plan's first payment is charged today instead of at the end of the trial. Only an admin or the super admin of the organization can end the trial and pay.",
            'End trial and pay now',
            'Trial',

          )
        ) {
          window.open('/billing?finishTrial=true', '_blank');
          return false;
        }
        return false;
      }

      if (response.status === 402) {
        // A screen that shows the wallet refusal itself (WALLET_INLINE, e.g.
        // analytics) gets the response instead of the top-up dialog.
        if (
          (options as RequestInit & { walletInline?: boolean })?.walletInline &&
          (await response
            .clone()
            .json()
            .then((b) => !!b?.wallet)
            .catch(() => false))
        ) {
          return true;
        }
        const body = await response
          .clone()
          .json()
          .catch(() => ({}));

        // Trial over: there is nothing to upgrade inside the app, so move the
        // browser to the paywall instead of opening the billing dialog.
        if (body?.redirect) {
          // Already there (the paywall, or the app root showing the onboarding
          // form): moving again would only reload the page in a loop.
          if (!window.location.pathname.startsWith(new URL(body.url).pathname)) {
            window.location.href = body.url;
          }
          return false;
        }

        // Paid from the wallet, not a Postiz plan: offer Plus when it is
        // locked (plus: true), else the top-up.
        if (body?.wallet) {
          openWalletRefusal(body);
          return false;
        }

        // A plan cap (connected accounts, posts a month): the plan is in
        // Settings, not on the billing page.
        if (isPlanCapRefusal(body)) {
          await openPlanRefusal(body, t);
          return false;
        }

        // A member who cannot manage billing is told to ask an admin.
        if (body?.canManageBillingUi === false) {
          await decision.open({
            title: 'Payment Required',
            onlyApprove: true,
            approveLabel: 'OK',
            description: `${body.message} Please ask an admin of your organization.`,
          });
          return true;
        }

        if (
          await deleteDialog(body.message, 'Move to billing', 'Payment Required')
        ) {
          window.open('/billing', '_blank');
          return false;
        }
        return true;
      }
      return true;
    },
    []
  );
  return (
    <FetchWrapperComponent baseUrl={backendUrl} afterRequest={afterRequest}>
      {params?.children || <></>}
    </FetchWrapperComponent>
  );
}
