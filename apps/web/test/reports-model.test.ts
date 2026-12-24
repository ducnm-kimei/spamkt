import { describe, expect, it } from 'vitest';
import type { AppointmentReport } from '@spamkt/shared';
import type { Me } from '../lib/auth/use-me';
import {
  campaignTotalsAllowed,
  campaignTotalsParams,
  formatHours,
  formatRate,
  isEmptyReport,
  parseReportFilters,
  STATUS_ORDER,
  validateRange,
  type ReportFilters,
} from '../lib/reports/model';

const ID = '0190b2c0-0000-7000-8000-000000000002';
const report = (patch: Partial<AppointmentReport['totals']> = {}): AppointmentReport => ({
  from: '2026-11-01',
  to: '2026-11-07',
  timeZone: 'Asia/Ho_Chi_Minh',
  totals: {
    byStatus: Object.fromEntries(STATUS_ORDER.map((s) => [s, 0])) as never,
    customerCount: 0,
    workedMinutes: 0,
    scheduledMinutes: 0,
    noShowRate: null,
    unassignedCount: 0,
    ...patch,
  },
  byBranch: [],
  byPerformer: [],
  bySource: { booking_link: 0, staff: 0, customer_app: 0, walk_in: 0 },
});

describe('report model', () => {
  it('keeps real dates and uuids, drops the rest', () => {
    const ok = parseReportFilters(
      new URLSearchParams(`from=2026-11-01&to=2026-11-07&branch=${ID}&performer=${ID}`),
    );
    expect(ok).toEqual({ from: '2026-11-01', to: '2026-11-07', branch: ID, performer: ID });
    expect(
      parseReportFilters(new URLSearchParams('from=2026-02-30&to=abc&branch=x&performer=y')),
    ).toEqual({});
  });

  it('validates the range', () => {
    expect(validateRange('2026-11-01', '2026-11-01')).toBe('ok');
    expect(validateRange('2026-01-01', '2026-04-02')).toBe('ok'); // 92 days
    expect(validateRange('2026-01-01', '2026-04-03')).toBe('tooLong');
    expect(validateRange('2026-11-02', '2026-11-01')).toBe('order');
  });

  it('formats hours and rates', () => {
    expect(formatHours(90)).toBe('1,5');
    expect(formatHours(0)).toBe('0');
    expect(formatHours(5160)).toBe('86');
    expect(formatRate(null)).toBe('—');
    expect(formatRate(0.032)).toBe('3,2%');
  });

  it('detects an empty report', () => {
    expect(isEmptyReport(report())).toBe(true);
    const full = report();
    full.totals.byStatus.pending = 1;
    expect(isEmptyReport(full)).toBe(false);
    expect(isEmptyReport(report({ scheduledMinutes: 60 }))).toBe(false);
  });
});

describe('campaignTotalsParams', () => {
  it.each<[ReportFilters, { from?: string; to?: string; branchIds?: string }]>([
    [{}, {}],
    [{ from: '2026-11-01' }, {}],
    [{ to: '2026-11-07' }, {}],
    [
      { from: '2026-11-01', to: '2026-11-07' },
      { from: '2026-11-01', to: '2026-11-07' },
    ],
    [{ from: '2026-11-07', to: '2026-11-01' }, {}],
    [{ from: '2026-01-01', to: '2026-04-03' }, {}],
    [{ branch: ID, performer: ID }, { branchIds: ID }],
    [{ from: '2026-11-07', to: '2026-11-01', branch: ID }, { branchIds: ID }],
    [
      { from: '2026-11-01', to: '2026-11-07', branch: ID, performer: ID },
      { from: '2026-11-01', to: '2026-11-07', branchIds: ID },
    ],
  ])('maps %j to %j', (filters, expected) => {
    expect(campaignTotalsParams(filters)).toEqual(expected);
  });
});

describe('campaignTotalsAllowed', () => {
  const none = { all: false, branchIds: [], assigned: false, own: false };
  it.each<{ permissions: Me['permissions']; allowed: boolean }>([
    { permissions: { 'campaign.create': { ...none, all: true } }, allowed: true },
    { permissions: { 'campaign.approve': { ...none, branchIds: [ID] } }, allowed: true },
    { permissions: { 'report.view': { ...none, all: true } }, allowed: false },
    { permissions: {}, allowed: false },
    { permissions: { 'campaign.create': none, 'campaign.approve': none }, allowed: false },
  ])('allows $permissions: $allowed', ({ permissions, allowed }) => {
    expect(campaignTotalsAllowed({ permissions })).toBe(allowed);
  });
});
