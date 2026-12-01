import { Response } from 'express';
import {
  AccessOrganization,
  canUseApp,
  paywallEnabled,
  paywallMessage,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/trial';

// With the paywall on, a workspace without a plan is answered "payment
// required" on every MCP route, in the same JSON shape as the rate limit.
// Returns true when it answered.
export const mcpPaymentRequired = (
  org: AccessOrganization | null | undefined,
  res: Response
) => {
  if (!paywallEnabled() || canUseApp(org)) {
    return false;
  }

  res.status(402).json({
    error: 'payment_required',
    error_description: paywallMessage(org),
  });

  return true;
};
