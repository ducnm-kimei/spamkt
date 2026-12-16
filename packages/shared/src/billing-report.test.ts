import { describe, expect, it } from 'vitest';
import {
  customerDebtReportQuerySchema,
  customerDebtReportSchema,
  debtReportBranchFilter,
  REVENUE_REPORT_MAX_ROWS,
  revenueReportQuerySchema,
  revenueReportSchema,
  summarizeRevenue,
} from './billing-report.ts';

const row = (
  branchId: string,
  branchName: string,
  staffUserId: string,
  staffName: string,
  netVnd: number,
) => ({ branchId, branchName, staffUserId, staffName, netVnd });

const low = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a20';
const high = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a30';
const branchA = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1b20';
const branchB = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1b30';
const staffA = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1c20';
const staffB = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1c30';

describe('summarizeRevenue', () => {
  it('returns empty arrays for no rows', () => {
    expect(summarizeRevenue([])).toEqual({ byBranch: [], byStaff: [] });
  });

  it('sums one staff member across two branches', () => {
    const rows = [
      row(branchA, 'Branch 1', staffA, 'An', 1_000),
      row(branchB, 'Branch 2', staffA, 'An', 2_000),
    ];
    expect(summarizeRevenue(rows)).toEqual({
      byBranch: [
        { branchId: branchA, branchName: 'Branch 1', netVnd: 1_000 },
        { branchId: branchB, branchName: 'Branch 2', netVnd: 2_000 },
      ],
      byStaff: [{ userId: staffA, name: 'An', netVnd: 3_000 }],
    });
  });

  it('sums two staff members in one branch', () => {
    const rows = [
      row(branchA, 'Branch 1', staffA, 'An', 1_000),
      row(branchA, 'Branch 1', staffB, 'Binh', 2_000),
    ];
    expect(summarizeRevenue(rows)).toEqual({
      byBranch: [{ branchId: branchA, branchName: 'Branch 1', netVnd: 3_000 }],
      byStaff: [
        { userId: staffA, name: 'An', netVnd: 1_000 },
        { userId: staffB, name: 'Binh', netVnd: 2_000 },
      ],
    });
  });

  it('keeps negative and net-zero sums', () => {
    const rows = [
      row(branchA, 'Branch 1', staffA, 'An', 5_000),
      row(branchA, 'Branch 1', staffA, 'An', -5_000),
      row(branchB, 'Branch 2', staffB, 'Binh', -1_000),
    ];
    expect(summarizeRevenue(rows)).toEqual({
      byBranch: [
        { branchId: branchA, branchName: 'Branch 1', netVnd: 0 },
        { branchId: branchB, branchName: 'Branch 2', netVnd: -1_000 },
      ],
      byStaff: [
        { userId: staffA, name: 'An', netVnd: 0 },
        { userId: staffB, name: 'Binh', netVnd: -1_000 },
      ],
    });
  });

  it('orders equal names by id', () => {
    const rows = [row(high, 'Same', high, 'Same', 1), row(low, 'Same', low, 'Same', 2)];
    expect(summarizeRevenue(rows)).toEqual({
      byBranch: [
        { branchId: low, branchName: 'Same', netVnd: 2 },
        { branchId: high, branchName: 'Same', netVnd: 1 },
      ],
      byStaff: [
        { userId: low, name: 'Same', netVnd: 2 },
        { userId: high, name: 'Same', netVnd: 1 },
      ],
    });
  });

  it('keeps at most 200 branch rows', () => {
    const rows = Array.from({ length: REVENUE_REPORT_MAX_ROWS + 1 }, (_, i) =>
      row(
        `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        `Branch ${String(i).padStart(3, '0')}`,
        staffA,
        'An',
        i + 1,
      ),
    );
    const result = summarizeRevenue(rows);
    expect(result.byBranch).toHaveLength(REVENUE_REPORT_MAX_ROWS);
    expect(result.byBranch[0]?.branchName).toBe('Branch 000');
    expect(result.byBranch.at(-1)?.branchName).toBe('Branch 199');
  });
});

describe('revenue report contracts', () => {
  it('accepts an empty query and valid days', () => {
    expect(revenueReportQuerySchema.safeParse({}).success).toBe(true);
    expect(
      revenueReportQuerySchema.safeParse({ from: '2026-01-01', to: '2100-01-01' }).success,
    ).toBe(true);
  });

  it.each([
    [{ from: '2026-02-30' }],
    [{ from: '1999-12-31' }],
    [{ to: '2100-01-02' }],
    [{ foo: 1 }],
  ])('refuses %j', (query) => {
    expect(revenueReportQuerySchema.safeParse(query).success).toBe(false);
  });

  it('parses a report with negative amounts and refuses extra keys', () => {
    const report = {
      from: '2026-12-10',
      to: '2026-12-12',
      timeZone: 'Asia/Ho_Chi_Minh',
      totalVnd: -1_000,
      byBranch: [{ branchId: branchA, branchName: 'Branch 1', netVnd: -1_000 }],
      byStaff: [{ userId: staffA, name: 'An', netVnd: -1_000 }],
    };
    expect(revenueReportSchema.safeParse(report).success).toBe(true);
    expect(revenueReportSchema.safeParse({ ...report, extra: 1 }).success).toBe(false);
    const tooMany = Array.from({ length: REVENUE_REPORT_MAX_ROWS + 1 }, (_, i) => ({
      branchId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      branchName: 'Branch',
      netVnd: 0,
    }));
    expect(revenueReportSchema.safeParse({ ...report, byBranch: tooMany }).success).toBe(false);
  });
});

describe('debtReportBranchFilter', () => {
  const reportAll = { all: true, branchIds: [] as string[] };
  const reportA = { all: false, branchIds: [branchA] };
  const reportOwn = { all: false, branchIds: [] };

  it.each([
    ['all, no UI filter', reportAll, undefined, undefined],
    ['all, UI filter [B]', reportAll, [branchB], [branchB]],
    ['branch [A], no UI filter', reportA, undefined, [branchA]],
    ['branch [A], UI filter [A, B]', reportA, [branchA, branchB], [branchA]],
    ['branch [A], UI filter [B]', reportA, [branchB], []],
    ['own only, no UI filter', reportOwn, undefined, []],
    ['own only, UI filter [A]', reportOwn, [branchA], []],
    ['no report, no UI filter', undefined, undefined, []],
  ])('%s', (_name, report, ui, expected) => {
    expect(debtReportBranchFilter(report, ui)).toEqual(expected);
  });
});

describe('customer debt report contracts', () => {
  it('defaults limit to 30 and accepts 1..50', () => {
    expect(customerDebtReportQuerySchema.parse({})).toEqual({ limit: 30 });
    expect(customerDebtReportQuerySchema.parse({ limit: '50' })).toEqual({ limit: 50 });
    expect(customerDebtReportQuerySchema.parse({ cursor: 'abc', limit: '1' })).toEqual({
      cursor: 'abc',
      limit: 1,
    });
  });

  it.each([[{ limit: '0' }], [{ limit: '51' }], [{ limit: '1.5' }], [{ from: '2026-01-01' }]])(
    'refuses %j',
    (query) => {
      expect(customerDebtReportQuerySchema.safeParse(query).success).toBe(false);
    },
  );

  it('parses a report and refuses extra keys, zero debt and more than 50 items', () => {
    const report = {
      items: [{ customerId: staffA, name: null, debtVnd: 1_000 }],
      nextCursor: null,
      count: 1,
      totalDebtVnd: 1_000,
    };
    expect(customerDebtReportSchema.safeParse(report).success).toBe(true);
    expect(customerDebtReportSchema.safeParse({ ...report, extra: 1 }).success).toBe(false);
    expect(
      customerDebtReportSchema.safeParse({
        ...report,
        items: [{ customerId: staffA, name: null, debtVnd: 0 }],
      }).success,
    ).toBe(false);
    const tooMany = Array.from({ length: 51 }, (_, i) => ({
      customerId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      name: null,
      debtVnd: 1,
    }));
    expect(customerDebtReportSchema.safeParse({ ...report, items: tooMany }).success).toBe(false);
  });
});
