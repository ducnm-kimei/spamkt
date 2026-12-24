// S19-02c: revenue by branch and original collector, and the scoped debtor page over the billing
// ledger. Runs in the caller's withTenant; RLS applies and every table is tenant-pinned.
import {
  localDayUtcRange,
  REVENUE_BEST_SELLERS_MAX,
  type Scope,
  vndFromText,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { type ScopeAccess, scopePredicate } from '../../rbac/scope-sql.js';
import { type CustomerAccess, customerScopeWhere, notMerged } from '../customer-scope.js';

export interface RevenueRange {
  readonly from: string;
  readonly to: string;
}
export interface RevenueRow {
  readonly branchId: string;
  readonly branchName: string;
  readonly staffUserId: string;
  readonly staffName: string;
  readonly netVnd: number;
}
export interface RevenueByBranchAndStaff {
  readonly totalVnd: number;
  readonly rows: RevenueRow[];
}

/** UTC bounds (ms) of the Vietnam day range, or undefined when nothing is in scope or empty. */
function revenueWindow(
  access: ScopeAccess,
  range: RevenueRange,
): { startMs: number; endMs: number } | undefined {
  if (access.scope === undefined || range.from > range.to) return undefined;
  const [startMs] = localDayUtcRange(range.from);
  const [, endMs] = localDayUtcRange(range.to);
  return { startMs, endMs };
}

/** Is the order's (sale) branch (`o.branch_id`) covered by inventory.cost_view? Constant when
 * `all`/none. */
function coveredSql(coverage: CostCoverage | null): SQL {
  if (coverage === null || (!coverage.all && coverage.branchIds.length === 0)) return sql`false`;
  if (coverage.all) return sql`true`;
  return sql`(o.branch_id = ANY(${sql.param(coverage.branchIds.map((id) => id.toLowerCase()))}::uuid[]))`;
}

/** Cumulative weights of an order line `i`, ordered by line id within its order. */
const LINE_WEIGHTS = sql`
             (i.unit_price_vnd * i.quantity)::bigint AS "w",
             sum((i.unit_price_vnd * i.quantity)::bigint) OVER (PARTITION BY i.order_id) AS "tw",
             sum((i.unit_price_vnd * i.quantity)::bigint)
               OVER (PARTITION BY i.order_id ORDER BY i.id) AS "cw"`;

/** The share of the signed amount `amt` that falls on line `l`, by cumulative rounding. */
const lineShare = (amt: SQL): SQL =>
  sql`round(${amt}::numeric * l.cw / l.tw)
               - round(${amt}::numeric * (l.cw - l.w) / l.tw)`;

/**
 * S33-06a: cost of the goods customers gave back and the spa restocked, to take out of the product
 * cost. Cash basis like the cost itself: each payment (or reversal) of the order carries the share
 * of a return's lot cost that it put on the returned product's lines (same rounding as
 * `allocationCtes`), booked at the later of the return and the payment.
 * Only when every product line of that order and product has a cost and a price.
 */
async function returnedCost(
  tx: Tx,
  access: ScopeAccess,
  window: { startMs: number; endMs: number },
  coverage: CostCoverage,
): Promise<number> {
  const { startMs, endMs } = window;
  const at = sql`greatest(b.created_at, p.created_at)`;
  const { rows } = await tx.execute<{ returned: string }>(sql`
    WITH back AS (
      SELECT d.customer_order_id AS order_id, d.created_at, m.product_id,
             sum(m.quantity * l.unit_cost_vnd) AS "c"
        FROM stock_documents d
        JOIN stock_movements m
          ON m.tenant_id = current_setting('app.tenant_id')::uuid AND m.document_id = d.id
         AND m.kind = 'sale_return'
        JOIN stock_lots l
          ON l.tenant_id = current_setting('app.tenant_id')::uuid
         AND l.product_id = m.product_id AND l.lot_code = m.lot_code
       WHERE d.tenant_id = current_setting('app.tenant_id')::uuid
         AND d.kind = 'sale_return' AND d.reason_code = 'customer_return'
         AND NOT EXISTS (
           SELECT 1 FROM customer_order_items n
            WHERE n.tenant_id = current_setting('app.tenant_id')::uuid
              AND n.order_id = d.customer_order_id AND n.kind = 'product'
              AND n.product_id = m.product_id
              AND (n.cost_total_vnd IS NULL OR n.unit_price_vnd <= 0))
       GROUP BY d.id, d.customer_order_id, d.created_at, m.product_id),
    lines AS (
      SELECT i.order_id, i.kind, i.product_id,${LINE_WEIGHTS}
        FROM customer_order_items i
       WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
         AND i.order_id IN (SELECT order_id FROM back))
    SELECT coalesce(round(sum(b.c * s."a" / s."w")), 0)::text AS "returned"
      FROM back b
      JOIN customer_payments p
        ON p.tenant_id = current_setting('app.tenant_id')::uuid AND p.order_id = b.order_id
       AND p.kind IN ('payment', 'reversal')
      JOIN customer_orders o
        ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = b.order_id
     CROSS JOIN LATERAL (
       SELECT sum(${lineShare(
         sql`CASE WHEN p.kind = 'payment' THEN p.amount_vnd ELSE -p.amount_vnd END`,
       )}) AS "a",
              sum(l.w) AS "w"
         FROM lines l
        WHERE l.order_id = b.order_id AND l.kind = 'product' AND l.product_id = b.product_id
          AND l.tw > 0) s
     WHERE ${at} >= to_timestamp((${startMs}::double precision) / 1000)
       AND ${at} < to_timestamp((${endMs}::double precision) / 1000)
       AND ${scopePredicate({ branchId: sql`p.branch_id` }, access)}
       AND ${coveredSql(coverage)}`);
  return vndFromText(rows[0]!.returned);
}

/** Payments in the window (signed) and their order lines with cumulative weights; `alloc` splits
 * each payment over the lines of its order by cumulative rounding (a reversal cancels exactly). */
function allocationCtes(
  access: ScopeAccess,
  window: { startMs: number; endMs: number },
  coverage: CostCoverage | null = null,
): SQL {
  const { startMs, endMs } = window;
  const covered = coveredSql(coverage);
  return sql`
    pay AS (
      SELECT p.id, p.order_id,
             CASE WHEN p.kind = 'payment' THEN p.amount_vnd ELSE -p.amount_vnd END AS "amt"
        FROM customer_payments p
       WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
         AND p.kind IN ('payment', 'reversal')
         AND p.created_at >= to_timestamp((${startMs}::double precision) / 1000)
         AND p.created_at < to_timestamp((${endMs}::double precision) / 1000)
         AND ${scopePredicate({ branchId: sql`p.branch_id` }, access)}),
    lines AS (
      SELECT i.id, i.order_id, i.kind, i.product_id,
             CASE WHEN ${covered} THEN i.cost_total_vnd END AS "cost_total_vnd",
${LINE_WEIGHTS}
        FROM customer_order_items i
        JOIN customer_orders o
          ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = i.order_id
       WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
         AND i.order_id IN (SELECT order_id FROM pay WHERE order_id IS NOT NULL)),
    alloc AS (
      SELECT l.id AS "lineId", l.kind, l.product_id, l.w, l.cost_total_vnd,
             ${lineShare(sql`pay.amt`)} AS "a"
        FROM pay JOIN lines l ON l.order_id = pay.order_id
       WHERE l.tw > 0)`;
}

export interface CostCoverage {
  readonly all: boolean;
  readonly branchIds: readonly string[];
}

export interface RevenueByLineKind {
  readonly kinds: {
    readonly service: number;
    readonly package: number;
    readonly product: number;
    readonly voucher: number;
  };
  readonly unallocatedVnd: number;
  readonly profit?: {
    readonly revenueWithCostVnd: number;
    readonly costVnd: number;
    readonly returnedCostVnd: number;
    readonly grossProfitVnd: number;
    readonly revenueWithoutCostVnd: number;
    readonly linesWithoutCost: number;
  };
}

/** Cash revenue of the window split over order line kinds; payments without an order (or with an
 * order of no priced line) are `unallocatedVnd`. Profit only when `coverage` is given (null: no profit
 * output; the CTE masks cost to NULL and the profit query is not issued). A product line's cost counts
 * only when its order's branch is covered by `coverage`; others are treated as missing cost. */
export async function revenueByLineKind(
  tx: Tx,
  access: ScopeAccess,
  range: RevenueRange,
  options: { coverage: CostCoverage | null },
): Promise<RevenueByLineKind> {
  const zero = { service: 0, package: 0, product: 0, voucher: 0 };
  const window = revenueWindow(access, range);
  const emptyProfit = {
    revenueWithCostVnd: 0,
    costVnd: 0,
    returnedCostVnd: 0,
    grossProfitVnd: 0,
    revenueWithoutCostVnd: 0,
    linesWithoutCost: 0,
  };
  if (window === undefined) {
    return {
      kinds: zero,
      unallocatedVnd: 0,
      ...(options.coverage !== null ? { profit: emptyProfit } : {}),
    };
  }
  const profitSql =
    options.coverage !== null
      ? sql`,
      (SELECT coalesce(sum(a) FILTER (WHERE cost_total_vnd IS NOT NULL), 0)::text
         FROM alloc WHERE kind = 'product') AS "withCost",
      (SELECT coalesce(round(sum(cost_total_vnd::numeric * a / w) FILTER (WHERE cost_total_vnd IS NOT NULL)), 0)::text
         FROM alloc WHERE kind = 'product' AND w > 0) AS "cost",
      (SELECT coalesce(sum(a) FILTER (WHERE cost_total_vnd IS NULL), 0)::text
         FROM alloc WHERE kind = 'product') AS "withoutCost",
      (SELECT count(DISTINCT "lineId")::text
         FROM alloc WHERE kind = 'product' AND cost_total_vnd IS NULL AND a <> 0) AS "noCostLines"`
      : sql``;
  const { rows } = await tx.execute<Record<string, string>>(sql`
    WITH ${allocationCtes(access, window, options.coverage)}
    SELECT
      (SELECT coalesce(sum(a) FILTER (WHERE kind = 'service'), 0)::text FROM alloc) AS "service",
      (SELECT coalesce(sum(a) FILTER (WHERE kind = 'package'), 0)::text FROM alloc) AS "package",
      (SELECT coalesce(sum(a) FILTER (WHERE kind = 'product'), 0)::text FROM alloc) AS "product",
      (SELECT coalesce(sum(a) FILTER (WHERE kind = 'voucher'), 0)::text FROM alloc) AS "voucher",
      (SELECT coalesce(sum(amt), 0)::text FROM pay
        WHERE order_id IS NULL
           OR NOT EXISTS (SELECT 1 FROM lines l WHERE l.order_id = pay.order_id AND l.tw > 0))
        AS "unallocated"${profitSql}`);
  const row = rows[0]!;
  const withCost = vndFromText(row.withCost ?? '0');
  const returnedCostVnd =
    options.coverage === null ? 0 : await returnedCost(tx, access, window, options.coverage);
  const costVnd = vndFromText(row.cost ?? '0') - returnedCostVnd;
  return {
    kinds: {
      service: vndFromText(row.service!),
      package: vndFromText(row.package!),
      product: vndFromText(row.product!),
      voucher: vndFromText(row.voucher!),
    },
    unallocatedVnd: vndFromText(row.unallocated!),
    ...(options.coverage !== null
      ? {
          profit: {
            revenueWithCostVnd: withCost,
            costVnd,
            returnedCostVnd,
            grossProfitVnd: withCost - costVnd,
            revenueWithoutCostVnd: vndFromText(row.withoutCost ?? '0'),
            linesWithoutCost: Number(row.noCostLines ?? '0'),
          },
        }
      : {}),
  };
}

export interface BestSeller {
  readonly productId: string;
  readonly name: string;
  readonly collectedVnd: number;
  readonly soldQuantity: number;
}

/** Top 10 products by cash collected in the window; `soldQuantity` is order-date basis (active
 * orders created in the window and scope). Never reads cost. */
export async function bestSellingProducts(
  tx: Tx,
  access: ScopeAccess,
  range: RevenueRange,
): Promise<BestSeller[]> {
  const window = revenueWindow(access, range);
  if (window === undefined) return [];
  const { startMs, endMs } = window;
  const { rows } = await tx.execute<{
    productId: string;
    name: string;
    collected: string;
    sold: string;
  }>(sql`
    WITH ${allocationCtes(access, window)},
    collected AS (
      SELECT product_id, sum(a) AS "c" FROM alloc WHERE kind = 'product' AND product_id IS NOT NULL
       GROUP BY product_id),
    sold AS (
      SELECT i.product_id, sum(i.quantity)::bigint AS "q"
        FROM customer_order_items i
        JOIN customer_orders o
          ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = i.order_id
       WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
         AND i.kind = 'product' AND i.product_id IS NOT NULL
         AND o.status = 'active'
         AND o.created_at >= to_timestamp((${startMs}::double precision) / 1000)
         AND o.created_at < to_timestamp((${endMs}::double precision) / 1000)
         AND ${scopePredicate({ branchId: sql`o.branch_id` }, access)}
       GROUP BY i.product_id)
    SELECT pr.id::text AS "productId", pr.name AS "name",
           coalesce(c.c, 0)::text AS "collected", coalesce(s.q, 0)::text AS "sold"
      FROM collected c
      FULL JOIN sold s ON s.product_id = c.product_id
      JOIN products pr
        ON pr.tenant_id = current_setting('app.tenant_id')::uuid
       AND pr.id = coalesce(c.product_id, s.product_id)
     WHERE coalesce(c.c, 0) <> 0 OR coalesce(s.q, 0) <> 0
     ORDER BY coalesce(c.c, 0) DESC, coalesce(s.q, 0) DESC, pr.name, pr.id
     LIMIT ${REVENUE_BEST_SELLERS_MAX}`);
  return rows.map((row) => ({
    productId: row.productId,
    name: row.name,
    collectedVnd: vndFromText(row.collected),
    soldQuantity: Number(row.sold),
  }));
}

/** Cash-basis revenue by Vietnam calendar day over `access.scope` (report.view). Reversals are
 * negative and credited to the original payment's collector and the row's branch. */
export async function revenueByBranchAndStaff(
  tx: Tx,
  access: ScopeAccess,
  range: RevenueRange,
): Promise<RevenueByBranchAndStaff> {
  const window = revenueWindow(access, range);
  if (window === undefined) return { totalVnd: 0, rows: [] };
  const { startMs, endMs } = window;
  const { rows } = await tx.execute<{
    branchId: string;
    branchName: string;
    staffUserId: string;
    staffName: string;
    netVnd: string;
  }>(sql`
    SELECT p.branch_id::text AS "branchId", b.name AS "branchName",
           coalesce(o.actor_user_id, p.actor_user_id)::text AS "staffUserId",
           u.full_name AS "staffName",
           sum(CASE WHEN p.kind = 'payment' THEN p.amount_vnd ELSE -p.amount_vnd END)::text
             AS "netVnd"
      FROM customer_payments p
      LEFT JOIN customer_payments o
        ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = p.reverses_payment_id
      JOIN branches b
        ON b.tenant_id = current_setting('app.tenant_id')::uuid AND b.id = p.branch_id
      JOIN users u
        ON u.tenant_id = current_setting('app.tenant_id')::uuid
       AND u.id = coalesce(o.actor_user_id, p.actor_user_id)
     WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
       AND p.kind IN ('payment', 'reversal')
       AND p.created_at >= to_timestamp((${startMs}::double precision) / 1000)
       AND p.created_at < to_timestamp((${endMs}::double precision) / 1000)
       AND ${scopePredicate({ branchId: sql`p.branch_id` }, access)}
     GROUP BY p.branch_id, b.name, coalesce(o.actor_user_id, p.actor_user_id), u.full_name
     ORDER BY b.name, p.branch_id, coalesce(o.actor_user_id, p.actor_user_id)`);
  const items = rows.map((row) => ({
    branchId: row.branchId,
    branchName: row.branchName,
    staffUserId: row.staffUserId,
    staffName: row.staffName,
    netVnd: vndFromText(row.netVnd),
  }));
  return { totalVnd: items.reduce((sum, row) => sum + row.netVnd, 0), rows: items };
}

/**
 * S20-02b: scalar subquery, net VND collected in [start, end). Undefined without customer.payment.
 * The report.view branches win when there are any; else the scope of customer.payment (`assigned`
 * follows a merged customer to its surviving profile).
 */
export function collectedRevenueSql(
  access: { userId: string; payment: Scope | undefined; report: Scope | undefined },
  window: { start: string; end: string },
): SQL | undefined {
  const { userId, payment, report } = access;
  if (!payment) return undefined;
  let where: SQL;
  if (report && (report.all || report.branchIds.length > 0)) {
    where = scopePredicate({ branchId: sql`p.branch_id` }, { userId, scope: report });
  } else if (payment.all || payment.branchIds.length > 0 || payment.assigned) {
    const assignedTo = (id: string) => sql`EXISTS (
      SELECT 1 FROM customers c
        JOIN customer_assignees a
          ON a.tenant_id = current_setting('app.tenant_id')::uuid
         AND a.customer_id = coalesce(c.merged_into_id, c.id)
       WHERE c.tenant_id = current_setting('app.tenant_id')::uuid
         AND c.id = p.customer_id AND a.user_id = ${id}::uuid)`;
    where = scopePredicate({ branchId: sql`p.branch_id`, assignedTo }, { userId, scope: payment });
  } else {
    return undefined;
  }
  return sql`SELECT coalesce(sum(CASE WHEN p.kind = 'payment' THEN p.amount_vnd
                                      ELSE -p.amount_vnd END), 0)::float8
      FROM customer_payments p
     WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
       AND p.kind IN ('payment', 'reversal')
       AND p.created_at >= ${window.start}::timestamptz
       AND p.created_at < ${window.end}::timestamptz
       AND ${where}`;
}

export interface DebtorCursor {
  readonly debtVnd: number;
  readonly customerId: string;
}
export interface DebtorsQuery {
  readonly after?: DebtorCursor | undefined;
  readonly limit: number;
  /** Exclusive UTC bound (ms) of the ledger; undefined means now. */
  readonly asOfEndMs?: number | undefined;
}

const DEBT_CURSOR = /^(\d{1,16})\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const encodeDebtCursor = (debtVnd: number, customerId: string) =>
  Buffer.from(`${debtVnd}|${customerId}`).toString('base64url');

/** undefined: malformed or not a positive safe-integer debt with a UUID. */
export function decodeDebtCursor(cursor: string): DebtorCursor | undefined {
  const m = DEBT_CURSOR.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (m === null) return undefined;
  const debtVnd = Number(m[1]);
  if (!Number.isSafeInteger(debtVnd) || debtVnd <= 0 || String(debtVnd) !== m[1]) return undefined;
  return { debtVnd, customerId: m[2]!.toLowerCase() };
}

/**
 * V4: debt = active orders - net payments - grant balance spent on active orders. A `credit` without
 * a grant is not subtracted: that cash is already in the net payments.
 * With `asOfEndMs`, a cancelled order still counts when it was cancelled at or after the bound. Its
 * cancel time is `updated_at`, because cancelling is the only UPDATE on customer_orders; whoever adds
 * another UPDATE must add a `cancelled_at` column and use it here.
 */
function scopedDebtorsCte(access: CustomerAccess, asOfEndMs: number | undefined): SQL {
  const end = sql`to_timestamp((${asOfEndMs}::double precision) / 1000)`;
  const orderActive =
    asOfEndMs === undefined
      ? sql`o.status = 'active'`
      : sql`o.created_at < ${end} AND (o.status = 'active' OR o.updated_at >= ${end})`;
  const rowBefore = asOfEndMs === undefined ? sql`true` : sql`p.created_at < ${end}`;
  return sql`WITH entries AS (
      SELECT o.customer_id, i.unit_price_vnd * i.quantity AS vnd
        FROM customer_order_items i
        JOIN customer_orders o
          ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = i.order_id
       WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
         AND o.tenant_id = current_setting('app.tenant_id')::uuid
         AND (${orderActive})
      UNION ALL
      SELECT p.customer_id,
             CASE WHEN p.kind = 'payment' THEN -p.amount_vnd ELSE p.amount_vnd END AS vnd
        FROM customer_payments p
       WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
         AND p.kind IN ('payment', 'reversal')
         AND ${rowBefore}
      UNION ALL
      SELECT p.customer_id, -p.amount_vnd AS vnd
        FROM customer_payments p
        JOIN customer_orders o
          ON o.tenant_id = current_setting('app.tenant_id')::uuid AND o.id = p.order_id
       WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
         AND p.kind = 'credit' AND p.grant_id IS NOT NULL
         AND (${orderActive})
         AND ${rowBefore}
    ),
    per_customer AS (
      SELECT coalesce(c.merged_into_id, c.id) AS customer_id, sum(e.vnd) AS debt
        FROM entries e
        JOIN customers c
          ON c.tenant_id = current_setting('app.tenant_id')::uuid AND c.id = e.customer_id
       GROUP BY coalesce(c.merged_into_id, c.id)
      HAVING sum(e.vnd) > 0
    ),
    scoped AS (
      SELECT pc.customer_id, pc.debt
        FROM per_customer pc
        JOIN customers
          ON customers.tenant_id = current_setting('app.tenant_id')::uuid
         AND customers.id = pc.customer_id
       WHERE ${notMerged} AND ${customerScopeWhere(access)}
    )`;
}

/** Debtors with whole-customer positive debt, ordered by (debt DESC, customer_id ASC); the cursor
 * pages that order and count/totalDebtVnd cover every scoped debtor regardless of the cursor. */
export async function debtorsPage(tx: Tx, access: CustomerAccess, query: DebtorsQuery) {
  const stats = await tx.execute<{ count: number; totalDebtVnd: string }>(sql`
    ${scopedDebtorsCte(access, query.asOfEndMs)}
    SELECT count(*)::int AS "count", coalesce(sum(debt), 0)::text AS "totalDebtVnd"
      FROM scoped`);
  const after = query.after
    ? sql`WHERE debt < ${query.after.debtVnd}::bigint
        OR (debt = ${query.after.debtVnd}::bigint AND customer_id > ${query.after.customerId}::uuid)`
    : sql``;
  const { rows } = await tx.execute<{ customerId: string; debtVnd: string }>(sql`
    ${scopedDebtorsCte(access, query.asOfEndMs)}
    SELECT customer_id::text AS "customerId", debt::text AS "debtVnd"
      FROM scoped
      ${after}
     ORDER BY debt DESC, customer_id ASC
     LIMIT ${query.limit + 1}`);
  const page = rows.slice(0, query.limit);
  const items = page.map((row) => ({
    customerId: row.customerId,
    debtVnd: vndFromText(row.debtVnd),
  }));
  const last = items[items.length - 1];
  const stat = stats.rows[0]!;
  return {
    items,
    nextCursor:
      rows.length > query.limit && last ? encodeDebtCursor(last.debtVnd, last.customerId) : null,
    count: stat.count,
    totalDebtVnd: vndFromText(stat.totalDebtVnd),
  };
}
