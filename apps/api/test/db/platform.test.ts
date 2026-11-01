// withPlatform / withPlatformTenant (S1-03c, CLAUDE.md invariant 1 exception 3) against the Compose
// Postgres as spa_platform, whose grants are migration 0008's: SELECT/INSERT/DELETE on tenant_domains (its INSERT on
// tenants was revoked in 0027, S1-16i: tenants here are created by the owner-written fixture); plus UPDATE (name, status, updated_at) on
// tenants since 0011 (S1-04b), under its own tenant-predicate policies since 0019; and SELECT of
// the directory columns of every tenant (S1-06c, 0019 id; S1-16b, 0023 slug, name, status,
// created_at, updated_at) and of every subscription (platform_directory). Nothing else. spa_platform cannot DELETE tenants, so the tenants created here stay behind: fresh UUID v7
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
import { createTestTenant, freshSlug } from '../support/tenant-fixture.js';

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

const planCount = (code: string) =>
  withPlatform(
    async (tx) =>
      (
        await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM plans WHERE code = ${code}`,
        )
      ).rows[0]!.n,
  );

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
    // INSERT on tenants is revoked (0027): the ACL refuses it before any policy is evaluated.
    expect(await sqlState(withPlatform((tx) => insertTenant(tx, uuidv7())))).toBe('42501');
    // tenants: only the directory columns are readable (the directory below), so read another one.
    for (const statement of [
      'SELECT settings FROM tenants',
      'SELECT 1 FROM branches',
      'SELECT 1 FROM tenant_encryption_keys',
      'SELECT 1 FROM audit_logs',
    ]) {
      const state = await sqlState(withPlatform((tx) => tx.execute(sql.raw(statement))));
      expect(['42501', '42704'], statement).toContain(state);
    }
  });

  // The tenant directory (S1-06c, migration 0019; CLAUDE.md invariant 1 exception 3, Q-14 (a)):
  // the directory columns of every tenant, without a tenant context, under platform_directory
  // (USING true) and the column grant; no other column (ACL, 42501, not the policy).
  it('reads the directory columns of every tenant, and no other tenants column', async () => {
    const [a, b] = [uuidv7(), uuidv7()];
    await createTestTenant('Spa platform', a);
    await createTestTenant('Spa platform', b);
    const ids = await withPlatform(
      async (tx) =>
        (await tx.execute(sql`SELECT id FROM tenants WHERE id IN (${a}, ${b}) ORDER BY id`)).rows,
    );
    expect(ids).toEqual([a, b].sort().map((id) => ({ id })));
    const listed = await withPlatform(
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT id, name, slug, status, created_at, updated_at FROM tenants
                 WHERE id IN (${a}, ${b}) ORDER BY id`,
          )
        ).rows,
    );
    expect(listed.map((r) => r.id)).toEqual([a, b].sort());
    expect(listed.every((r) => r.status === 'active' && typeof r.slug === 'string')).toBe(true);
    for (const column of ['tenant_id', 'settings']) {
      const read = withPlatform((tx) => tx.execute(sql.raw(`SELECT ${column} FROM tenants`)));
      expect(await sqlState(read), column).toBe('42501');
    }
    expect(await sqlState(withPlatform((tx) => tx.execute(sql`SELECT * FROM tenants`)))).toBe(
      '42501',
    );
  });

  // S1-16b (migration 0023): the cross-tenant read reaches tenants and subscriptions only. Every
  // other table with a tenant_id (tenant_domains, the routing directory, is the separate exception 2 and
  // asserted below) is refused by the ACL (42501), with and without a tenant context;
  // none of the new policies lets spa_platform write other than under its tenant predicate.
  it('cannot SELECT any other tenant-scoped table, with or without a tenant', async () => {
    const names = await withPlatform(async (tx) =>
      (
        await tx.execute(sql`
            SELECT c.relname FROM pg_class c
              JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
             WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
               AND NOT c.relispartition AND c.relname NOT IN ('tenants', 'subscriptions', 'tenant_domains')
             ORDER BY 1`)
      ).rows.map((r) => String(r.relname)),
    );
    expect(names).toEqual(
      expect.arrayContaining([
        'users',
        'user_credentials',
        'roles',
        'branches',
        'audit_logs',
        'outbox_events',
        'user_sessions',
        'refresh_tokens',
      ]),
    );
    const tenant = uuidv7();
    for (const table of names) {
      const statement = `SELECT * FROM "${table}" LIMIT 1`;
      const bare = withPlatform((tx) => tx.execute(sql.raw(statement)));
      // A PUBLIC tenant policy may evaluate current_setting before the ACL check (42704, see 0006).
      expect(['42501', '42704'], `${table} (no tenant)`).toContain(await sqlState(bare));
      const scoped = withPlatformTenant(tenant, (tx) => tx.execute(sql.raw(statement)));
      expect(await sqlState(scoped), `${table} (tenant)`).toBe('42501');
    }
  });

  it('cannot write tenants or subscriptions through the read policy (no DELETE; B untouched)', async () => {
    const [a, b] = [uuidv7(), uuidv7()];
    await createTestTenant('Spa platform', a);
    await createTestTenant('Spa platform', b);
    for (const statement of [
      sql`DELETE FROM tenants WHERE id = ${b}`,
      sql`DELETE FROM subscriptions WHERE tenant_id = ${b}`,
      sql`TRUNCATE subscriptions`,
    ]) {
      expect(await sqlState(withPlatformTenant(a, (tx) => tx.execute(statement)))).toBe('42501');
    }
    // spa_platform holds no INSERT or UPDATE on these tables since 0029 (S1-16n2): the privilege
    // check answers before any policy, with or without a tenant context.
    const insert = withPlatform((tx) =>
      tx.execute(sql`INSERT INTO subscriptions (id, tenant_id, plan_id, branch_quota, user_quota)
                     VALUES (${uuidv7()}, ${b}, ${uuidv7()}, 1, 1)`),
    );
    expect(await sqlState(insert)).toBe('42501');
    const update = withPlatform((tx) =>
      tx.execute(sql`UPDATE tenants SET status = 'suspended' WHERE id = ${b}`),
    );
    expect(await sqlState(update)).toBe('42501');
    const crossed = withPlatformTenant(a, (tx) =>
      tx.execute(sql`UPDATE tenants SET name = 'X' WHERE id = ${b} RETURNING id`),
    );
    expect(await sqlState(crossed)).toBe('42501');
    expect(await seenBy(b)).toEqual([{ id: b }]);
  });

  it('leaves spa_app on its own tenant: no other tenant or subscription is visible', async () => {
    const [a, b] = [uuidv7(), uuidv7()];
    await createTestTenant('Spa platform', a);
    await createTestTenant('Spa platform', b);
    expect(await seenBy(a)).toEqual([{ id: a }]);
    const subs = await withTenant(
      a,
      async (tx) => (await tx.execute(sql`SELECT tenant_id FROM subscriptions`)).rows,
    );
    expect(subs.every((r) => r.tenant_id === a)).toBe(true);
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
    const x = await createTestTenant('Spa before');
    const code = `tamper_${uuidv7().slice(-12)}`;
    const run = withPlatform(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${x}, true)`);
      await tx.execute(
        sql`INSERT INTO plans (id, code, name, max_branches, max_users) VALUES (${uuidv7()}, ${code}, 'T', 1, 1)`,
      );
      await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
    });
    expect(await sqlState(run)).toBe('TX_TAMPERED');
    expect(await planCount(code)).toBe(0);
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
    // No SELECT beyond the directory columns (S1-06c, S1-16b): settings cannot be read (the ACL,
    // not RLS, refuses). UPDATE (name, status, updated_at, S1-04b) reaches tenant A's rows only:
    // test/isolation/tenant-metadata.test.ts.
    expect(
      await sqlState(withPlatformTenant(a, (tx) => tx.execute(sql`SELECT settings FROM tenants`))),
    ).toBe('42501');
    expect(
      await sqlState(withPlatformTenant(a, (tx) => tx.execute(sql`UPDATE tenants SET slug = 'x'`))),
    ).toBe('42501');
    await createTestTenant('Spa platform', a);
    expect(await seenBy(a)).toEqual([{ id: a }]);
    expect(await seenBy(b)).toEqual([]);
  });

  it('rolls back when the callback throws', async () => {
    const a = await createTestTenant('Spa before');
    const code = `boom_${uuidv7().slice(-12)}`;
    const boom = new Error('boom');
    const run = withPlatformTenant(a, async (tx) => {
      await tx.execute(
        sql`INSERT INTO plans (id, code, name, max_branches, max_users) VALUES (${uuidv7()}, ${code}, 'B', 1, 1)`,
      );
      throw boom;
    });
    await expect(run).rejects.toBe(boom);
    expect(await planCount(code)).toBe(0);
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
