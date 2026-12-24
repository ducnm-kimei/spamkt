// S19-05a: revenue report contracts. Cash-basis revenue (payments minus reversals) by collecting
// branch and original collector over Vietnam calendar days; numbers and staff/branch names only.
import { z } from 'zod';
import type { Scope } from './rbac.ts';

export const REVENUE_REPORT_DEFAULT_DAYS = 7;
export const REVENUE_REPORT_MAX_DAYS = 92;
export const REVENUE_REPORT_MAX_ROWS = 200; // rows of byBranch, of byStaff
export const REVENUE_REPORT_TIME_ZONE = 'Asia/Ho_Chi_Minh';

export const REVENUE_LINE_KINDS = ['service', 'package', 'product', 'voucher'] as const;
export const REVENUE_BEST_SELLERS_MAX = 10;

const isoDate = z.iso.date();
const kindRow = <K extends (typeof REVENUE_LINE_KINDS)[number]>(kind: K) =>
  z.strictObject({ kind: z.literal(kind), netVnd: z.int() });
// A requested day before 2000 or after 2100 is refused, so neither the database nor the day range
// math ever sees an out-of-range date.
const requestDate = isoDate.refine((day) => day >= '2000-01-01' && day <= '2100-01-01');

/** GET /reports/revenue query, without `branchIds` (parseBranchFilter checks that key). */
export const revenueReportQuerySchema = z.strictObject({
  from: requestDate.optional(),
  to: requestDate.optional(),
});
export type RevenueReportQuery = z.infer<typeof revenueReportQuerySchema>;

export const revenueReportSchema = z.strictObject({
  from: isoDate,
  to: isoDate,
  timeZone: z.literal(REVENUE_REPORT_TIME_ZONE),
  /** Net cash revenue; may be negative (reversals). */
  totalVnd: z.int(),
  byBranch: z
    .array(
      z.strictObject({
        branchId: z.uuid(),
        branchName: z.string(),
        netVnd: z.int(),
      }),
    )
    .max(REVENUE_REPORT_MAX_ROWS),
  byStaff: z
    .array(
      z.strictObject({
        userId: z.uuid(),
        name: z.string(),
        netVnd: z.int(),
      }),
    )
    .max(REVENUE_REPORT_MAX_ROWS),
  /** Net cash by order line kind (always the four kinds, in this order; zeros allowed). */
  byKind: z.tuple([kindRow('service'), kindRow('package'), kindRow('product'), kindRow('voucher')]),
  /** Net cash of payments without an order (or whose order has no priced line). */
  unallocatedVnd: z.int(),
  bestSellers: z
    .array(
      z.strictObject({
        productId: z.uuid(),
        name: z.string(),
        collectedVnd: z.int(),
        soldQuantity: z.int().min(0),
      }),
    )
    .max(REVENUE_BEST_SELLERS_MAX),
  /** Present only with inventory.cost_view covering the whole report scope; never null. */
  productProfit: z
    .strictObject({
      revenueWithCostVnd: z.int(),
      costVnd: z.int(),
      /** costVnd is net of returnedCostVnd (the cost of restocked customer returns). */
      returnedCostVnd: z.int(),
      grossProfitVnd: z.int(),
      revenueWithoutCostVnd: z.int(),
      linesWithoutCost: z.int().min(0),
    })
    .optional(),
});
export type RevenueReport = z.infer<typeof revenueReportSchema>;

/** The kinds and the unallocated cash add up to the total. */
export function revenueKindsBalanced(
  r: Pick<RevenueReport, 'byKind' | 'unallocatedVnd' | 'totalVnd'>,
): boolean {
  return r.byKind.reduce((sum, k) => sum + k.netVnd, 0) + r.unallocatedVnd === r.totalVnd;
}

const balanceAmounts = {
  openingVnd: z.int(),
  issuedVnd: z.int(),
  /** Net: a cancelled order gives its spend back, so it may be negative. */
  spentVnd: z.int(),
  expiredVnd: z.int(),
  voidedVnd: z.int(),
  closingVnd: z.int(),
};

/** GET /reports/customer-balance: the grant balance over Vietnam days; not revenue. The query is
 * revenueReportQuerySchema. */
export const customerBalanceReportSchema = z.strictObject({
  from: isoDate,
  to: isoDate,
  timeZone: z.literal(REVENUE_REPORT_TIME_ZONE),
  ...balanceAmounts,
  byBranch: z
    .array(z.strictObject({ branchId: z.uuid(), branchName: z.string(), ...balanceAmounts }))
    .max(REVENUE_REPORT_MAX_ROWS),
});
export type CustomerBalanceReport = z.infer<typeof customerBalanceReportSchema>;

