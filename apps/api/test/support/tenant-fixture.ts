// TEST-ONLY tenant fixture (S1-03d, CLAUDE.md invariant 1 exception 3): a fresh tenant row created
// the way the platform creates one, as spa_platform through withPlatformTenant(id), with the INSERT
// grant of migration 0008 and nothing else: no RETURNING, no SELECT, no upsert. Everything the
// tenant owns (branches, keys, audit, outbox) is still set up as spa_app inside withTenant.
//
// Tenants are never deleted: neither runtime role may DELETE tenants (spa_platform never could,
// spa_app loses it in S1-03g). Each test takes fresh UUID v7 tenants instead, which RLS hides from
// every other tenant, so no assertion may assume an empty table.
import { v7 as uuidv7 } from 'uuid';
import { tenants } from '../../src/db/schema/index.js';
import { withPlatformTenant } from '../../src/platform/db/index.js';

/** Inserts tenant `id` (a fresh UUID v7 unless given) as spa_platform and returns its id. */
export async function createTestTenant(name = 'Spa test', id: string = uuidv7()): Promise<string> {
  await withPlatformTenant(id, (tx) => tx.insert(tenants).values({ id, tenantId: id, name }));
  return id;
}
