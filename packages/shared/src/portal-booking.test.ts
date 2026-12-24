import { describe, expect, it } from 'vitest';
import { APPOINTMENT_STATUSES } from './appointment-status.ts';
import {
  PORTAL_APPOINTMENT_TAB_STATUSES,
  portalAcceptProposalBodySchema,
  portalAppointmentListQuerySchema,
  portalAppointmentSchema,
  portalBookingRequestBodySchema,
  portalHoldBodySchema,
} from './portal-booking.ts';

const uuid = '0198f3a0-0000-7000-8000-000000000001';
const iso = '2026-12-20T03:00:00.000Z';

describe('portal booking contract', () => {
  it('tab statuses cover all nine statuses, disjoint', () => {
    const all = [
      ...PORTAL_APPOINTMENT_TAB_STATUSES.upcoming,
      ...PORTAL_APPOINTMENT_TAB_STATUSES.history,
    ];
    expect(all).toHaveLength(9);
    expect(new Set(all).size).toBe(9);
    expect([...all].sort()).toEqual([...APPOINTMENT_STATUSES].sort());
  });

  it('hold body is strict', () => {
    const ok = { branchId: uuid, serviceId: uuid, startsAt: iso };
    expect(portalHoldBodySchema.safeParse(ok).success).toBe(true);
    expect(portalHoldBodySchema.safeParse({ ...ok, performerUserId: uuid }).success).toBe(false);
    expect(portalHoldBodySchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(portalHoldBodySchema.safeParse({ ...ok, branchId: 'nope' }).success).toBe(false);
  });

  it('booking request note caps at 500 and needs holdId', () => {
    const base = { holdId: uuid, serviceId: uuid };
    expect(
      portalBookingRequestBodySchema.safeParse({ ...base, note: 'a'.repeat(500) }).success,
    ).toBe(true);
    expect(
      portalBookingRequestBodySchema.safeParse({ ...base, note: 'a'.repeat(501) }).success,
    ).toBe(false);
    expect(portalBookingRequestBodySchema.safeParse({ serviceId: uuid }).success).toBe(false);
  });

  it('list query defaults and bounds', () => {
    const parsed = portalAppointmentListQuerySchema.parse({});
    expect(parsed.tab).toBe('upcoming');
    expect(parsed.limit).toBe(20);
    expect(portalAppointmentListQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(portalAppointmentListQuerySchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(portalAppointmentListQuerySchema.safeParse({ tab: 'x' }).success).toBe(false);
  });

  it('appointment hides staff-only fields', () => {
    const ok = {
      id: uuid,
      status: 'confirmed',
      startsAt: iso,
      endsAt: iso,
      serviceName: 'Facial',
      branchName: 'Q1',
      version: 1,
      proposal: null,
      closedReason: null,
    };
    expect(portalAppointmentSchema.safeParse(ok).success).toBe(true);
    for (const extra of ['performerUserId', 'internalNote', 'contactName']) {
      expect(portalAppointmentSchema.safeParse({ ...ok, [extra]: 'x' }).success).toBe(false);
    }
  });

  it('closedReason is past_due or null, and always present', () => {
    const base = {
      id: uuid,
      status: 'cancelled',
      startsAt: iso,
      endsAt: iso,
      serviceName: 'Facial',
      branchName: 'Q1',
      version: 2,
      proposal: null,
    };
    const ok = (value: object) => portalAppointmentSchema.safeParse(value).success;
    expect(ok({ ...base, closedReason: 'past_due' })).toBe(true);
    expect(ok({ ...base, closedReason: null })).toBe(true);
    expect(ok({ ...base, closedReason: 'other' })).toBe(false);
    expect(ok(base)).toBe(false);
  });

  it('accept proposal needs version >= 1', () => {
    expect(portalAcceptProposalBodySchema.safeParse({ version: 1 }).success).toBe(true);
    expect(portalAcceptProposalBodySchema.safeParse({ version: 0 }).success).toBe(false);
    expect(portalAcceptProposalBodySchema.safeParse({}).success).toBe(false);
  });
});
