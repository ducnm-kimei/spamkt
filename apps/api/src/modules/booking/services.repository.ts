// S4-05c; erd.md §14 (services, branch_services; GRANT columns of migrations 0052, 0059);
// CLAUDE.md invariants 1, 2. Inside the caller's withTenant (RLS): another tenant's row is
// missing. Writes name only the granted columns. The active-service cap is counted under a
// per-tenant advisory lock, never a lock on `tenants` (erd.md lock order, khuôn
// definitions.repository.ts), so two creates at the edge cannot both pass.
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { isUuid } from './booking-access.js';

export type ServiceRow = {
  id: string;
  name: string;
  category: string | null;
  description: string | null;
  durationMinutes: number;
  cleanupMinutes: number;
  priceVnd: number | null;
  requiresDoctor: boolean;
  resourceKind: 'room' | 'bed' | 'machine' | null;
  sortOrder: number;
  /** Object key of the image (S28-02); stays in the API, DTOs carry a signed URL instead. */
  imageKey: string | null;
  status: 'active' | 'archived';
  version: number;
  updatedAt: string;
};
export type ServiceFields = Omit<
  ServiceRow,
  'id' | 'status' | 'version' | 'updatedAt' | 'imageKey'
>;
export type BranchServiceRow = {
  serviceId: string;
  enabled: boolean;
  durationMinutes: number | null;
  cleanupMinutes: number | null;
};
export const SERVICE_NAME_KEY = 'services_name_key';

const COLUMNS = sql`s.id::text AS "id", s.name, s.category, s.description,
  s.duration_minutes AS "durationMinutes", s.cleanup_minutes AS "cleanupMinutes",
  s.price_vnd AS "priceVnd", s.requires_doctor AS "requiresDoctor",
  s.resource_kind AS "resourceKind", s.sort_order AS "sortOrder", s.image_key AS "imageKey",
  s.status, s.version,
  to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`;
const BRANCH_COLUMNS = sql`service_id::text AS "serviceId", enabled,
  duration_minutes AS "durationMinutes", cleanup_minutes AS "cleanupMinutes"`;
const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;

/** True when `error` (or a driver cause, at most 5 levels) has SQLSTATE `code` and matches `test`. */
function hasPgError(error: unknown, code: string, test: (x: Record<string, unknown>) => boolean) {
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const x = e as Record<string, unknown>;
    if (x.code === code && test(x)) return true;
    e = x.cause;
  }
  return false;
}
export const isNameTaken = (e: unknown) =>
  hasPgError(e, '23505', (x) => x.constraint === SERVICE_NAME_KEY);
/** The doctor-only trigger of migration 0054 (requires_doctor false -> true, a non-doctor holds it). */
export const isNotQualified = (e: unknown) =>
  hasPgError(
    e,
    '23514',
    (x) => typeof x.message === 'string' && x.message.startsWith('PERFORMER_NOT_QUALIFIED'),
  );

