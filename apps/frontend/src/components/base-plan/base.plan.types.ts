// Shapes returned by GET /base-plan and the calls next to it. Money is in the
// smallest unit of the currency (900 = 9.00).

export type BasePlanInterval = 'month' | 'year';

// Where the Plan block lives (Settings, Plan tab).
export const PLAN_SETTINGS_URL = '/settings?tab=plan';

// included: a plan that already covers Studio. plus: Plus covers the app.
// trial: the Stripe trial is running. paid: the base plan is paid. window: an
// existing workspace's free period (with `windowSubscribed`, its card is on
// file and the first payment is taken when it ends). card_needed: a free
// period that needs a card on file before the workspace can be used. none:
// no active plan. Only trial and window show a notice.
export type BasePlanStateName =
  | 'included'
  | 'plus'
  | 'trial'
  | 'paid'
  | 'card_needed'
  | 'window'
  | 'none';

export type BasePlanRefusal = 'card_in_use' | 'no_card';

export interface BasePlanOffer {
  currency: string;
  monthly: number;
  yearly: number;
  trialDays: number;
  // The trial's caps. The block and the paywall show them when present.
  trialLimits?: { channels: number; postsPerMonth: number } | null;
  // Posts the paid plan includes each month on the channels charged per post.
  includedPosts?: {
    providers: string[];
    postsPerMonth: number;
    linkPostsPerMonth: number;
  } | null;
}

// What the posts the paid plan includes have used this month, on one channel
// charged per post.
export interface BasePlanIncludedPostsUsed {
  provider: string;
  name: string;
  posts: { used: number; limit: number };
  links: { used: number; limit: number };
}

export interface BasePlanSubscription {
  status: string;
  interval: BasePlanInterval | null;
  nextChargeAt: string | null;
  // Set when the subscription will not renew: access ends on this date.
  cancelsAt: string | null;
  paymentFailed: boolean;
}

export interface BasePlanState {
  // A string, not the union: a state this build does not know shows nothing.
  state: BasePlanStateName | string;
  blocked: boolean;
  endsAt: string | null;
  offer: BasePlanOffer | null;
  trialEligible: boolean;
  subscription: BasePlanSubscription | null;
  refused: BasePlanRefusal | null;
  // A free window whose subscription is set up: the card is on file and the
  // first payment is taken when the window ends.
  windowSubscribed?: boolean;
  // When a Checkout started now takes its first payment, if not at Checkout
  // (the end of the free window). Null or absent: it is taken at Checkout.
  firstChargeAt?: string | null;
  // When a free window without a card stops opening the app, while that is
  // still ahead. Null or absent otherwise.
  cardNeededFrom?: string | null;
  // What the posts the paid plan includes have used this month. Empty or
  // absent when the plan includes none.
  includedPostsUsed?: BasePlanIncludedPostsUsed[];
  // Only on the browser's return from Checkout, when the API words the refusal.
  message?: string;
}

// The date a free window's subscription takes its first payment.
export const windowFirstChargeAt = (plan: BasePlanState) =>
  plan.subscription?.nextChargeAt || plan.endsAt;

// `plan` on GET /user/self.
export interface UserPlan {
  state: BasePlanStateName | string;
  endsAt: string | null;
  blocked: boolean;
  windowSubscribed?: boolean;
  cardNeededFrom?: string | null;
}
