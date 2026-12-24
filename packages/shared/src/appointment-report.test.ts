import { describe, expect, it } from 'vitest';
import { APPOINTMENT_STATUSES } from './appointment-status.ts';
import {
  APPOINTMENT_REPORT_MAX_DAYS,
  appointmentReportQuerySchema,
  appointmentReportSchema,
} from './appointment-report.ts';

const byStatus = Object.fromEntries(APPOINTMENT_STATUSES.map((s) => [s, 0]));
const metrics = {
  byStatus,
  customerCount: 0,
  workedMinutes: 0,
  scheduledMinutes: 0,
  noShowRate: null,
};
const report = {
  from: '2026-01-01',
  to: '2026-01-07',
  timeZone: 'Asia/Ho_Chi_Minh',
  totals: { ...metrics, unassignedCount: 0 },
  byBranch: [],
  byPerformer: [],
  bySource: { booking_link: 0, staff: 0, customer_app: 0, walk_in: 0 },
};

describe('appointment report contracts', () => {
  it('accepts an empty query and a full one', () => {
    expect(appointmentReportQuerySchema.safeParse({}).success).toBe(true);
    expect(
      appointmentReportQuerySchema.safeParse({
        from: '2026-01-01',
        to: '2026-01-02',
        performerUserId: '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b',
      }).success,
    ).toBe(true);
    expect(APPOINTMENT_REPORT_MAX_DAYS).toBe(92);
    expect(appointmentReportQuerySchema.safeParse({ to: '2100-01-01' }).success).toBe(true);
  });
  it.each([
    [{ foo: 1 }],
    [{ from: '1999-12-31' }],
    [{ to: '9999-12-31' }],
    [{ from: '2100-01-02' }],
    [{ to: '2026-13-01' }],
    [{ performerUserId: 'not-a-uuid' }],
  ])('refuses %j', (query) => {
    expect(appointmentReportQuerySchema.safeParse(query).success).toBe(false);
  });
  it('parses a report and refuses extra keys or a missing status', () => {
    expect(appointmentReportSchema.safeParse(report).success).toBe(true);
    expect(appointmentReportSchema.safeParse({ ...report, revenue: 1 }).success).toBe(false);
    expect(
      appointmentReportSchema.safeParse({
        ...report,
        totals: { ...report.totals, byStatus: { ...byStatus, extra: 1 } },
      }).success,
    ).toBe(false);
    const { pending: _pending, ...missing } = byStatus;
    void _pending;
    expect(
      appointmentReportSchema.safeParse({
        ...report,
        totals: { ...report.totals, byStatus: missing },
      }).success,
    ).toBe(false);
  });
  it('refuses a missing source, an extra source and a negative count', () => {
    const { walk_in: _walkIn, ...missing } = report.bySource;
    void _walkIn;
    for (const bySource of [
      missing,
      { ...report.bySource, phone: 0 },
      { ...report.bySource, walk_in: -1 },
    ]) {
      expect(appointmentReportSchema.safeParse({ ...report, bySource }).success).toBe(false);
    }
  });
});
