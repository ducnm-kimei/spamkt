// The tenant's RBAC mutex (S1-08c; migration 0021 "LOCK ORDER", owner decision 2a on #236;
// erd.md §4; CLAUDE.md invariants 1-3). Every transaction that changes roles, grants, assignments,
// a user's status or a branch's status (S1-09, S1-12, S1-13, S1-16 and later) calls
// lockRbacRevision(tx) FIRST, right after any subscriptions quota lock and before its first RBAC
// statement. It takes the tenant's rbac_revisions row FOR UPDATE (creating the row if the tenant
// has none yet), held until COMMIT, so concurrent RBAC transactions of one tenant queue there
// before either has locked a grant, assignment, user or branch row: no lock-order cycle (40P01).
// The statement triggers of 0021 still advance the revision when rows change; this helper only
// locks (an existing revision is left as is) and returns the revision it holds: the value BEFORE
// this transaction's own RBAC statements (each of them draws a new one). Never tag a cached
// permission entry with it (#244): the cache is filled only by PermissionsService (S1-08f), from
// committed state read in a transaction of its own.
//
// Runs INSIDE the caller's withTenant transaction (spa_app, RLS on): the row is the transaction's
// app.tenant_id tenant's; without a tenant context the statement fails (never another tenant).
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

/** The transaction's tenant, strictly: no missing_ok, so without a tenant context it fails. */
export const CURRENT_TENANT = sql`current_setting('app.tenant_id')::uuid`;

/** Locks the tenant's RBAC revision row until COMMIT and returns its revision as it was before
 * this transaction's changes: not a cache tag (see the header). */
export async function lockRbacRevision(tx: Tx): Promise<number> {
  const lock = () =>
    tx.execute<{ revision: string }>(
      sql`SELECT revision FROM rbac_revisions WHERE tenant_id = ${CURRENT_TENANT} FOR UPDATE`,
    );
  let { rows } = await lock();
  if (rows.length === 0) {
    // First RBAC write of this tenant: create the row (its trigger draws the value). A concurrent
    // creator makes this wait for it, then do nothing; the second lock then waits on its row.
    await tx.execute(
      sql`INSERT INTO rbac_revisions (tenant_id) VALUES (${CURRENT_TENANT}) ON CONFLICT (tenant_id) DO NOTHING`,
    );
    ({ rows } = await lock());
  }
  return Number(rows[0]!.revision);
}
