import { describe, expect, it } from 'vitest';
import { START_NOT_ON_STEP } from './booking-availability.ts';
import { portalPublicSlotsSchema } from './portal-public.ts';
import { PUBLIC_BOOKING_ERROR_CODES, publicSlotsResponseSchema } from './public-booking.ts';

const step = { slots: [], startMode: 'step', exactStartAllowed: false, slotStepMinutes: 15 };
const exact = { slots: [], startMode: 'exact', exactStartAllowed: true, slotStepMinutes: 5 };

describe.each([
  ['publicSlotsResponseSchema', publicSlotsResponseSchema],
  ['portalPublicSlotsSchema', portalPublicSlotsSchema],
])('%s availability contract', (_name, schema) => {
  it('accepts both start modes', () => {
    expect(schema.safeParse(step).success).toBe(true);
    expect(schema.safeParse(exact).success).toBe(true);
  });

  it.each(['startMode', 'exactStartAllowed', 'slotStepMinutes'])('requires %s', (key) => {
    const rest: Record<string, unknown> = { ...step };
    delete rest[key];
    expect(schema.safeParse(rest).success).toBe(false);
  });

  it.each([
    ['startMode any', { startMode: 'any' }],
    ['startMode null', { startMode: null }],
    ['step 0', { slotStepMinutes: 0 }],
    ['step -5', { slotStepMinutes: -5 }],
    ['step 7.5', { slotStepMinutes: 7.5 }],
    ['step as string', { slotStepMinutes: '15' }],
    ['exactStartAllowed as string', { exactStartAllowed: 'false' }],
    ['extra reason', { reason: 'x' }],
    ['extra performers', { performers: [] }],
  ])('rejects %s', (_label, patch) => {
    expect(schema.safeParse({ ...step, ...patch }).success).toBe(false);
  });
});

it('exposes START_NOT_ON_STEP as a public booking error code', () => {
  expect(PUBLIC_BOOKING_ERROR_CODES.START_NOT_ON_STEP).toBe(START_NOT_ON_STEP);
});
