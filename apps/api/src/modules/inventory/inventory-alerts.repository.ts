// S8-13b; erd.md decision 64: live alerts share SQL with the dashboard, under tenant RLS.
import type { LotAlert, LowStockAlert } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { badRequest, type Coverage, coverageOf, rowsOf } from './inventory-access.js';
import { inventoryEnabled } from './inventory-scope.js';

export type AlertCounts = {
  lowStock: number;
  expiring: number;
  expired: number;
  pendingIssues: number;
};
type Page = { warehouseId?: string | undefined; limit: number };
const today = sql`(clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;
const daysSetting = sql`COALESCE((SELECT expiry_alert_days FROM inventory_settings), 30)`;
const covered = (cov: Coverage) =>
  cov.all ? sql`true` : sql`w.branch_id = ANY(${sql.param(cov.branchIds)}::uuid[])`;
const warehouseFilter = (id?: string) => (id ? sql`AND w.id = ${id}::uuid` : sql``);
const lowStock = (cov: Coverage, warehouseId?: string) => sql`
  FROM stock_min_levels m
  JOIN warehouses w ON w.tenant_id = m.tenant_id AND w.id = m.warehouse_id
  JOIN products p ON p.tenant_id = m.tenant_id AND p.id = m.product_id
  CROSS JOIN LATERAL (SELECT COALESCE(SUM(b.quantity), 0) AS quantity FROM stock_balances b
    WHERE b.tenant_id = m.tenant_id AND b.warehouse_id = m.warehouse_id AND b.product_id = m.product_id) total
  WHERE w.status = 'active' AND p.status = 'active' AND total.quantity < m.min_quantity
    AND ${covered(cov)} ${warehouseFilter(warehouseId)}`;
const lots = (cov: Coverage, days: SQL, kind: 'expiring' | 'expired', warehouseId?: string) => sql`
  FROM stock_balances b
  JOIN stock_lots l ON l.tenant_id = b.tenant_id AND l.product_id = b.product_id AND l.lot_code = b.lot_code
  JOIN warehouses w ON w.tenant_id = b.tenant_id AND w.id = b.warehouse_id
  JOIN products p ON p.tenant_id = b.tenant_id AND p.id = b.product_id
  WHERE b.quantity > 0 AND ${covered(cov)} ${warehouseFilter(warehouseId)}
    AND ${kind === 'expired' ? sql`l.expiry_date < ${today}` : sql`l.expiry_date BETWEEN ${today} AND ${today} + (${days})::int`}`;
export const lowStockCountSql = (cov: Coverage, warehouseId?: string): SQL =>
  sql`SELECT count(*)::int ${lowStock(cov, warehouseId)}`;
export const expiringCountSql = (cov: Coverage, days: SQL, warehouseId?: string): SQL =>
  sql`SELECT count(*)::int ${lots(cov, days, 'expiring', warehouseId)}`;
export async function expiryDays(tx: Tx) {
  return (await rowsOf<{ days: number }>(tx, sql`SELECT ${daysSetting} AS days`))[0]!.days;
}
export async function countAlerts(tx: Tx, cov: Coverage, days: number, warehouseId?: string) {
  return (
    await rowsOf<AlertCounts>(
      tx,
      sql`SELECT
    (${lowStockCountSql(cov, warehouseId)}) AS "lowStock",
    (${expiringCountSql(cov, sql`${days}`, warehouseId)}) AS expiring,
    (SELECT count(*)::int ${lots(cov, sql`${days}`, 'expired', warehouseId)}) AS expired,
    (SELECT count(*)::int FROM stock_pending_issues i WHERE
      ((i.warehouse_id IS NULL AND ${cov.all}) OR i.warehouse_id IN (SELECT w.id FROM warehouses w WHERE ${covered(cov)}))
      ${warehouseId ? sql`AND i.warehouse_id = ${warehouseId}::uuid` : sql``}
      AND NOT EXISTS (SELECT 1 FROM stock_pending_issue_resolutions r
        WHERE r.tenant_id = i.tenant_id AND r.pending_issue_id = i.id)) AS "pendingIssues"`,
    )
  )[0]!;
}

/** The single inventory push audience rule, evaluated from current permissions and stock. */
export async function alertCountsForUser(tx: Tx, userId: string): Promise<AlertCounts | undefined> {
  const loaded = await loadEffectivePermissions(tx, userId);
  if (loaded === undefined || !(await inventoryEnabled(tx))) return undefined;
  const cov = coverageOf(loaded.effective, ['inventory.manage']);
  if (!cov.all && cov.branchIds.length === 0) return undefined;
  const counts = await countAlerts(tx, cov, await expiryDays(tx));
  return Object.values(counts).every((count) => count === 0) ? undefined : counts;
}

async function checkAfter(tx: Tx, cov: Coverage, warehouseId?: string) {
  if (
    warehouseId &&
    !(
      await rowsOf(
        tx,
        sql`SELECT 1 FROM warehouses w WHERE w.id = ${warehouseId}::uuid AND ${covered(cov)}`,
      )
    ).length
  )
    throw badRequest();
}
export async function listLowStock(
  tx: Tx,
  cov: Coverage,
  q: Page & { after?: [string, string] | undefined },
) {
  await checkAfter(tx, cov, q.after?.[0]);
  return rowsOf<LowStockAlert>(
    tx,
    sql`SELECT 'low_stock' AS kind, w.id::text AS "warehouseId",
    p.id::text AS "productId", p.code AS "productCode", p.name AS "productName", p.base_unit AS "baseUnit",
    total.quantity::text AS quantity, m.min_quantity::text AS "minQuantity" ${lowStock(cov, q.warehouseId)}
    ${q.after ? sql`AND (m.warehouse_id, m.product_id) > (${q.after[0]}::uuid, ${q.after[1]}::uuid)` : sql``}
    ORDER BY m.warehouse_id, m.product_id LIMIT ${q.limit + 1}`,
  );
}
export async function listLots(
  tx: Tx,
  cov: Coverage,
  q: Page & { days: number; after?: [string, string, string, string] | undefined },
  kind: 'expiring' | 'expired',
) {
  await checkAfter(tx, cov, q.after?.[1]);
  return rowsOf<LotAlert>(
    tx,
    sql`SELECT ${kind}::text AS kind, w.id::text AS "warehouseId",
    p.id::text AS "productId", p.code AS "productCode", p.name AS "productName", p.base_unit AS "baseUnit",
    b.lot_code AS "lotCode", l.expiry_date::text AS "expiryDate", b.quantity::text AS quantity,
    (l.expiry_date - ${today})::int AS "daysLeft" ${lots(cov, sql`${q.days}`, kind, q.warehouseId)}
    ${q.after ? sql`AND (l.expiry_date, b.warehouse_id, b.product_id, b.lot_code) > (${q.after[0]}::date, ${q.after[1]}::uuid, ${q.after[2]}::uuid, ${q.after[3]})` : sql``}
    ORDER BY l.expiry_date, b.warehouse_id, b.product_id, b.lot_code LIMIT ${q.limit + 1}`,
  );
}
