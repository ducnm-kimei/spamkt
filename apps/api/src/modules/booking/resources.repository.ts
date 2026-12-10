// S4-05d; erd.md §14 (resources, GRANT columns of migrations 0052, 0059); CLAUDE.md invariants 1, 2.
// Inside the caller's withTenant (RLS). The active-resource cap is counted under a per-(tenant,
// branch) advisory lock, never a lock on `branches` (RBAC locks it in its own order, erd.md §4).
// The in-use check only counts rows; it returns no appointment data.
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { OCCUPYING_STATUSES } from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { isUuid } from './booking-access.js';

export type ResourceRow = {
  id: string;
  branchId: string;
  name: string;
  kind: 'room' | 'bed' | 'machine';
  capacity: number;
  status: 'active' | 'archived';
  version: number;
};
export type ResourceFields = Omit<ResourceRow, 'id' | 'branchId' | 'version'>;
export const RESOURCE_NAME_KEY = 'resources_name_key';

const COLUMNS = sql`r.id::text AS "id", r.branch_id::text AS "branchId", r.name, r.kind,
  r.capacity, r.status, r.version`;
const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;

/** True for a unique violation of the active-name index (also seen through a driver cause). */
export function isNameTaken(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const x = e as Record<string, unknown>;
    if (x.code === '23505' && x.constraint === RESOURCE_NAME_KEY) return true;
    e = x.cause;
  }
  return false;
}

/**
 * Serializes, until commit, the writes of one branch that can add an active resource: creates and
 * updates whose body sets status 'active' (restores). Archives do not take it. The key hashes the
 * canonical (lower-case) uuid text, so every spelling of one branch id shares one lock.
 */
export const lockBranchResources = (tx: Tx, branchId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
    'resources:' || current_setting('app.tenant_id') || ':' || ${branchId}::uuid::text, 0))`);

/** Match lockFrame's ascending row order; re-read active resources after any wait. */
export const lockActiveBranchResources = (tx: Tx, branchId: string) =>
  tx.execute(sql`SELECT id FROM resources
    WHERE branch_id = ${branchId}::uuid AND status = 'active' ORDER BY id FOR UPDATE`);

export const countActive = async (tx: Tx, branchId: string) =>
  (
    await rowsOf<{ n: number }>(
      tx,
      sql`SELECT count(*)::int AS "n" FROM resources
        WHERE branch_id = ${branchId}::uuid AND status = 'active'`,
    )
  )[0]!.n;

export const listResources = (tx: Tx, branchId: string, includeArchived: boolean) =>
  rowsOf<ResourceRow>(
    tx,
    sql`SELECT ${COLUMNS} FROM resources r WHERE r.branch_id = ${branchId}::uuid
      AND (${includeArchived}::boolean OR r.status = 'active')
      ORDER BY r.kind, lower(r.name), r.id`,
  );

/** Locked row of the branch; undefined: missing, another branch's or tenant's (RLS), not a uuid. */
export async function findResource(tx: Tx, branchId: string, id: string) {
  if (!isUuid(id)) return undefined;
  return (
    await rowsOf<ResourceRow>(
      tx,
      sql`SELECT ${COLUMNS} FROM resources r
        WHERE r.id = ${id}::uuid AND r.branch_id = ${branchId}::uuid FOR UPDATE`,
    )
  )[0];
}

export async function insertResource(tx: Tx, branchId: string, f: ResourceFields) {
  return (
    await rowsOf<ResourceRow>(
      tx,
      sql`INSERT INTO resources AS r (id, tenant_id, branch_id, name, kind, capacity)
        VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${branchId}::uuid,
          ${f.name}, ${f.kind}, ${f.capacity})
        RETURNING ${COLUMNS}`,
    )
  )[0]!;
}

/** undefined: the version moved (0 rows). archived_at follows status. */
export async function updateResource(tx: Tx, id: string, version: number, f: ResourceFields) {
  return (
    await rowsOf<ResourceRow>(
      tx,
      sql`UPDATE resources r SET name = ${f.name}, kind = ${f.kind}, capacity = ${f.capacity},
        status = ${f.status},
        archived_at = CASE WHEN ${f.status} = 'archived' THEN coalesce(archived_at, now()) END,
        version = version + 1, updated_at = now()
        WHERE r.id = ${id}::uuid AND r.version = ${version}
        RETURNING ${COLUMNS}`,
    )
  )[0];
}

/** Future occupying appointments plus live holds that use the resource (a count, nothing more). */
export async function countInUse(tx: Tx, id: string): Promise<number> {
  const statuses = sql.param([...OCCUPYING_STATUSES]);
  return (
    await rowsOf<{ n: number }>(
      tx,
      sql`SELECT (
        (SELECT count(*) FROM appointments WHERE resource_id = ${id}::uuid
          AND status = ANY(${statuses}::text[]) AND blocked_until > now())
        + (SELECT count(*) FROM appointment_holds WHERE resource_id = ${id}::uuid
          AND released_at IS NULL AND expires_at > now()))::int AS "n"`,
    )
  )[0]!.n;
}
