// TEST-ONLY bare tenant fixture (S1-16h1): a tenant ROW and nothing else (no domain, subscription,
// keys, roles, branch or owner), for suites whose subject is an empty or custom-seeded tenant (own
// subscription row, own roles, own tenant keys, seed-system-roles, own branch quota).
//
// It writes as spa_migrator, the schema owner, over its own short-lived connection with
// app.tenant_id set (policy tenant_isolation applies to it), NOT as spa_platform: spa_platform's
// temporary INSERT grant on tenants is revoked in S1-16i. The tools container receives the
// migrator credentials for this alone (compose.yaml); nothing in src/ uses them.
//
// Same signature and return value as createTestTenant. Tenants are never deleted; each test takes
// fresh UUID v7 tenants, which RLS hides from every other tenant.
import pg from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { loadMigratorDatabaseConfig } from '../../src/platform/config/database.js';
import { freshSlug } from './tenant-fixture.js';

/** Inserts tenant `id` (a fresh UUID v7 unless given) as spa_migrator and returns its id. */
export async function createBareTenant(
  name = 'Spa test',
  id: string = uuidv7(),
  slug: string = freshSlug(),
): Promise<string> {
  const client = new pg.Client(loadMigratorDatabaseConfig());
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [id]);
    await client.query('INSERT INTO tenants (id, tenant_id, name, slug) VALUES ($1, $1, $2, $3)', [
      id,
      name,
      slug,
    ]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
  return id;
}
