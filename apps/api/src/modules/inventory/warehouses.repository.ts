// S8-07b; migration 0080. Coverage is an additional SQL restriction within tenant RLS.
import type { Warehouse } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { badRequest, type Coverage, isUuid, rowsOf } from './inventory-access.js';

const COLUMNS = sql`w.id::text AS id, w.branch_id::text AS "branchId", w.name,
  w.is_default AS "isDefault", w.status, w.version,
  to_char(w.archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "archivedAt",
  to_char(w.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  to_char(w.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`;
const covered = (cov: Coverage) =>
  cov.all ? sql`true` : sql`w.branch_id = ANY(${sql.param(cov.branchIds)}::uuid[])`;
export async function listWarehouses(
  tx: Tx,
  cov: Coverage,
  q: { status: string; branchId?: string | undefined; limit: number; cursorId?: string },
) {
  if (q.cursorId && !(await findWarehouse(tx, q.cursorId, cov))) throw badRequest();
  return rowsOf<Warehouse>(
    tx,
    sql`SELECT ${COLUMNS} FROM warehouses w
    WHERE ${covered(cov)} AND (${q.status} = 'all' OR w.status = ${q.status})
      AND (${q.branchId ?? null}::uuid IS NULL OR w.branch_id = ${q.branchId ?? null}::uuid)
      ${q.cursorId ? sql`AND (lower(w.name), w.id) > (SELECT lower(name), id FROM warehouses WHERE id = ${q.cursorId}::uuid)` : sql``}
    ORDER BY lower(w.name), w.id LIMIT ${q.limit + 1}`,
  );
}
export async function findWarehouse(tx: Tx, id: string, cov: Coverage, lock = false) {
  if (!isUuid(id)) return undefined;
  return (
    await rowsOf<Warehouse>(
      tx,
      sql`SELECT ${COLUMNS} FROM warehouses w
    WHERE w.id = ${id}::uuid AND ${covered(cov)} ${lock ? sql`FOR UPDATE` : sql``}`,
    )
  )[0];
}
export async function branchStatus(tx: Tx, id: string) {
  return (
    await rowsOf<{ status: string }>(
      tx,
      sql`SELECT status FROM branches WHERE id = ${id}::uuid FOR SHARE`,
    )
  )[0]?.status;
}
export async function insertWarehouse(
  tx: Tx,
  cov: Coverage,
  f: Pick<Warehouse, 'name' | 'branchId'>,
) {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO warehouses (id, tenant_id, name, branch_id)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${f.name}, ${f.branchId}::uuid)`);
  return (await findWarehouse(tx, id, cov))!;
}
export async function updateWarehouse(
  tx: Tx,
  id: string,
  version: number,
  cov: Coverage,
  f: Pick<Warehouse, 'name'> | Pick<Warehouse, 'status'>,
) {
  const changes =
    'status' in f
      ? sql`status = ${f.status}, archived_at = CASE WHEN ${f.status} = 'archived' THEN now() ELSE NULL END, is_default = false`
      : sql`name = ${f.name}`;
  return (
    (
      await rowsOf<{ id: string }>(
        tx,
        sql`UPDATE warehouses w SET ${changes}, version = version + 1, updated_at = now()
    WHERE w.id = ${id}::uuid AND w.version = ${version} AND ${covered(cov)} RETURNING w.id`,
      )
    ).length > 0
  );
}

export async function hasStock(tx: Tx, id: string): Promise<boolean> {
  const rows = await rowsOf<{ hasStock: boolean }>(
    tx,
    sql`SELECT EXISTS (
      SELECT 1 FROM stock_balances
      WHERE warehouse_id = ${id.toLowerCase()}::uuid AND quantity <> 0
    ) AS "hasStock"`,
  );
  return rows[0]?.hasStock ?? false;
}

export async function setBranchDefault(tx: Tx, id: string, branchId: string, version: number) {
  // Acquire the branch lock before locking any warehouse, including the previous default.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
    current_setting('app.tenant_id')::uuid::text || ':wh-default:' || ${branchId.toLowerCase()}, 0))`);
  await tx.execute(sql`UPDATE warehouses SET is_default = false, version = version + 1, updated_at = now()
    WHERE branch_id = ${branchId}::uuid AND is_default AND id <> ${id}::uuid`);
  return (
    (
      await rowsOf<{ id: string }>(
        tx,
        sql`UPDATE warehouses
    SET is_default = true, version = version + 1, updated_at = now()
    WHERE id = ${id}::uuid AND version = ${version} RETURNING id`,
      )
    ).length > 0
  );
}
