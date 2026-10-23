// withPlatform / withPlatformTenant (S1-03c, CLAUDE.md invariant 1 exception 3) against the Compose
// Postgres as spa_platform, whose grants are migration 0008's: INSERT on tenants (under the ordinary
// tenant policy), SELECT/INSERT/DELETE on tenant_domains, nothing else. spa_platform cannot DELETE
// tenants, so the tenants created here stay behind: fresh UUID v7 ids that RLS hides from every
// other tenant. Reads of tenants as spa_platform are refused by the ACL (no SELECT grant), so what
// was written is checked through withTenant (spa_app).
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { tenants } from '../../src/db/schema/index.js';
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

const SECRET = 'platform-test-secret';
const ENV = {
  DB_HOST: 'postgres',
  DB_PORT: '5432',
  DB_NAME: 'spamkt',
  DB_PLATFORM_USER: 'spa_platform',
  DB_PLATFORM_PASSWORD: SECRET,
};

const insertTenant = (tx: Tx, id: string, tenantId = id) =>
  tx.insert(tenants).values({ id, tenantId, name: 'Spa platform' });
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
    const config = loadPlatformDatabaseConfig(ENV);
    expect(config).toMatchObject({ host: 'postgres', port: 5432, user: 'spa_platform' });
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
      loadPlatformDatabaseConfig({ ...ENV, ...over });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DatabaseConfigError);
    expect((error as DatabaseConfigError).variables).toEqual(variables);
    expect(String((error as Error).message)).not.toContain(SECRET);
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
    expect(row.tenant || null).toBeNull();
  });

  it('fails closed on a tenant table: no context for the policy, no ACL for reads', async () => {
    // INSERT on tenants is granted, so this failure is the policy's missing app.tenant_id (42704).
    expect(await sqlState(withPlatform((tx) => insertTenant(tx, uuidv7())))).toBe('42704');
    for (const table of ['tenants', 'branches', 'tenant_encryption_keys', 'audit_logs']) {
      const state = await sqlState(
        withPlatform((tx) => tx.execute(sql.raw(`SELECT 1 FROM ${table}`))),
      );
      expect(['42501', '42704'], table).toContain(state);
    }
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
      expect((await withPlatform(tenantSetting)) || null).toBeNull();
    }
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
    await expect(run).rejects.toBeInstanceOf(DbAccessError);
    expect(await sqlState(run)).toBe('TENANT_ID_INVALID');
  });

  it('writes tenant A only: B (or a row tagged B) fails WITH CHECK, reads are ACL-denied', async () => {
    const a = uuidv7();
    const b = uuidv7();
    expect(await sqlState(withPlatformTenant(a, (tx) => insertTenant(tx, b)))).toBe('42501');
    expect(await sqlState(withPlatformTenant(a, (tx) => insertTenant(tx, a, b)))).toBe('42501');
    // No SELECT or UPDATE grant: B cannot be read or changed (the ACL, not RLS, refuses).
    expect(
      await sqlState(withPlatformTenant(a, (tx) => tx.execute(sql`SELECT 1 FROM tenants`))),
    ).toBe('42501');
    expect(
      await sqlState(withPlatformTenant(a, (tx) => tx.execute(sql`UPDATE tenants SET name = 'x'`))),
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
      expect((await withPlatform(tenantSetting)) || null).toBeNull();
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
      it(`rejects ${i} inside ${o} (TX_NESTED)`, async () => {
        expect(await sqlState(run(call))).toBe('TX_NESTED');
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
