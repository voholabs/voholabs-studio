'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import {
  BasePlanInterval,
  BasePlanState,
} from '@gitroom/frontend/components/base-plan/base.plan.types';

export const BASE_PLAN_KEY = 'base-plan';

const swrOptions = {
  revalidateOnFocus: true,
  revalidateOnReconnect: false,
  refreshWhenHidden: false,
  refreshWhenOffline: false,
};

// GET /base-plan: the workspace's plan, the offer and the subscription on
// record. Opening it also re-syncs the subscription on the server.
export const useBasePlan = (enabled = true) => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    const res = await fetch('/base-plan');
    if (!res.ok) {
      throw new Error(`${res.status}`);
    }
    return (await res.json()) as BasePlanState;
  }, [fetch]);
  return useSWR<BasePlanState>(enabled ? BASE_PLAN_KEY : null, load, swrOptions);
};

// The signed-in user and workspace, for the paywall, which renders outside
// the app layout that normally loads them.
export const useBasePlanSelf = () => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    const res = await fetch('/user/self');
    if (!res.ok) {
      throw new Error(`${res.status}`);
    }
    return (await res.json()) as { orgId: string; email?: string };
  }, [fetch]);
  return useSWR('base-plan-self', load, { ...swrOptions, revalidateOnFocus: false });
};

// The workspaces the user belongs to, for switching from the paywall.
export const useBasePlanWorkspaces = () => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    const res = await fetch('/user/organizations');
    if (!res.ok) {
      throw new Error(`${res.status}`);
    }
    return (await res.json()) as { id: string; name: string }[];
  }, [fetch]);
  return useSWR('base-plan-workspaces', load, {
    ...swrOptions,
    revalidateOnFocus: false,
  });
};

// The plan read once more (the terms right before Checkout), Checkout
// (returns the Stripe URL), the browser's return from it, the billing portal,
// cancel and resume. Each resolves with { ok, status, body }.
export const useBasePlanActions = () => {
  const fetch = useFetch();
  const call = useCallback(
    async (path: string, init: RequestInit = {}) => {
      try {
        const res = await fetch(path, init);
        const body = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, body };
      } catch {
        return { ok: false, status: 0, body: {} as any };
      }
    },
    [fetch]
  );
  return {
    plan: useCallback(() => call('/base-plan'), [call]),
    checkout: useCallback(
      (interval: BasePlanInterval) =>
        call('/base-plan/checkout', {
          method: 'POST',
          body: JSON.stringify({ interval }),
        }),
      [call]
    ),
    confirm: useCallback(
      (sessionId: string) =>
        call(`/base-plan/checkout/${encodeURIComponent(sessionId)}`),
      [call]
    ),
    portal: useCallback(
      () => call('/base-plan/portal', { method: 'POST' }),
      [call]
    ),
    cancel: useCallback(
      () => call('/base-plan/cancel', { method: 'POST' }),
      [call]
    ),
    resume: useCallback(
      () => call('/base-plan/resume', { method: 'POST' }),
      [call]
    ),
    switchWorkspace: useCallback(
      (id: string) =>
        call('/user/change-org', {
          method: 'POST',
          body: JSON.stringify({ id }),
        }),
      [call]
    ),
    logout: useCallback(() => call('/user/logout', { method: 'POST' }), [call]),
  };
};
