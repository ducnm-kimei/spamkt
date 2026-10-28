// withPlatform / withPlatformTenant (S1-03c, CLAUDE.md invariant 1 exception 3) against the Compose
// Postgres as spa_platform, whose grants are migration 0008's: INSERT on tenants (under the ordinary
// tenant policy), SELECT/INSERT/DELETE on tenant_domains; plus UPDATE (name, status, updated_at) on
// tenants since 0011 (S1-04b), under its own tenant-predicate policies since 0019; and SELECT of
// tenants.id for every tenant, the tenant directory (S1-06c, 0019, platform_directory). Nothing
// else. spa_platform cannot DELETE tenants, so the tenants created here stay behind: fresh UUID v7
// ids that RLS hides from every other tenant. Every other tenants column is refused to spa_platform
// by the ACL, so what was written is checked through withTenant (spa_app).
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { tenants } from '../../src/db/schema/index.js';
import { main } from '../../src/app.module.js';
import {
  ConfigError,
  loadApiConfig,
  withPlatformDatabase,
} from '../../src/platform/config/config.module.js';
import {
  DatabaseConfigError,
  loadPlatformDatabaseConfig,
} from '../../src/platform/config/database.js';
import {
  closeDatabase,
  DbAccessError,
  openDatabase,
  PLATFORM_POOL_SETTINGS,
  withPlatform,
  withPlatformTenant,
  withTenant,
  type Tx,
} from '../../src/platform/db/index.js';
import { sqlState } from '../support/db.js';
import { freshSlug } from '../support/tenant-fixture.js';

const SECRET = 'platform-test-secret';
const ENV = { DB_PLATFORM_USER: 'spa_platform', DB_PLATFORM_PASSWORD: SECRET };
const AT = { host: 'postgres', port: 5432, database: 'spamkt' };

const insertTenant = (tx: Tx, id: string, tenantId = id) =>
  tx.insert(tenants).values({ id, tenantId, name: 'Spa platform', slug: freshSlug() });
const tenantSetting = async (tx: Tx) =>
  ((await tx.execute(sql`SELECT current_setting('app.tenant_id', true) AS t`)).rows[0]?.t ??
    null) as string | null;
/** The tenant rows tenant `id` itself sees (spa_app, withTenant). */
const seenBy = (id: string) => withTenant(id, (tx) => tx.select({ id: tenants.id }).from(tenants));

afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await closeDatabase();
});

describe('loadPlatformDatabaseConfig', () => {
  it('parses spa_platform and keeps the password out of serialization', () => {
    // DB_HOST / DB_PORT / DB_NAME are never read: the location is spa_app's validated one.
    const config = loadPlatformDatabaseConfig(AT, { ...ENV, DB_HOST: 'evil', DB_PORT: '1' });
    expect(config).toMatchObject({ ...AT, user: 'spa_platform' });
    expect(config.password()).toBe(SECRET);
    expect(JSON.stringify(config)).not.toContain(SECRET);
    expect(Object.isFrozen(config)).toBe(true);
  });

  it.each([
    [{ DB_PLATFORM_USER: 'spa_app' }, ['DB_PLATFORM_USER']],
    [{ DB_PLATFORM_USER: undefined }, ['DB_PLATFORM_USER']],
    [{ DB_PLATFORM_PASSWORD: '' }, ['DB_PLATFORM_PASSWORD']],
  ])('refuses %o, naming the variables only', (over, variables) => {
    let error: unknown;
    try {
      loadPlatformDatabaseConfig(AT, { ...ENV, ...over });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DatabaseConfigError);
    expect((error as DatabaseConfigError).variables).toEqual(variables);
    expect(String((error as Error).message)).not.toContain(SECRET);
  });
});

