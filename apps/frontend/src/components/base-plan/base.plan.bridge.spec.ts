// A 402 for a plan cap opens the plan in Settings, not the billing page.
const deleteDialog = jest.fn();
jest.mock('@gitroom/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: any[]) => deleteDialog(...args),
}));

import {
  isPlanCapRefusal,
  openPlanRefusal,
} from '@gitroom/frontend/components/base-plan/base.plan.bridge';

const t = (_k: string, text: string) => text;

describe('Plan cap refusal', () => {
  it('is the channel and monthly post caps only', () => {
    expect(isPlanCapRefusal({ section: 'channel' })).toBe(true);
    expect(isPlanCapRefusal({ section: 'posts_per_month' })).toBe(true);
    expect(isPlanCapRefusal({ section: 'webhooks' })).toBe(false);
    expect(isPlanCapRefusal({ section: 'channel', wallet: true })).toBe(false);
    expect(isPlanCapRefusal({})).toBe(false);
    expect(isPlanCapRefusal(undefined)).toBe(false);
  });

  it('shows the API message with one way to the plan', async () => {
    deleteDialog.mockResolvedValue(true);
    await openPlanRefusal({ message: 'You have reached the maximum.' }, t);
    expect(deleteDialog).toHaveBeenCalledWith(
      'You have reached the maximum.',
      'See your plan',
      'Plan limit'
    );
  });
});
