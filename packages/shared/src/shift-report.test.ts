import { describe, expect, it } from 'vitest';
import { APPOINTMENT_STATUSES } from './appointment-status.ts';
import { localDateTimeToUtcMs } from './booking-time.ts';
import { summarizeStaffActivity, type ReportAppointment } from './shift-report.ts';

const MIN = 60_000;
const appt = (over: Partial<ReportAppointment> = {}): ReportAppointment => ({
  id: 'a1',
  status: 'completed',
  performerUserId: 'u1',
  customerId: 'c1',
  checkedInAt: 0,
  completedAt: 45 * MIN,
  ...over,
});
const summarize = (appointments: ReportAppointment[]) =>
  summarizeStaffActivity({ appointments, shifts: [] });

describe('summarizeStaffActivity', () => {
  it('returns no rows for empty input', () => {
    expect(summarize([])).toEqual({ rows: [], unassignedCount: 0 });
  });
  it('totals actual time, distinct completed customers and all nine statuses', () => {
    const row = summarize([
      appt(),
      appt({ id: 'a2', completedAt: 60 * MIN }),
      appt({ id: 'a3', customerId: null, completedAt: 30 * MIN }),
      appt({ status: 'no_show', customerId: 'c2' }),
    ]).rows[0]!;
    expect(row).toEqual({
      userId: 'u1',
      workedMinutes: 135,
      scheduledMinutes: 0,
      customerCount: 1,
      noShowRate: 0.25,
      byStatus: Object.fromEntries(
        APPOINTMENT_STATUSES.map((s) => [s, s === 'completed' ? 3 : s === 'no_show' ? 1 : 0]),
      ),
    });
  });
  it.each([
    ['no_show', 1],
    ['pending', null],
    ['cancelled', null],
  ] as const)('uses the correct denominator for %s', (status, rate) => {
    expect(summarize([appt({ status })]).rows[0]!.noShowRate).toBe(rate);
  });
  it('counts every status and does not round the no-show fraction', () => {
    const appointments = APPOINTMENT_STATUSES.map((status) => appt({ status }));
    appointments.push(appt({ id: 'a2' }));
    const row = summarize(appointments).rows[0]!;
    expect(row.byStatus).toEqual(
      Object.fromEntries(APPOINTMENT_STATUSES.map((s) => [s, s === 'completed' ? 2 : 1])),
    );
    expect(row.noShowRate).toBe(1 / 3);
    expect(row.workedMinutes).toBe(90);
  });
  it.each([{ checkedInAt: null }, { completedAt: null }, { checkedInAt: 10, completedAt: 9 }])(
    'ignores invalid actual intervals but still counts completed: %j',
    (over) => {
      const row = summarize([appt(over)]).rows[0]!;
      expect([row.workedMinutes, row.byStatus.completed, row.customerCount]).toEqual([0, 1, 1]);
    },
  );
  it('includes shift-only staff, sums UTC intervals and ignores nonpositive shifts', () => {
    const startMs = localDateTimeToUtcMs('2026-11-18', 5 * 60);
    const shifts = [
      { userId: 'u2', startMs, endMs: startMs + 120 * MIN },
      { userId: 'u2', startMs: startMs + 120 * MIN, endMs: startMs + 240 * MIN },
      { userId: 'u2', startMs: 10, endMs: 9 },
      { userId: 'u2', startMs: 10, endMs: 10 },
    ];
    const row = summarizeStaffActivity({ appointments: [], shifts }).rows[0]!;
    expect(row).toMatchObject({ userId: 'u2', scheduledMinutes: 240, workedMinutes: 0 });
    expect([row.customerCount, row.noShowRate]).toEqual([0, null]);
    expect(Object.values(row.byStatus)).toEqual(Array(9).fill(0));
  });
  it('counts unassigned appointments without including them in staff totals', () => {
    const appointments = [
      appt({ performerUserId: null }),
      appt({ performerUserId: null, status: 'no_show' }),
    ];
    expect(summarize(appointments)).toEqual({ rows: [], unassignedCount: 2 });
  });
  it.each([
    [90_000, 1, 2],
    [40_000, 2, 1],
  ])('rounds %i ms across %i intervals only after summing', (ms, count, minutes) => {
    const appointments = Array.from({ length: count }, () => appt({ completedAt: ms }));
    const shifts = Array.from({ length: count }, () => ({ userId: 'u1', startMs: 0, endMs: ms }));
    const row = summarizeStaffActivity({ appointments, shifts }).rows[0]!;
    expect([row.workedMinutes, row.scheduledMinutes]).toEqual([minutes, minutes]);
  });
  it('sorts the union by userId independently of input order without mutating input', () => {
    const appointments = [appt({ performerUserId: 'z' }), appt({ performerUserId: 'A' })];
    const shifts = [
      { userId: 'a', startMs: 0, endMs: MIN },
      { userId: 'A', startMs: 0, endMs: MIN },
    ];
    const input = { appointments, shifts };
    const before = structuredClone(input);
    const result = summarizeStaffActivity(input);
    expect(result.rows.map((r) => r.userId)).toEqual(['A', 'a', 'z']);
    expect(result).toEqual(
      summarizeStaffActivity({
        appointments: [...appointments].reverse(),
        shifts: [...shifts].reverse(),
      }),
    );
    expect(input).toEqual(before);
  });
});