describe('withPlatformDatabase (api startup)', () => {
  const api = () => loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: 'x' }, { scrubSecrets: false });

  it("takes spa_app's validated location, never DB_HOST/DB_PORT/DB_NAME again", () => {
    const config = api();
    const { platformDatabase } = withPlatformDatabase(config, { ...ENV, DB_HOST: 'evil' });
    expect(platformDatabase).toMatchObject({
      host: config.database.host,
      port: config.database.port,
      database: config.database.database,
      user: 'spa_platform',
    });
  });

  it.each([
    [{}, ['DB_PLATFORM_PASSWORD', 'DB_PLATFORM_USER'], []],
    [{ DB_PLATFORM_USER: 'spa_app', DB_PLATFORM_PASSWORD: SECRET }, [], ['DB_PLATFORM_USER']],
  ])('refuses %o with a ConfigError naming the variables only', (env, missing, invalid) => {
    let error: unknown;
    try {
      withPlatformDatabase(api(), env);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect([...(error as ConfigError).missing].sort()).toEqual(missing);
    expect((error as ConfigError).invalid).toEqual(invalid);
    expect((error as Error).message).not.toContain(SECRET);
  });

  it('main() refuses to start the api without DB_PLATFORM_* (exit 1, names logged)', async () => {
    const out: string[] = [];
    const exit = vi.fn();
    await main({
      env: { NODE_ENV: 'test', DB_PASSWORD: 'x' },
      port: 0,
      destination: { write: (l: string) => void out.push(l) },
      exit,
    });
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(out.map((l) => JSON.parse(l) as object)).toContainEqual(
      expect.objectContaining({
        variables: expect.arrayContaining(['DB_PLATFORM_USER', 'DB_PLATFORM_PASSWORD']),
      }),
    );
  });
});

