// S32-04 P2; migration 0131. Inside the caller's withTenant (RLS). Lock order: catalogue advisory
// lock → voucher row FOR UPDATE.
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import { isUuid } from '../booking-access.js';

export type VoucherRow = {
  id: string;
  name: string;
  faceValueVnd: number;
  salePriceVnd: number;
  validDays: number | null;
  sortOrder: number;
  status: 'active' | 'archived';
  version: number;
  updatedAt: string;
};
/** `validDays` and `sortOrder` default on insert (null, 0); an update passes them all. */
export type VoucherFields = {
  name: string;
  faceValueVnd: number;
  salePriceVnd: number;
  validDays?: number | null;
  sortOrder?: number;
};
export const LIST_LIMIT = 300;
const COLUMNS = sql`v.id::text AS "id", v.name, v.face_value_vnd::float8 AS "faceValueVnd",
  v.sale_price_vnd::float8 AS "salePriceVnd", v.valid_days AS "validDays",
  v.sort_order AS "sortOrder", v.status, v.version,
  to_char(v.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`;
const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;
/** `error` (or a driver cause, 5 levels at most) has SQLSTATE `code` and `constraint`. */
function hasConstraint(error: unknown, code: string, constraint: string) {
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const x = e as Record<string, unknown>;
    if (x.code === code && x.constraint === constraint) return true;
    e = x.cause;
  }
  return false;
}
export const isNameTaken = (e: unknown) => hasConstraint(e, '23505', 'vouchers_name_key');
export const isGuard = (e: unknown, name: string) => hasConstraint(e, '23514', name);
/** Serializes voucher creates and restores of one tenant until commit. */
export const lockCatalog = (tx: Tx) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(
    hashtextextended('vouchers:' || current_setting('app.tenant_id'), 0))`);
export const countActive = async (tx: Tx) =>
  (
    await rowsOf<{ n: number }>(
      tx,
      sql`SELECT count(*)::int AS "n" FROM vouchers WHERE status = 'active'`,
    )
  )[0]!.n;
export const listVouchers = (tx: Tx, includeArchived: boolean) =>
  rowsOf<VoucherRow>(
    tx,
    sql`SELECT ${COLUMNS} FROM vouchers v
      WHERE (${includeArchived}::boolean OR v.status = 'active')
      ORDER BY v.status, v.sort_order, lower(v.name), v.id LIMIT ${LIST_LIMIT}`,
  );
/** undefined: missing, another tenant's or not a uuid. `update` locks the row first. */
export async function findVoucher(
  tx: Tx,
  id: string,
  lock?: 'update',
): Promise<VoucherRow | undefined> {
  if (!isUuid(id)) return undefined;
  if (lock === 'update') {
    const sel = sql`SELECT 1 AS "one" FROM vouchers WHERE id = ${id}::uuid FOR UPDATE`;
    if ((await rowsOf(tx, sel)).length === 0) return undefined;
  }
  const sel = sql`SELECT ${COLUMNS} FROM vouchers v WHERE v.id = ${id}::uuid`;
  return (await rowsOf<VoucherRow>(tx, sel))[0];
}
export async function insertVoucher(tx: Tx, f: VoucherFields, userId: string): Promise<string> {
  const id = uuidv7();
  await tx.execute(
    sql`INSERT INTO vouchers (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days,
      sort_order, created_by, updated_by)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${f.name}, ${f.faceValueVnd},
      ${f.salePriceVnd}, ${f.validDays ?? null}, ${f.sortOrder ?? 0},
      ${userId}::uuid, ${userId}::uuid)`,
  );
  return id;
}
/** archived_at follows status (kept when re-archived). False when the version moved. */
export async function updateVoucher(
  tx: Tx,
  id: string,
  version: number,
  f: VoucherFields & { status: VoucherRow['status'] },
  userId: string,
) {
  const rows = await rowsOf(
    tx,
    sql`UPDATE vouchers SET name = ${f.name}, face_value_vnd = ${f.faceValueVnd},
      sale_price_vnd = ${f.salePriceVnd}, valid_days = ${f.validDays},
      sort_order = ${f.sortOrder}, status = ${f.status},
      archived_at = CASE WHEN ${f.status} = 'archived' THEN coalesce(archived_at, now()) END,
      version = version + 1, updated_by = ${userId}::uuid, updated_at = now()
      WHERE id = ${id}::uuid AND version = ${version} RETURNING id`,
  );
  return rows.length === 1;
}
