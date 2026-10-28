// The tenant's RBAC mutex (S1-08c; migrations 0021 "LOCK ORDER" and 0022, owner decision 2a on
// #236, #244; erd.md §4; CLAUDE.md invariants 1-3). The tenant's rbac_revisions row, held FOR
// UPDATE until COMMIT, serializes the tenant's RBAC transactions.
//
// Since 0022 the database enforces the order itself: a BEFORE ... FOR EACH STATEMENT trigger on
// role_permissions, user_branch_roles, roles (INSERT/UPDATE/DELETE), branches (INSERT/DELETE,
// UPDATE OF tenant_id, id, status, name) and users (INSERT, UPDATE of any column but last_login_at and
// updated_at) takes this row before the statement locks any row of its own, so two RBAC
// transactions can no longer deadlock (40P01) on it even when this helper is forgotten. The
// trigger, this helper and provision_tenant share one function, rbac_revision_lock_current().
//
// lockRbacRevision(tx) is still REQUIRED, right after any subscriptions quota lock and before the
// first read or write that the transaction's logic depends on, wherever a transaction reads RBAC
// rows and then writes based on them: LAST_OWNER / "an active owner remains" checks (S1-09 user
// disable, S1-13 branch-roles), replacing an assignment set (S1-13), role edits with the
// escalation check (S1-14), branch create/archive with its quota (S1-12), provision_tenant (S1-16),
// seedSystemRoles. The statement trigger runs after its statement took its snapshot (it waits but
// does not see what it waited for); this helper is its own statement, so everything after it sees
// a fresh snapshot, and SELECT ... FOR UPDATE on RBAC rows happen after the tenant lock.
// It only locks (creating the row if the tenant has none; an existing revision is left as is).
// Never tag a cached permission entry with its return value: the cache is filled only by
// PermissionsService (S1-08f), from committed state read in a transaction of its own.
//
// Runs INSIDE the caller's withTenant transaction (spa_app, RLS on): the row is the transaction's
// app.tenant_id tenant's. Fails closed, never another tenant: app.tenant_id never defined 42704,
// empty 42501, the tenant row not visible 42501.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

/** The transaction's tenant, strictly: no missing_ok, so without a tenant context it fails. */
export const CURRENT_TENANT = sql`current_setting('app.tenant_id')::uuid`;

/**
 * Locks the tenant's RBAC revision row until COMMIT and returns its revision as of the lock: called
 * first, the value BEFORE this transaction's own RBAC changes (each changing statement draws anew).
 * Never use it as a cache tag for permissions computed in this transaction; tag only with a
 * revision read in a transaction that changes nothing (S1-08f).
 */
export async function lockRbacRevision(tx: Tx): Promise<number> {
  const { rows } = await tx.execute<{ revision: string }>(
    sql`SELECT public.rbac_revision_lock_current()::text AS revision`,
  );
  return Number(rows[0]!.revision);
}