describe('withPlatform', () => {
  it('runs as spa_platform in a transaction without any tenant context', async () => {
    const row = await withPlatform(async (tx) => {
      const [r] = (
        await tx.execute(
          sql`SELECT current_user AS who, current_setting('application_name') AS app`,
        )
      ).rows;
      return { ...r, tenant: await tenantSetting(tx) };
    });
    expect(row).toMatchObject({
      who: 'spa_platform',
      app: PLATFORM_POOL_SETTINGS.application_name,
    });
    expect(row.tenant).toBeNull();
  });

  it('fails closed on a tenant table: no context for the policy, no ACL for reads', async () => {
    // INSERT on tenants is granted, so this failure is the policy's missing app.tenant_id: 42704,
    // or 22P02 ('' is no uuid) on a session where the setting exists.
    expect(['42704', '22P02']).toContain(
      await sqlState(withPlatform((tx) => insertTenant(tx, uuidv7()))),
    );
    // tenants: only the id column is readable (the directory below), so read another column.
    for (const statement of [
      'SELECT name FROM tenants',
      'SELECT 1 FROM branches',
      'SELECT 1 FROM tenant_encryption_keys',
      'SELECT 1 FROM audit_logs',
    ]) {
      const state = await sqlState(withPlatform((tx) => tx.execute(sql.raw(statement))));
      expect(['42501', '42704'], statement).toContain(state);
    }
  });

  // The tenant directory (S1-06c, migration 0019; CLAUDE.md invariant 1 exception 3, Q-14 (a)):
  // the id of every tenant, without a tenant context, under platform_directory (USING true) and
  // the column grant SELECT (id); no other column (ACL, 42501, not the policy).
  it('reads the id of every tenant, and no other tenants column', async () => {
    const [a, b] = [uuidv7(), uuidv7()];
    await withPlatformTenant(a, (tx) => insertTenant(tx, a));
    await withPlatformTenant(b, (tx) => insertTenant(tx, b));
    const ids = await withPlatform(
      async (tx) =>
        (await tx.execute(sql`SELECT id FROM tenants WHERE id IN (${a}, ${b}) ORDER BY id`)).rows,
    );
    expect(ids).toEqual([a, b].sort().map((id) => ({ id })));
    for (const column of ['tenant_id', 'name', 'slug', 'status', 'settings', 'created_at']) {
      const read = withPlatform((tx) => tx.execute(sql.raw(`SELECT ${column} FROM tenants`)));
      expect(await sqlState(read), column).toBe('42501');
    }
    expect(await sqlState(withPlatform((tx) => tx.execute(sql`SELECT * FROM tenants`)))).toBe(
      '42501',
    );
  });

  it('reads tenant_domains (RLS-exempt, granted) without a tenant', async () => {
    const rows = await withPlatform(
      async (tx) => (await tx.execute(sql`SELECT count(*)::int AS n FROM tenant_domains`)).rows,
    );
    expect(rows).toEqual([{ n: expect.any(Number) }]);
  });

  it('rejects a callback that sets a tenant (TX_TAMPERED) or leaks one (TENANT_CONTEXT_LEAKED)', async () => {
    const a = uuidv7();
    const local = withPlatform((tx) =>
      tx.execute(sql`SELECT set_config('app.tenant_id', ${a}, true)`),
    );
    expect(await sqlState(local)).toBe('TX_TAMPERED');
    const session = withPlatform(async (tx) => {
      await tx.execute(sql`COMMIT`);
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${a}, false)`);
    });
    expect(['TX_TAMPERED', 'TENANT_CONTEXT_LEAKED']).toContain(await sqlState(session));
    // The connection was destroyed: the next calls start clean.
    for (let i = 0; i < PLATFORM_POOL_SETTINGS.max + 1; i++) {
      expect(await withPlatform(tenantSetting)).toBeNull();
    }
  });

  it('rejects a set-then-reset tenant (TX_TAMPERED) and rolls its writes back', async () => {
    const x = uuidv7();
    const run = withPlatform(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${x}, true)`);
      await insertTenant(tx, x);
      await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
    });
    expect(await sqlState(run)).toBe('TX_TAMPERED');
    expect(await seenBy(x)).toEqual([]);
    expect(await withPlatform(tenantSetting)).toBeNull();
  });

  // Migration 0021: a definer changing RBAC rows from withPlatform (provision_tenant, S1-16) fires
  // the revision bump, which restores a never-set app.tenant_id as '' (PostgreSQL cannot undefine
  // a placeholder) and marks it with app.rbac_bump_restored; the bump's own footprint is asserted
  // in test/db/rbac-revision.test.sql. That footprint commits; the connection is not reused.
  it("commits the RBAC revision bump's '' placeholder, then never reuses that connection", async () => {
    const x = uuidv7();
    const result = await withPlatform(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.tenant_id', '', true), set_config('app.rbac_bump_restored', 'true', true)`,
      );
      return 'committed';
    });
    expect(result).toBe('committed');
    for (let i = 0; i < PLATFORM_POOL_SETTINGS.max + 1; i++) {
      expect(await withPlatform(tenantSetting)).toBeNull();
    }
    // The marker excuses only '': a tenant left set is still TX_TAMPERED (a set-then-reset without
    // the marker: the test above).
    const leftSet = withPlatform((tx) =>
      tx.execute(
        sql`SELECT set_config('app.rbac_bump_restored', 'true', true), set_config('app.tenant_id', ${x}, true)`,
      ),
    );
    expect(await sqlState(leftSet)).toBe('TX_TAMPERED');
    expect(await withPlatform(tenantSetting)).toBeNull();
  });

  it('rejects with TX_ABORTED when the callback swallows a SQL error', async () => {
    const run = withPlatform(async (tx) => {
      await tx.execute(sql`SELECT 1/0`).catch(() => undefined);
    });
    expect(await sqlState(run)).toBe('TX_ABORTED');
  });
});