/** Opening plus issued, less spent, expired and voided, is closing. This holds for the whole brand
 * only: spent is counted at the branch of the order, the rest at the branch of the grant. */
export function balanceReportBalanced(
  r: Pick<CustomerBalanceReport, keyof typeof balanceAmounts>,
): boolean {
  return r.openingVnd + r.issuedVnd - r.spentVnd - r.expiredVnd - r.voidedVnd === r.closingVnd;
}

const exchangeAmounts = {
  restockedQuantity: z.int().min(0),
  discardedQuantity: z.int().min(0),
  serviceQuantity: z.int().min(0),
  returnValueVnd: z.int().min(0),
  convertedSessions: z.int().min(0),
  conversionValueVnd: z.int().min(0),
  reversedSessions: z.int().min(0),
  reversedValueVnd: z.int().min(0),
};

/** GET /reports/returns-conversions: goods and sessions given back over Vietnam days; not revenue.
 * The query is revenueReportQuerySchema. */
export const returnsConversionsReportSchema = z.strictObject({
  from: isoDate,
  to: isoDate,
  timeZone: z.literal(REVENUE_REPORT_TIME_ZONE),
  ...exchangeAmounts,
  byBranch: z
    .array(z.strictObject({ branchId: z.uuid(), branchName: z.string(), ...exchangeAmounts }))
    .max(REVENUE_REPORT_MAX_ROWS),
});
export type ReturnsConversionsReport = z.infer<typeof returnsConversionsReportSchema>;

/** GET /reports/customer-debt query, without `branchIds` (parseBranchFilter checks that key). */
export const customerDebtReportQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
  /** Debt at the end of this Vietnam day; missing, today or later means now. */
  asOf: requestDate.optional(),
});
export type CustomerDebtReportQuery = z.infer<typeof customerDebtReportQuerySchema>;

export const customerDebtReportSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        customerId: z.uuid(),
        name: z.string().nullable(),
        debtVnd: z.int().min(1),
      }),
    )
    .max(50),
  nextCursor: z.string().nullable(),
  count: z.int().min(0),
  totalDebtVnd: z.int().min(0),
});
export type CustomerDebtReport = z.infer<typeof customerDebtReportSchema>;

/**
 * The branch filter for the customer debt report, passed as customer.view's UI branch filter:
 * no report grant means nobody ([]), `all` keeps the UI filter, and a branch report is intersected
 * with the UI filter. An empty list means nobody here and is never turned into undefined.
 */
export function debtReportBranchFilter(
  report: Pick<Scope, 'all' | 'branchIds'> | undefined,
  ui: readonly string[] | undefined,
): readonly string[] | undefined {
  if (report === undefined) return [];
  if (report.all) return ui;
  return ui === undefined ? report.branchIds : ui.filter((id) => report.branchIds.includes(id));
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Sums `netVnd` per branch and per staff member (zero and negative sums stay) and sorts them. */
export function summarizeRevenue(
  rows: readonly {
    branchId: string;
    branchName: string;
    staffUserId: string;
    staffName: string;
    netVnd: number;
  }[],
): Pick<RevenueReport, 'byBranch' | 'byStaff'> {
  const branches = new Map<string, { branchId: string; branchName: string; netVnd: number }>();
  const staff = new Map<string, { userId: string; name: string; netVnd: number }>();
  for (const row of rows) {
    const branch = branches.get(row.branchId);
    if (branch) {
      branch.netVnd += row.netVnd;
    } else {
      branches.set(row.branchId, {
        branchId: row.branchId,
        branchName: row.branchName,
        netVnd: row.netVnd,
      });
    }
    const member = staff.get(row.staffUserId);
    if (member) {
      member.netVnd += row.netVnd;
    } else {
      staff.set(row.staffUserId, {
        userId: row.staffUserId,
        name: row.staffName,
        netVnd: row.netVnd,
      });
    }
  }
  return {
    byBranch: [...branches.values()]
      .sort((a, b) => a.branchName.localeCompare(b.branchName, 'vi') || cmp(a.branchId, b.branchId))
      .slice(0, REVENUE_REPORT_MAX_ROWS),
    byStaff: [...staff.values()]
      .sort((a, b) => a.name.localeCompare(b.name, 'vi') || cmp(a.userId, b.userId))
      .slice(0, REVENUE_REPORT_MAX_ROWS),
  };
}
