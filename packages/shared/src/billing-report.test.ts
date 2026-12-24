import { describe, expect, it } from 'vitest';
import {
  balanceReportBalanced,
  customerBalanceReportSchema,
  customerDebtReportQuerySchema,
  customerDebtReportSchema,
  debtReportBranchFilter,
  REVENUE_REPORT_MAX_ROWS,
  revenueKindsBalanced,
  revenueReportQuerySchema,
  revenueReportSchema,
  returnsConversionsReportSchema,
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
      byKind: [
        { kind: 'service', netVnd: 0 },
        { kind: 'package', netVnd: 0 },
        { kind: 'product', netVnd: 0 },
        { kind: 'voucher', netVnd: 0 },
      ],
      unallocatedVnd: 0,
      bestSellers: [],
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

  it('accepts an as-of day', () => {
    expect(customerDebtReportQuerySchema.parse({ asOf: '2026-12-10' })).toEqual({
      asOf: '2026-12-10',
      limit: 30,
    });
  });

  it.each([
    [{ limit: '0' }],
    [{ limit: '51' }],
    [{ limit: '1.5' }],
    [{ from: '2026-01-01' }],
    [{ asOf: '2026-02-31' }],
    [{ asOf: '1999-12-31' }],
    [{ asOf: '2100-01-02' }],
    [{ asOf: 'x' }],
  ])('refuses %j', (query) => {
    expect(customerDebtReportQuerySchema.safeParse(query).success).toBe(false);
  });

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

describe('revenueReportSchema by kind', () => {
  const kinds = [
    { kind: 'service', netVnd: 7_000 },
    { kind: 'package', netVnd: 3_000 },
    { kind: 'product', netVnd: 2_000 },
    { kind: 'voucher', netVnd: 4_000 },
  ];
  const base = {
    from: '2026-12-01',
    to: '2026-12-07',
    timeZone: 'Asia/Ho_Chi_Minh',
    totalVnd: 16_000,
    byBranch: [],
    byStaff: [],
    byKind: kinds,
    unallocatedVnd: 0,
    bestSellers: [] as unknown[],
  };
  const seller = (n: number) => ({
    productId: `0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f${String(1000 + n)}`,
    name: `P${n}`,
    collectedVnd: n,
    soldQuantity: n,
  });
  const profit = {
    revenueWithCostVnd: 2_000,
    costVnd: 1_200,
    returnedCostVnd: 0,
    grossProfitVnd: 800,
    revenueWithoutCostVnd: 0,
    linesWithoutCost: 0,
  };

  it('accepts the valid shapes', () => {
    expect(revenueReportSchema.safeParse(base).success).toBe(true);
    expect(
      revenueReportSchema.safeParse({
        ...base,
        bestSellers: Array.from({ length: 10 }, (_, n) => seller(n)),
      }).success,
    ).toBe(true);
    const parsed = revenueReportSchema.parse({ ...base, productProfit: profit });
    expect(parsed.productProfit).toEqual(profit);
    expect('productProfit' in revenueReportSchema.parse(base)).toBe(false);
  });

  it.each([
    ['missing byKind', { byKind: undefined }],
    ['two rows', { byKind: kinds.slice(0, 2) }],
    ['three rows', { byKind: kinds.slice(0, 3) }],
    ['wrong order', { byKind: [kinds[0], kinds[1], kinds[3], kinds[2]] }],
    ['extra kind row', { byKind: [...kinds, { kind: 'voucher', netVnd: 0 }] }],
    ['extra key in a kind', { byKind: kinds.map((k) => ({ ...k, extra: 1 })) }],
    ['11 best sellers', { bestSellers: Array.from({ length: 11 }, (_, n) => seller(n)) }],
    ['null profit', { productProfit: null }],
    ['extra key in profit', { productProfit: { ...profit, cost: 1 } }],
  ])('rejects %s', (_name, patch) => {
    expect(revenueReportSchema.safeParse({ ...base, ...patch }).success).toBe(false);
  });

  it('checks that kinds plus unallocated equal the total', () => {
    expect(revenueKindsBalanced(revenueReportSchema.parse(base))).toBe(true);
    expect(revenueKindsBalanced({ ...base, byKind: base.byKind as never, unallocatedVnd: 5 })).toBe(
      false,
    );
    expect(
      revenueKindsBalanced({
        byKind: [
          { kind: 'service', netVnd: 100 },
          { kind: 'package', netVnd: 0 },
          { kind: 'product', netVnd: 0 },
          { kind: 'voucher', netVnd: 0 },
        ],
        unallocatedVnd: -40,
        totalVnd: 60,
      }),
    ).toBe(true);
  });

  it.each([
    [1_050, true],
    [1_049, false],
    [650, false], // the total without the voucher cell
  ])('counts the voucher cell: total %i balances = %s', (totalVnd, expected) => {
    const report = revenueReportSchema.parse({
      ...base,
      totalVnd,
      byKind: [
        { kind: 'service', netVnd: 100 },
        { kind: 'package', netVnd: 200 },
        { kind: 'product', netVnd: 300 },
        { kind: 'voucher', netVnd: 400 },
      ],
      unallocatedVnd: 50,
    });
    expect(revenueKindsBalanced(report)).toBe(expected);
  });
});

describe('customer balance report', () => {
  const numbers = {
    openingVnd: 10,
    issuedVnd: 5,
    spentVnd: 4,
    expiredVnd: 2,
    voidedVnd: 1,
    closingVnd: 8,
  };
  const branch = { branchId: branchA, branchName: 'Branch 1', ...numbers };
  const sample = {
    from: '2026-12-10',
    to: '2026-12-12',
    timeZone: 'Asia/Ho_Chi_Minh',
    ...numbers,
    byBranch: [branch],
  };

  it('accepts a report, also with a negative net spent', () => {
    expect(customerBalanceReportSchema.parse(sample)).toEqual(sample);
    expect(customerBalanceReportSchema.safeParse({ ...sample, spentVnd: -3 }).success).toBe(true);
  });

  it.each([
    ['an extra field', { ...sample, customerName: 'x' }],
    ['an extra branch field', { ...sample, byBranch: [{ ...branch, netVnd: 1 }] }],
    ['a fraction', { ...sample, closingVnd: 1.5 }],
    ['too many branches', { ...sample, byBranch: Array(REVENUE_REPORT_MAX_ROWS + 1).fill(branch) }],
  ])('refuses %s', (_name, value) => {
    expect(customerBalanceReportSchema.safeParse(value).success).toBe(false);
  });

  it('is balanced when opening + issued - spent - expired - voided is closing', () => {
    expect(balanceReportBalanced(numbers)).toBe(true);
    expect(balanceReportBalanced({ ...numbers, closingVnd: 9 })).toBe(false);
  });
});

describe('returns and conversions report', () => {
  const numbers = {
    restockedQuantity: 1,
    discardedQuantity: 2,
    serviceQuantity: 1,
    returnValueVnd: 350_000,
    convertedSessions: 2,
    conversionValueVnd: 200_000,
    reversedSessions: 0,
    reversedValueVnd: 0,
  };
  const branch = { branchId: branchA, branchName: 'Branch 1', ...numbers };
  const sample = {
    from: '2026-12-10',
    to: '2026-12-12',
    timeZone: 'Asia/Ho_Chi_Minh',
    ...numbers,
    byBranch: [branch],
  };

  it('accepts a report', () => {
    expect(returnsConversionsReportSchema.parse(sample)).toEqual(sample);
  });

  it.each(Object.keys(numbers))('refuses a negative %s, in the total and per branch', (key) => {
    expect(returnsConversionsReportSchema.safeParse({ ...sample, [key]: -1 }).success).toBe(false);
    expect(
      returnsConversionsReportSchema.safeParse({ ...sample, byBranch: [{ ...branch, [key]: -1 }] })
        .success,
    ).toBe(false);
  });

  it.each([
    ['an extra field', { ...sample, customerName: 'x' }],
    ['an extra branch field', { ...sample, byBranch: [{ ...branch, netVnd: 1 }] }],
    ['a fraction', { ...sample, returnValueVnd: 1.5 }],
    ['too many branches', { ...sample, byBranch: Array(REVENUE_REPORT_MAX_ROWS + 1).fill(branch) }],
  ])('refuses %s', (_name, value) => {
    expect(returnsConversionsReportSchema.safeParse(value).success).toBe(false);
  });
});
