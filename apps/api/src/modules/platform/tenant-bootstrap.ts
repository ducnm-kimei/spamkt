// Tenant bootstrap through platform access (S1-03f; CLAUDE.md invariant 1 exception 3): the one
// step of creating a tenant that spa_app will no longer be allowed to do (S1-03g), as spa_platform
// in withPlatformTenant(tenantId), with only the INSERT grant of migration 0008.
//
// Creates the tenant row only when it is absent and never reads, renames or deletes one:
// `INSERT ... ON CONFLICT DO NOTHING` without a conflict target needs INSERT alone (no SELECT, no
// RETURNING, no UPDATE). A target (`ON CONFLICT (id)`) would need SELECT on its columns, which
// spa_platform does not have under the current grants of 0008 (42501, test/tenant/seed.test.ts).
// Without a target every unique violation is skipped. tenants' unique keys are (id), (tenant_id, id)
// and (slug) (S1-04b), and id = tenant_id, so a skipped insert is either a row with this id or
// another tenant holding this slug. Both look alike here; the caller's read-back, under RLS (its
// own tenant only), tells them apart: no row means the insert was skipped for another tenant's
// row (SEED_TENANT_MISSING in dev-seed.ts), a row whose name or slug differs is a conflict. The set
// of unique keys is pinned by test/tenant/seed.test.ts: a new one fails it, so this helper is
// revisited then.
// The unique key serializes concurrent callers: a second insert of the same id waits for the first
// transaction, then does nothing.
//
// Everything the tenant owns (branches, keys, and checking that an existing row carries the
// expected values) is the caller's next withTenant transaction.
// The two stages are separate transactions on separate pools, so a crash in between leaves a bare
// tenant row that a rerun completes; atomic provisioning (provision_tenant) is S1-16.
import { tenants } from '../../db/schema/index.js';
import { withPlatformTenant } from '../../platform/db/index.js';

/**
 * Inserts tenant `tenantId` named `name` with slug `slug` unless a row with that id or that slug
 * exists (left unchanged). The caller must read the row back and compare both values.
 */
export async function insertTenantIfAbsent(
  tenantId: string,
  name: string,
  slug: string,
): Promise<void> {
  await withPlatformTenant(tenantId, (tx) =>
    tx.insert(tenants).values({ id: tenantId, tenantId, name, slug }).onConflictDoNothing(),
  );
}
