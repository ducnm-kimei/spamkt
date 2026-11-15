// S4-04a; US-BKG-18; Q-37: auto-approve rule. It does not say the flag can be turned on in S4.
import { describe, expect, it } from 'vitest';
import { canAutoApprove } from './booking-auto-approve.ts';

const BOOLS = [true, false] as const;
const COMBOS = BOOLS.flatMap((isReturningCustomer) =>
  BOOLS.flatMap((slotFree) =>
    BOOLS.map((requiresDoctor) => ({ isReturningCustomer, slotFree, requiresDoctor })),
  ),
);

describe('canAutoApprove', () => {
  it.each(COMBOS)('flag false -> false for %j', (rest) => {
    expect(canAutoApprove({ autoApproveEnabled: false, ...rest })).toBe(false);
  });
  it.each([undefined, null, 1, 'true', {}, []])('non-true flag %j -> false', (flag) => {
    const allGood = { isReturningCustomer: true, slotFree: true, requiresDoctor: false };
    expect(canAutoApprove({ ...allGood, autoApproveEnabled: flag } as never)).toBe(false);
  });
  it('omitted flag -> false', () => {
    expect(
      canAutoApprove({ isReturningCustomer: true, slotFree: true, requiresDoctor: false } as never),
    ).toBe(false);
  });
  it.each(COMBOS)('flag true -> only returning, free, no doctor: %j', (rest) => {
    expect(canAutoApprove({ autoApproveEnabled: true, ...rest })).toBe(
      rest.isReturningCustomer && rest.slotFree && !rest.requiresDoctor,
    );
  });
});
