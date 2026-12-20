// Branch reads and profile edits (S1-12c; US-TEN-09), inside the caller's withTenant transaction (RLS).
// Reads use MEMBERSHIP coverage (like /api/me; the catalogue has no branch.view): chain-wide membership
// covers every branch, otherwise the branches of the user's assignments. The coverage becomes a
// verified Scope and goes through scopedWhere with branches.id as the branch column, so list, detail
// and update share one predicate; a branch outside it, missing or of another tenant is the same 404.
import type { BranchList, BranchListQuery, Scope } from '@spamkt/shared';
import { and, asc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { branches, userBranchRoles } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { type ScopeAccess, scopedWhere, verifiedScope } from '../rbac/scope-sql.js';

const RESOURCE = { branchId: branches.id } as const;
const PROJECTION = {
  id: branches.id,
  name: branches.name,
  address: branches.address,
  phone: branches.phoneE164,
  status: branches.status,
};

/** The caller's membership coverage as a Scope (chain-wide: all; else the assigned branches; none: undefined). */
export async function membershipScope(tx: Tx, userId: string): Promise<Scope | undefined> {
  // Same eligibility as /api/me readProfile: chain-wide, or the assigned branch is active.
  const rows = await tx
    .select({ branchId: userBranchRoles.branchId })
    .from(userBranchRoles)
    .leftJoin(
      branches,
      and(
        eq(branches.tenantId, userBranchRoles.tenantId),
        eq(branches.id, userBranchRoles.branchId),
      ),
    )
    .where(
      and(
        eq(userBranchRoles.userId, userId),
        or(isNull(userBranchRoles.branchId), eq(branches.status, 'active')),
      ),
    );
  if (rows.length === 0) return undefined; // no membership: covers nothing (fail closed)
  const all = rows.some((r) => r.branchId === null);
  const ids = [...new Set(rows.flatMap((r) => (r.branchId === null ? [] : [r.branchId])))].sort();
  return verifiedScope({ all, branchIds: all ? [] : ids, assigned: false, own: false });
}

export async function listBranches(
  tx: Tx,
  access: ScopeAccess,
  query: { cursor?: string; limit: number; status: NonNullable<BranchListQuery['status']> },
): Promise<BranchList> {
  const rows = await tx
    .select(PROJECTION)
    .from(branches)
    .where(
      scopedWhere(
        RESOURCE,
        access,
        query.status === 'all' ? undefined : eq(branches.status, query.status),
        query.cursor === undefined ? undefined : gt(branches.id, query.cursor),
      ),
    )
    .orderBy(asc(branches.id))
    .limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  return {
    items,
    nextCursor: rows.length > query.limit ? items[items.length - 1]!.id : null,
  };
}

export async function findBranch(tx: Tx, access: ScopeAccess, id: string, forUpdate = false) {
  const q = tx
    .select(PROJECTION)
    .from(branches)
    .where(scopedWhere(RESOURCE, access, eq(branches.id, id)))
    .limit(1);
  const [row] = await (forUpdate ? q.for('update') : q);
  return row;
}

/** Tenant-wide read by id (RLS only): for the response of a mutation the request itself made. */
export async function findBranchById(tx: Tx, id: string) {
  const [row] = await tx.select(PROJECTION).from(branches).where(eq(branches.id, id)).limit(1);
  return row;
}

export async function updateBranch(
  tx: Tx,
  id: string,
  set: { name?: string; address?: string | null; phoneE164?: string | null },
) {
  await tx
    .update(branches)
    .set({ ...set, updatedAt: sql`now()` })
    .where(eq(branches.id, id));
}

/** Inserts an active branch; the unique active-name index is the caller's 409. */
export async function insertBranch(
  tx: Tx,
  row: { id: string; tenantId: string; name: string; address?: string; phoneE164?: string },
) {
  await tx.insert(branches).values(row);
}

export async function archiveBranchRow(tx: Tx, id: string) {
  await tx
    .update(branches)
    .set({ status: 'archived', archivedAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(branches.id, id));
}

/** Active branches of the tenant (RLS), counted live; call after the RBAC revision lock. */
export async function countActiveBranches(tx: Tx): Promise<number> {
  const r = await tx.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM branches WHERE status = 'active'`,
  );
  return r.rows[0]!.n;
}

/**
 * Sets subscriptions.used_branches to the live active count: +1 on create, -1 on archive when the
 * counter was exact, and self-healing where provisioning left it at 0. Only that column (the grant
 * allows nothing else); the subscription row is already locked by the quota lock.
 */
export async function syncUsedBranches(tx: Tx): Promise<void> {
  await tx.execute(
    sql`UPDATE subscriptions SET used_branches = (SELECT count(*)::int FROM branches WHERE status = 'active')`,
  );
}

/** Copies the platform booking frame (B2) into a just-inserted branch and enables the tenant's
 *  active sample services (B3); never creates a service (migration 0088, S16-02). It also seeds the
 *  shift templates, weekly schedules and the default warehouse `Kho chính` (migration 0120, S27-03). */
export async function applyBookingDefaults(tx: Tx, branchId: string): Promise<void> {
  await tx.execute(sql`SELECT public.branch_booking_defaults_apply(${branchId}::uuid, false)`);
}