describe('withPlatformTenant', () => {
  it('rejects a malformed tenant id before any database access', async () => {
    const run = withPlatformTenant('not-a-uuid', async () => 1);
    await expect(run).rejects.toThrow(/^withPlatformTenant requires/);
    expect(await sqlState(run)).toBe('TENANT_ID_INVALID');
  });

  it('writes tenant A only: B (or a row tagged B) fails WITH CHECK, reads are ACL-denied', async () => {
    const a = uuidv7();
    const b = uuidv7();
    expect(await sqlState(withPlatformTenant(a, (tx) => insertTenant(tx, b)))).toBe('42501');
    expect(await sqlState(withPlatformTenant(a, (tx) => insertTenant(tx, a, b)))).toBe('42501');
    // No SELECT beyond id (the directory, S1-06c): no other column can be read (the ACL, not RLS,
    // refuses). UPDATE (name, status, updated_at, S1-04b) reaches tenant A's rows only:
    // test/isolation/tenant-metadata.test.ts.
    expect(
      await sqlState(withPlatformTenant(a, (tx) => tx.execute(sql`SELECT name FROM tenants`))),
    ).toBe('42501');
    expect(
      await sqlState(withPlatformTenant(a, (tx) => tx.execute(sql`UPDATE tenants SET slug = 'x'`))),
    ).toBe('42501');
    await withPlatformTenant(a, (tx) => insertTenant(tx, a));
    expect(await seenBy(a)).toEqual([{ id: a }]);
    expect(await seenBy(b)).toEqual([]);
  });

  it('rolls back when the callback throws', async () => {
    const a = uuidv7();
    const boom = new Error('boom');
    const run = withPlatformTenant(a, async (tx) => {
      await insertTenant(tx, a);
      throw boom;
    });
    await expect(run).rejects.toBe(boom);
    expect(await seenBy(a)).toEqual([]);
  });

  it('never carries a tenant into a later withPlatform on the same connections', async () => {
    for (let i = 0; i < 3 * PLATFORM_POOL_SETTINGS.max; i++) {
      const a = uuidv7();
      expect(await withPlatformTenant(a, tenantSetting)).toBe(a);
      // NULL, not even '': withPlatform's pool never held a tenant.
      expect(await withPlatform(tenantSetting)).toBeNull();
    }
  });

  it('settles its tx: using it after the call throws TX_SETTLED', async () => {
    const { tx } = await withPlatformTenant(uuidv7(), async (t) => ({ tx: t }));
    expect(() => tx.select()).toThrow(DbAccessError);
  });
});

describe('nesting and lifecycle', () => {
  const inner = {
    withTenant: () => withTenant(uuidv7(), async () => 1),
    withPlatform: () => withPlatform(async () => 1),
    withPlatformTenant: () => withPlatformTenant(uuidv7(), async () => 1),
  };
  const outer = {
    withTenant: (fn: () => Promise<unknown>) => withTenant(uuidv7(), fn),
    withPlatform: (fn: () => Promise<unknown>) => withPlatform(fn),
    withPlatformTenant: (fn: () => Promise<unknown>) => withPlatformTenant(uuidv7(), fn),
  };
  for (const [o, run] of Object.entries(outer)) {
    for (const [i, call] of Object.entries(inner)) {
      it(`rejects ${i} inside ${o} (TX_NESTED, named in the message)`, async () => {
        const error = await run(call).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(DbAccessError);
        expect(error).toMatchObject({ code: 'TX_NESTED' });
        expect((error as Error).message).toMatch(new RegExp(`^${i} cannot be nested`));
      });
    }
  }

  it('rejects with DB_CLOSED after closeDatabase, works again after openDatabase', async () => {
    await closeDatabase();
    expect(await sqlState(withPlatform(async () => 1))).toBe('DB_CLOSED');
    expect(await sqlState(withPlatformTenant(uuidv7(), async () => 1))).toBe('DB_CLOSED');
    openDatabase();
    expect(await withPlatform(async () => 1)).toBe(1);
  });

  it('refuses other platform settings while its pools are open (DB_CONFIG_CONFLICT)', async () => {
    await withPlatform(async () => 1);
    const other = loadPlatformDatabaseConfig(AT, ENV);
    let error: unknown;
    try {
      openDatabase(undefined, undefined, other);
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ code: 'DB_CONFIG_CONFLICT' });
  });

  it('reads DB_PLATFORM_* lazily: a missing password fails the call, not withTenant', async () => {
    await closeDatabase();
    vi.stubEnv('DB_PLATFORM_PASSWORD', '');
    openDatabase();
    await expect(withPlatform(async () => 1)).rejects.toBeInstanceOf(DatabaseConfigError);
    expect(await withTenant(uuidv7(), async () => 1)).toBe(1);
    await closeDatabase();
    vi.unstubAllEnvs();
    openDatabase();
    expect(await withPlatform(async () => 1)).toBe(1);
  });
});
