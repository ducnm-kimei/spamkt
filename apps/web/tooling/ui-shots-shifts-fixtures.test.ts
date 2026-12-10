// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  SHIFTS_FIXTURE_DATE,
  SHIFTS_FIXTURE_PATTERNS,
  shiftsFixture,
} from './ui-shots-shifts-fixtures.mjs';

type Obj = Record<string, unknown>;
const branchA = '0199f000-0000-7000-8000-00000000a001';
const branchB = '0199f000-0000-7000-8000-00000000a002';

describe('ui-shots shifts fixture', () => {
  it('lists the four patterns', () => {
    expect(SHIFTS_FIXTURE_PATTERNS).toEqual([
      '**/api/me/today',
      '**/api/me/schedule**',
      '**/api/tenant/booking',
      '**/api/branches/*/booking-settings',
      '**/api/branches/*/shift-templates**',
    ]);
  });

  describe('me/schedule', () => {
    const result = shiftsFixture('/api/me/schedule', 'GET')!;
    const body = result.body as unknown as {
      days: { date: string; source: string; segments: { startsAt: string; endsAt: string }[] }[];
      timeOff: { status: string }[];
    };

    it('has at most 14 days with ordered segments and valid statuses', () => {
      expect(result.status).toBe(200);
      expect(body.days.length).toBeGreaterThan(0);
      expect(body.days.length).toBeLessThanOrEqual(14);
      for (const day of body.days)
        for (const s of day.segments) expect(s.startsAt < s.endsAt).toBe(true);
      expect(body.timeOff.length).toBeGreaterThan(0);
      for (const item of body.timeOff)
        expect(['pending', 'approved', 'rejected']).toContain(item.status);
    });

    it('builds days and leave from the from param', () => {
      for (const from of ['2026-11-02', '2027-03-01']) {
        const r = shiftsFixture(`/api/me/schedule?from=${from}&to=x`, 'GET')!;
        const b = r.body as unknown as {
          days: { date: string }[];
          timeOff: { startsAt: string }[];
        };
        expect(b.days.length).toBeGreaterThan(0);
        for (const d of b.days) expect(d.date >= from).toBe(true);
        // Both `from` values are Mondays, so the first working day is `from` itself.
        expect(b.days[0]!.date).toBe(from);
        expect(b.timeOff).toHaveLength(3);
        const first = Date.parse(`${from}T00:00:00+07:00`);
        expect(Date.parse(b.timeOff[0]!.startsAt)).toBe(first + 5 * 86_400_000);
      }
    });
  });

  describe('me/today', () => {
    const result = shiftsFixture('/api/me/today', 'GET')!;
    const body = result.body as unknown as {
      date: string;
      appointments: Obj[];
      shifts: { workDate: string }[];
    };

    it('returns exactly the MeTodayDto keys', () => {
      expect(result.status).toBe(200);
      expect(Object.keys(body).sort()).toEqual([
        'appointments',
        'date',
        'offToday',
        'shifts',
        'timeOff',
      ]);
      expect(body.date).toBe(SHIFTS_FIXTURE_DATE);
      for (const a of body.appointments) {
        expect(Object.keys(a).sort()).toEqual(
          [
            'branchId',
            'contactPhoneE164',
            'customer',
            'endsAt',
            'id',
            'performerAckAt',
            'resourceId',
            'resourceName',
            'serviceName',
            'startsAt',
            'status',
            'version',
          ].sort(),
        );
        expect(['confirmed', 'checked_in', 'in_progress', 'completed', 'no_show']).toContain(
          a.status,
        );
      }
    });

    it('covers ack, null customer id and null resource', () => {
      const confirmed = body.appointments.filter((a) => a.status === 'confirmed');
      expect(confirmed.some((a) => a.performerAckAt === null)).toBe(true);
      expect(confirmed.some((a) => typeof a.performerAckAt === 'string')).toBe(true);
      expect(body.appointments.some((a) => (a.customer as Obj).id === null)).toBe(true);
      expect(body.appointments.some((a) => a.resourceName === null)).toBe(true);
    });

    it('has shifts today and on another day', () => {
      expect(body.shifts.some((s) => s.workDate === body.date)).toBe(true);
      expect(body.shifts.some((s) => s.workDate !== body.date)).toBe(true);
    });

    it('uses only fake phone numbers', () => {
      for (const a of body.appointments) {
        if (a.contactPhoneE164 !== null) {
          expect(a.contactPhoneE164).toMatch(/^\+84900000\d{3}$/);
        }
      }
    });
  });

  it('returns tenant booking settings with reminders and six templates', () => {
    const result = shiftsFixture('/api/tenant/booking', 'GET')!;
    const body = result.body as unknown as { reminders: Obj; messageTemplates: Obj };
    expect(result.status).toBe(200);
    expect(Object.keys(body.reminders).sort()).toEqual(['reminder_24h', 'reminder_2h']);
    expect(Object.keys(body.messageTemplates).sort()).toEqual(
      ['confirmed', 'proposed', 'received', 'rejected', 'reminder_24h', 'reminder_2h'].sort(),
    );
  });

  it('echoes branch ids with useShifts and no leak between calls', () => {
    for (const id of [branchA, branchB]) {
      const result = shiftsFixture(`/api/branches/${id}/booking-settings`, 'GET')!;
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ branchId: id, useShifts: true });
    }
  });

  it('returns three shift templates for the branch', () => {
    const result = shiftsFixture(`/api/branches/${branchB}/shift-templates`, 'GET')!;
    const body = result.body as unknown as { suggestable: boolean; items: Obj[] };
    expect(result.status).toBe(200);
    expect(body.items).toHaveLength(3);
    expect(body.items.every((i) => i.branchId === branchB)).toBe(true);
    expect(body.items.filter((i) => i.status === 'archived')).toHaveLength(1);
    for (const item of body.items) {
      for (const s of item.segments as { startsLocal: string; endsLocal: string }[]) {
        expect(s.startsLocal < s.endsLocal).toBe(true);
      }
    }
  });

  it.each([
    '/api/me/today',
    '/api/me/schedule',
    '/api/tenant/booking',
    `/api/branches/${branchA}/booking-settings`,
    `/api/branches/${branchA}/shift-templates`,
  ])('rejects non-GET on %s', (path) => {
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      expect(shiftsFixture(path, method)).toEqual({
        status: 409,
        body: { code: 'UI_SHOTS_READ_ONLY' },
      });
    }
  });

  it.each(['/api/me/other', '/api/branches/x/other'])('404 for unknown %s', (path) => {
    expect(shiftsFixture(path, 'GET')).toEqual({
      status: 404,
      body: { code: 'UI_SHOTS_NOT_FOUND' },
    });
  });
});
