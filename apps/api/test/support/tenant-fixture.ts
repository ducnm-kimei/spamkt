// TEST-ONLY tenant fixture (S1-03d, rewritten in S1-16i): createTestTenant keeps its signature and
// return value, but writes the bare tenants row as spa_migrator (createBareTenant), no longer as
// spa_platform: spa_platform's INSERT on tenants is revoked (migration 0027), and tenants are created
// in production only by provision_tenant. Suites that need a fully provisioned tenant (domain,
// subscription, keys, roles, first branch, owner) use createProvisionedTenant instead.
//
// Tenants are never deleted: no runtime role may DELETE tenants. Each test takes fresh UUID v7
// tenants, which RLS hides from every other tenant, so no assertion may assume an empty table.
import { createBareTenant, freshSlug } from './bare-tenant-fixture.js';

export { freshSlug };

/** Inserts the bare tenant `id` (a fresh UUID v7 unless given) and returns its id. */
export const createTestTenant = createBareTenant;