/** Serializes service creates and restores of one tenant until commit. */
export const lockTenantServices = (tx: Tx) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(
    hashtextextended('services:' || current_setting('app.tenant_id'), 0))`);
export const countActive = async (tx: Tx) =>
  (
    await rowsOf<{ n: number }>(
      tx,
      sql`SELECT count(*)::int AS "n" FROM services WHERE status = 'active'`,
    )
  )[0]!.n;

export const listServices = (tx: Tx, includeArchived: boolean) =>
  rowsOf<ServiceRow>(
    tx,
    sql`SELECT ${COLUMNS} FROM services s
      WHERE (${includeArchived}::boolean OR s.status = 'active')
      ORDER BY s.sort_order, lower(s.name), s.id`,
  );

/** undefined: missing, another tenant's (RLS) or not a uuid. */
export async function findService(
  tx: Tx,
  id: string,
  lock: 'update' | 'share',
): Promise<ServiceRow | undefined> {
  if (!isUuid(id)) return undefined;
  const suffix = lock === 'update' ? sql`FOR UPDATE` : sql`FOR SHARE`;
  return (
    await rowsOf<ServiceRow>(
      tx,
      sql`SELECT ${COLUMNS} FROM services s
    WHERE s.id = ${id}::uuid ${suffix}`,
    )
  )[0];
}

export async function insertService(tx: Tx, f: ServiceFields): Promise<ServiceRow> {
  return (
    await rowsOf<ServiceRow>(
      tx,
      sql`INSERT INTO services AS s (id, tenant_id, name, category, description, duration_minutes,
        cleanup_minutes, price_vnd, requires_doctor, resource_kind, sort_order)
      VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${f.name}, ${f.category},
        ${f.description}, ${f.durationMinutes}, ${f.cleanupMinutes}, ${f.priceVnd},
        ${f.requiresDoctor}, ${f.resourceKind}, ${f.sortOrder})
      RETURNING ${COLUMNS}`,
    )
  )[0]!;
}

/** undefined: the version moved (0 rows). archived_at follows status (kept when re-archived). */
export async function updateService(
  tx: Tx,
  id: string,
  version: number,
  f: ServiceFields & { status: ServiceRow['status'] },
): Promise<ServiceRow | undefined> {
  return (
    await rowsOf<ServiceRow>(
      tx,
      sql`UPDATE services s SET name = ${f.name}, category = ${f.category},
        description = ${f.description}, duration_minutes = ${f.durationMinutes},
        cleanup_minutes = ${f.cleanupMinutes}, price_vnd = ${f.priceVnd},
        requires_doctor = ${f.requiresDoctor}, resource_kind = ${f.resourceKind},
        sort_order = ${f.sortOrder}, status = ${f.status},
        archived_at = CASE WHEN ${f.status} = 'archived' THEN coalesce(archived_at, now()) END,
        version = version + 1, updated_at = now()
      WHERE s.id = ${id}::uuid AND s.version = ${version}
      RETURNING ${COLUMNS}`,
    )
  )[0];
}

/** Active services with the branch's row (none = not offered) and the effective durations. */
export const listBranchServices = (tx: Tx, branchId: string) =>
  rowsOf<
    ServiceRow & {
      enabled: boolean;
      overrideDuration: number | null;
      overrideCleanup: number | null;
    }
  >(
    tx,
    sql`SELECT ${COLUMNS}, coalesce(bs.enabled, false) AS "enabled",
      bs.duration_minutes AS "overrideDuration", bs.cleanup_minutes AS "overrideCleanup"
    FROM services s LEFT JOIN branch_services bs ON bs.tenant_id = s.tenant_id
      AND bs.branch_id = ${branchId}::uuid AND bs.service_id = s.id
    WHERE s.status = 'active' ORDER BY s.sort_order, lower(s.name), s.id`,
  );

/** Public booking link (S16-11a): active services enabled at the branch, without a sample
 *  service the spa has not changed yet (no PATCH change: version 1; branch row never changed). */
export const listBookableBranchServices = (tx: Tx, branchId: string) =>
  rowsOf<
    ServiceRow & {
      enabled: boolean;
      overrideDuration: number | null;
      overrideCleanup: number | null;
    }
  >(
    tx,
    sql`SELECT ${COLUMNS}, true AS "enabled", bs.duration_minutes AS "overrideDuration",
      bs.cleanup_minutes AS "overrideCleanup"
    FROM services s JOIN branch_services bs ON bs.tenant_id = s.tenant_id
      AND bs.branch_id = ${branchId}::uuid AND bs.service_id = s.id
    WHERE s.status = 'active' AND bs.enabled
      AND (s.sample_key IS NULL OR s.version > 1 OR bs.updated_at > bs.created_at)
    ORDER BY s.sort_order, lower(s.name), s.id`,
  );

export async function findBranchService(tx: Tx, branchId: string, serviceId: string) {
  return (
    await rowsOf<BranchServiceRow>(
      tx,
      sql`SELECT ${BRANCH_COLUMNS} FROM branch_services
      WHERE branch_id = ${branchId}::uuid AND service_id = ${serviceId}::uuid FOR UPDATE`,
    )
  )[0];
}

/** Replaces the branch's row (last write wins); only the granted columns are updated. */
export async function upsertBranchService(
  tx: Tx,
  branchId: string,
  row: BranchServiceRow,
): Promise<BranchServiceRow> {
  return (
    await rowsOf<BranchServiceRow>(
      tx,
      sql`INSERT INTO branch_services (tenant_id, branch_id, service_id, enabled, duration_minutes,
        cleanup_minutes)
      VALUES (current_setting('app.tenant_id')::uuid, ${branchId}::uuid, ${row.serviceId}::uuid,
        ${row.enabled}, ${row.durationMinutes}, ${row.cleanupMinutes})
      ON CONFLICT (tenant_id, branch_id, service_id) DO UPDATE SET enabled = EXCLUDED.enabled,
        duration_minutes = EXCLUDED.duration_minutes, cleanup_minutes = EXCLUDED.cleanup_minutes,
        updated_at = now()
      RETURNING ${BRANCH_COLUMNS}`,
    )
  )[0]!;
}

/** Sets or clears the image key under the caller's row lock; false when the version moved. */
export async function setImageKey(
  tx: Tx,
  id: string,
  version: number,
  key: string | null,
): Promise<boolean> {
  return (
    (
      await rowsOf<{ id: string }>(
        tx,
        sql`UPDATE services SET image_key = ${key}, version = version + 1, updated_at = now()
      WHERE id = ${id}::uuid AND version = ${version} RETURNING id`,
      )
    ).length > 0
  );
}
