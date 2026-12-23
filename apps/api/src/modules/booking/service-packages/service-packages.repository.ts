// S13-08b; erd.md §18 (migration 0111). Inside the caller's withTenant (RLS). Lock order: catalogue
// advisory lock → package row FOR UPDATE → services FOR SHARE (as the items guard of 0111).
import type { PackageKind } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import { isUuid } from '../booking-access.js';
type ItemRow = {
  serviceId: string;
  serviceName: string;
  serviceStatus: string;
  sessionsIncluded: number | null;
};
export type PackageRow = {
  id: string;
  name: string;
  description: string | null;
  referencePriceVnd: number | null;
  sortOrder: number;
  status: 'active' | 'archived';
  kind: PackageKind;
  validDays: number | null;
  imageKey: string | null;
  version: number;
  updatedAt: string;
  items: ItemRow[];
};
/** Optional ones default on insert (null, null, 0, 'sessions', null); `kind` is never updated. */
export type PackageFields = {
  name: string;
  description?: string | null;
  referencePriceVnd?: number | null;
  sortOrder?: number;
  kind?: PackageKind;
  validDays?: number | null;
};
export type ItemInput = { serviceId: string; sessionsIncluded: number | null };
export const LIST_LIMIT = 300;
const COLUMNS = sql`p.id::text AS "id", p.name, p.description,
  p.reference_price_vnd::float8 AS "referencePriceVnd", p.sort_order AS "sortOrder", p.status,
  p.kind, p.valid_days AS "validDays",
  p.image_key AS "imageKey", p.version,
  to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
  coalesce((SELECT json_agg(json_build_object('serviceId', s.id::text, 'serviceName', s.name,
      'serviceStatus', s.status, 'sessionsIncluded', i.sessions_included)
      ORDER BY lower(s.name), s.id)
    FROM service_package_items i
    JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
    WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id), '[]'::json) AS "items"`;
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
export const isNameTaken = (e: unknown) => hasConstraint(e, '23505', 'service_packages_name_key');
export const isGuard = (e: unknown, name: string) => hasConstraint(e, '23514', name);
/** Serializes package creates and restores of one tenant until commit. */
export const lockCatalog = (tx: Tx) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(
    hashtextextended('service_packages:' || current_setting('app.tenant_id'), 0))`);
export const countActive = async (tx: Tx) =>
  (
    await rowsOf<{ n: number }>(
      tx,
      sql`SELECT count(*)::int AS "n" FROM service_packages WHERE status = 'active'`,
    )
  )[0]!.n;
export const listPackages = (tx: Tx, includeArchived: boolean) =>
  rowsOf<PackageRow>(
    tx,
    sql`SELECT ${COLUMNS} FROM service_packages p
      WHERE (${includeArchived}::boolean OR p.status = 'active')
      ORDER BY p.status, p.sort_order, lower(p.name), p.id LIMIT ${LIST_LIMIT}`,
  );
/** undefined: missing, another tenant's or not a uuid. `update` locks the row first. */
export async function findPackage(
  tx: Tx,
  id: string,
  lock?: 'update',
): Promise<PackageRow | undefined> {
  if (!isUuid(id)) return undefined;
  if (lock === 'update') {
    const sel = sql`SELECT 1 AS "one" FROM service_packages WHERE id = ${id}::uuid FOR UPDATE`;
    if ((await rowsOf(tx, sel)).length === 0) return undefined;
  }
  const sel = sql`SELECT ${COLUMNS} FROM service_packages p WHERE p.id = ${id}::uuid`;
  return (await rowsOf<PackageRow>(tx, sel))[0];
}
export async function insertPackage(tx: Tx, f: PackageFields, userId: string): Promise<string> {
  const id = uuidv7();
  await tx.execute(
    sql`INSERT INTO service_packages (id, tenant_id, name, description, reference_price_vnd,
      sort_order, kind, valid_days, created_by, updated_by)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${f.name},
      ${f.description ?? null}, ${f.referencePriceVnd ?? null}, ${f.sortOrder ?? 0},
      ${f.kind ?? 'sessions'}, ${f.validDays ?? null},
      ${userId}::uuid, ${userId}::uuid)`,
  );
  return id;
}
async function bump(tx: Tx, id: string, version: number, set: SQL, userId: string) {
  const rows = await rowsOf(
    tx,
    sql`UPDATE service_packages SET ${set}, version = version + 1, updated_by = ${userId}::uuid,
      updated_at = now() WHERE id = ${id}::uuid AND version = ${version} RETURNING id`,
  );
  return rows.length === 1;
}
/** archived_at follows status (kept when re-archived). */
export const updatePackage = (
  tx: Tx,
  id: string,
  version: number,
  f: PackageFields & { status: PackageRow['status']; validDays: number | null },
  userId: string,
) =>
  bump(
    tx,
    id,
    version,
    sql`name = ${f.name}, description = ${f.description},
      reference_price_vnd = ${f.referencePriceVnd}, sort_order = ${f.sortOrder},
      valid_days = ${f.validDays}, status = ${f.status},
      archived_at = CASE WHEN ${f.status} = 'archived' THEN coalesce(archived_at, now()) END`,
    userId,
  );
export const setImageKey = (tx: Tx, id: string, ver: number, key: string | null, user: string) =>
  bump(tx, id, ver, sql`image_key = ${key}`, user);
export async function replaceItems(tx: Tx, packageId: string, items: readonly ItemInput[]) {
  await tx.execute(sql`DELETE FROM service_package_items WHERE package_id = ${packageId}::uuid`);
  for (const item of items)
    await tx.execute(
      sql`INSERT INTO service_package_items (id, tenant_id, package_id, service_id,
        sessions_included)
      VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${packageId}::uuid,
        ${item.serviceId}::uuid, ${item.sessionsIncluded})`,
    );
}
/** The ids among `ids` that are active services of this tenant, locked FOR SHARE. */
export async function activeServiceIds(tx: Tx, ids: readonly string[]): Promise<Set<string>> {
  const list = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await rowsOf<{ id: string }>(
    tx,
    sql`SELECT id::text AS "id" FROM services
      WHERE status = 'active' AND id IN (${list}) ORDER BY id FOR SHARE`,
  );
  return new Set(rows.map((row) => row.id));
}
