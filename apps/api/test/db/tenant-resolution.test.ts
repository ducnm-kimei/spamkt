// S0-09a: the global routing directory tenant_domains as spa_app sees it (CLAUDE.md invariant 1;
// owner decision 22/10, option a). spa_app has no privilege on the table; its only access is
// public.lookup_tenant(text), through lookupTenantByHost of platform/db. The owner-side half
// (catalog hardening, exact match → tenant UUID, variants → NULL, caller search_path abuse,
// hostname CHECK) is test/db/tenant-domains.test.sql: spa_app cannot write the fixture it needs.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  closeDatabase,
  DbAccessError,
  LOOKUP_POOL_SETTINGS,
  LOOKUP_TENANT_SQL,
  LOOKUP_TENANT_TIMEOUT_MS,
  lookupTenantByHost,
  openDatabase,
  POOL_SETTINGS,
  PRIORITY_LOOKUP_POOL_SETTINGS,
  withTenant,
} from '../../src/platform/db/index.js';
import { TenantDirectory } from '../../src/platform/tenant/host.js';
import * as schema from '../../src/db/schema/index.js';
import {
  answerClientQuery,
  errorSqlState,
  failureOf,
  gateClientQuery,
  onFreshConnection,
  onRelayConnection,
  spyClientQueries,
  sqlState,
} from '../support/db.js';

const query = (text: string, params?: unknown[]) => onFreshConnection((q) => q(text, params));
const UNKNOWN = 's009a-unknown.spa.localhost';

afterAll(async () => {
  await closeDatabase();
});

describe('tenant_domains as spa_app', () => {
  it.each([
    ['SELECT', 'SELECT hostname FROM public.tenant_domains'],
    ['SELECT count', 'SELECT count(*) FROM public.tenant_domains'],
    [
      'INSERT',
      `INSERT INTO public.tenant_domains (id, tenant_id, hostname)
         VALUES ('${uuidv7()}', '${uuidv7()}', 'x.spa.localhost')`,
    ],
    ['UPDATE', "UPDATE public.tenant_domains SET hostname = 'x.spa.localhost'"],
    ['DELETE', 'DELETE FROM public.tenant_domains'],
    ['TRUNCATE', 'TRUNCATE public.tenant_domains'],
  ])('%s is denied (42501)', async (_name, text) => {
    expect(await sqlState(query(text))).toBe('42501');
  });

  it('is denied inside a tenant transaction too (no grant, not just no policy)', async () => {
    const tenantId = uuidv7();
    const error = await failureOf(() =>
      withTenant(tenantId, (tx) => tx.select().from(schema.tenantDomains)),
    );
    expect(errorSqlState(error)).toBe('42501');
  });

  it('lookup_tenant: NULL for an unknown host, NULL for NULL, without any tenant context', async () => {
    const [row] = await query(
      `SELECT public.lookup_tenant($1) AS unknown, public.lookup_tenant(NULL) AS "null",
              current_setting('app.tenant_id', true) AS context`,
      [UNKNOWN],
    );
    expect(row).toEqual({ unknown: null, null: null, context: null });
  });

  it('lookup_tenant leaves no tenant context behind on the connection', async () => {
    await onFreshConnection(async (q) => {
      await q('SELECT public.lookup_tenant($1)', [UNKNOWN]);
      const [row] = await q("SELECT current_setting('app.tenant_id', true) AS context");
      expect(row?.context).toBeNull();
      // A tenant table still fails without context: the lookup granted nothing.
      expect(await sqlState(q('SELECT count(*) FROM tenants'))).toBe('42704');
    });
  });

  it('PUBLIC and spa_relay cannot execute lookup_tenant', async () => {
    expect(
      await sqlState(onRelayConnection((q) => q('SELECT public.lookup_tenant($1)', [UNKNOWN]))),
    ).toBe('42501');
    const [row] = await query(
      `SELECT has_function_privilege('spa_relay', 'public.lookup_tenant(text)', 'EXECUTE') AS relay,
              EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                       WHERE p.oid = 'public.lookup_tenant(text)'::regprocedure AND a.grantee = 0)
                AS public`,
    );
    expect(row).toEqual({ relay: false, public: false });
  });
});

describe('lookupTenantByHost', () => {
  it('runs only the fixed, parameterized LOOKUP_TENANT_SQL', () => {
    expect(LOOKUP_TENANT_SQL).toBe('SELECT public.lookup_tenant($1::text) AS tenant_id');
  });

  it('returns null for a canonical host that is not registered', async () => {
    await expect(lookupTenantByHost(UNKNOWN)).resolves.toBeNull();
    await expect(lookupTenantByHost('xn--spa-s009a.example.vn')).resolves.toBeNull();
  });

  it('passes the host as its one bound value', async () => {
    const spy = spyClientQueries();
    try {
      await lookupTenantByHost(UNKNOWN);
    } finally {
      spy.restore();
    }
    expect(spy.calls).toEqual([{ text: LOOKUP_TENANT_SQL, values: [UNKNOWN] }]);
    expect(LOOKUP_TENANT_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
  });

  it.each([
    ['upper case', 'Demo.spa.localhost'],
    ['leading space', ' demo.spa.localhost'],
    ['trailing space', 'demo.spa.localhost '],
    ['trailing dot', 'demo.spa.localhost.'],
    ['port', 'demo.spa.localhost:80'],
    ['single label', 'localhost'],
    ['empty label', 'demo..localhost'],
    ['leading hyphen', '-demo.spa.localhost'],
    ['trailing hyphen', 'demo-.spa.localhost'],
    ['underscore', 'de_mo.spa.localhost'],
    ['wildcard', '%.spa.localhost'],
    ['IPv4', '127.0.0.1'],
    ['IPv6', '[::1]'],
    ['non-ASCII', 'bü.spa.localhost'],
    ['newline', 'demo.spa.localhost\n'],
    ['URL', 'http://demo.spa.localhost/'],
    ['credentials', 'user@demo.spa.localhost'],
    ['empty', ''],
    ['label of 64', `${'a'.repeat(64)}.spa.localhost`],
    ['254 characters', `${`${'a'.repeat(63)}.`.repeat(3)}${'a'.repeat(62)}`],
    ['not a string', 42 as unknown as string],
  ])('rejects a non-canonical host (%s) before any database access', async (_name, host) => {
    expect(schema.isCanonicalHostname(host)).toBe(false);
    const spy = spyClientQueries();
    try {
      const error = await failureOf(() => lookupTenantByHost(host));
      expect(error).toBeInstanceOf(DbAccessError);
      expect((error as DbAccessError).code).toBe('HOST_INVALID');
    } finally {
      spy.restore();
    }
    expect(spy.calls).toEqual([]);
  });

  it('accepts a 253-character canonical host', async () => {
    const host = `${`${'a'.repeat(63)}.`.repeat(3)}${'a'.repeat(61)}`;
    expect(host).toHaveLength(253);
    expect(schema.isCanonicalHostname(host)).toBe(true);
    await expect(lookupTenantByHost(host)).resolves.toBeNull();
  });

  it('maps a database failure to a fixed HOST_LOOKUP_FAILED, without SQL, host or cause', async () => {
    const host = 'secret-host.spa.localhost';
    const failure = Object.assign(new Error(`relation failed for ${host}: ${LOOKUP_TENANT_SQL}`), {
      code: '57014',
    });
    const answer = answerClientQuery(LOOKUP_TENANT_SQL, failure);
    let error: unknown;
    try {
      error = await failureOf(() => lookupTenantByHost(host));
    } finally {
      answer.restore();
    }
    expect(error).toBeInstanceOf(DbAccessError);
    expect(error).toMatchObject({
      code: 'HOST_LOOKUP_FAILED',
      message: 'the tenant domain lookup failed',
    });
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify(error) + String(error)).not.toMatch(/secret-host|lookup_tenant|57014/);
  });

  it('maps a real connection failure (rejected login) to HOST_LOOKUP_FAILED', async () => {
    await closeDatabase();
    vi.stubEnv('DB_PASSWORD', 'not-the-spa-app-password');
    openDatabase();
    try {
      const error = await failureOf(() => lookupTenantByHost(UNKNOWN));
      expect(error).toMatchObject({ code: 'HOST_LOOKUP_FAILED' });
      expect(String(error)).not.toMatch(/spa_app|password|28P01/);
    } finally {
      vi.unstubAllEnvs();
      await closeDatabase();
      openDatabase();
    }
    await expect(lookupTenantByHost(UNKNOWN)).resolves.toBeNull();
  });

  it.each([
    ['DB_USER', 'postgres'],
    ['DB_PORT', 'not-a-port'],
    ['DB_HOST', ' '],
  ])('maps an invalid DB configuration (%s) to HOST_LOOKUP_FAILED', async (name, value) => {
    await closeDatabase();
    vi.stubEnv(name, value);
    openDatabase();
    try {
      const error = await failureOf(() => lookupTenantByHost(UNKNOWN));
      expect(error).toBeInstanceOf(DbAccessError);
      expect(error).toMatchObject({ code: 'HOST_LOOKUP_FAILED' });
      expect(String(error)).not.toMatch(/DB_|postgres|not-a-port/);
    } finally {
      vi.unstubAllEnvs();
      await closeDatabase();
      openDatabase();
    }
    await expect(lookupTenantByHost(UNKNOWN)).resolves.toBeNull();
  });

  it('uses its own tiny pool: a saturated withTenant pool does not delay it', async () => {
    expect(LOOKUP_POOL_SETTINGS).toMatchObject({
      max: 2,
      connectionTimeoutMillis: LOOKUP_TENANT_TIMEOUT_MS,
      statement_timeout: LOOKUP_TENANT_TIMEOUT_MS,
      query_timeout: LOOKUP_TENANT_TIMEOUT_MS,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = 0;
    // Every withTenant connection checked out, plus one more withTenant queued for a slot.
    const holders = Array.from({ length: POOL_SETTINGS.max + 1 }, () =>
      withTenant(uuidv7(), async () => {
        held += 1;
        await gate;
      }),
    );
    try {
      await expect.poll(() => held, { timeout: 5_000 }).toBe(POOL_SETTINGS.max);
      const started = performance.now();
      await expect(lookupTenantByHost(UNKNOWN)).resolves.toBeNull();
      expect(performance.now() - started).toBeLessThan(LOOKUP_TENANT_TIMEOUT_MS);
    } finally {
      release();
      await Promise.all(holders);
    }
  });

  it('a saturated lookup pool fails within the deadline (acquire included): HOST_LOOKUP_FAILED', async () => {
    const gate = gateClientQuery(LOOKUP_TENANT_SQL);
    try {
      const started = performance.now();
      // Two lookups hold both connections on a hung query; the third waits to acquire one.
      const errors = await Promise.all(
        Array.from({ length: LOOKUP_POOL_SETTINGS.max + 1 }, (_, i) =>
          failureOf(() => lookupTenantByHost(`s009a-${i}.spa.localhost`)),
        ),
      );
      const elapsed = performance.now() - started;
      expect(gate.held()).toBe(LOOKUP_POOL_SETTINGS.max);
      for (const error of errors) {
        expect(error).toBeInstanceOf(DbAccessError);
        expect(error).toMatchObject({ code: 'HOST_LOOKUP_FAILED' });
      }
      expect(elapsed).toBeGreaterThanOrEqual(LOOKUP_TENANT_TIMEOUT_MS - 50);
      expect(elapsed).toBeLessThan(LOOKUP_TENANT_TIMEOUT_MS + 1_000);
    } finally {
      gate.restore();
      await closeDatabase(); // waits for the released queries to settle
      openDatabase();
    }
    await expect(lookupTenantByHost(UNKNOWN)).resolves.toBeNull();
  });

  it('the priority lane has its own connection: a saturated unknown lane does not delay it', async () => {
    expect(PRIORITY_LOOKUP_POOL_SETTINGS).toMatchObject({
      max: 1,
      connectionTimeoutMillis: LOOKUP_TENANT_TIMEOUT_MS,
      statement_timeout: LOOKUP_TENANT_TIMEOUT_MS,
    });
    const gate = gateClientQuery(LOOKUP_TENANT_SQL, LOOKUP_POOL_SETTINGS.application_name);
    try {
      const unknown = Array.from({ length: LOOKUP_POOL_SETTINGS.max + 1 }, (_, i) =>
        failureOf(() => lookupTenantByHost(`s009b-${i}.spa.localhost`)),
      );
      await expect.poll(() => gate.held(), { timeout: 5_000 }).toBe(LOOKUP_POOL_SETTINGS.max);
      const started = performance.now();
      await expect(lookupTenantByHost(UNKNOWN, { priority: true })).resolves.toBeNull();
      expect(performance.now() - started).toBeLessThan(LOOKUP_TENANT_TIMEOUT_MS);
      for (const error of await Promise.all(unknown)) {
        expect(error).toMatchObject({ code: 'HOST_LOOKUP_FAILED' });
      }
    } finally {
      gate.restore();
      await closeDatabase();
      openDatabase();
    }
  });

  it('a TenantDirectory caller inside withTenant fails alone (TX_NESTED)', async () => {
    const dir = new TenantDirectory({ lookup: lookupTenantByHost });
    const outside = dir.resolve(UNKNOWN); // starts the shared lookup
    const inside = await withTenant(uuidv7(), () => failureOf(() => dir.resolve(UNKNOWN)));
    expect(inside).toMatchObject({ code: 'TX_NESTED' });
    await expect(outside).resolves.toBeNull();
    // A caller inside withTenant that would start the lookup fails alone too.
    const fresh = new TenantDirectory({ lookup: lookupTenantByHost });
    const first = withTenant(uuidv7(), () => failureOf(() => fresh.resolve(UNKNOWN)));
    await expect(fresh.resolve(UNKNOWN)).resolves.toBeNull();
    expect(await first).toMatchObject({ code: 'TX_NESTED' });
  });

  it.each([
    ['no row', []],
    ['two rows', [{ tenant_id: null }, { tenant_id: null }]],
    ['not a UUID', [{ tenant_id: 'demo' }]],
  ])('refuses an unexpected result (%s)', async (_name, rows) => {
    const answer = answerClientQuery(LOOKUP_TENANT_SQL, rows);
    try {
      const error = await failureOf(() => lookupTenantByHost(UNKNOWN));
      expect((error as DbAccessError).code).toBe('HOST_LOOKUP_FAILED');
    } finally {
      answer.restore();
    }
  });

  it('is refused inside a withTenant callback (TX_NESTED), and the tenant context is untouched', async () => {
    const tenantId = uuidv7();
    const seen = await withTenant(tenantId, async (tx) => {
      const error = await failureOf(() => lookupTenantByHost(UNKNOWN));
      const result = await tx.execute<{ tenant: string }>(
        sql`SELECT current_setting('app.tenant_id') AS tenant`,
      );
      return { code: (error as DbAccessError).code, tenant: result.rows[0]?.tenant };
    });
    expect(seen).toEqual({ code: 'TX_NESTED', tenant: tenantId });
  });

  it('lookups between tenant transactions on reused connections change no tenant context', async () => {
    const a = uuidv7();
    const b = uuidv7();
    const contextOf = (id: string) =>
      withTenant(id, async (tx) => {
        const result = await tx.execute<{ tenant: string }>(
          sql`SELECT current_setting('app.tenant_id') AS tenant`,
        );
        return result.rows[0]?.tenant;
      });
    for (let i = 0; i < 3; i += 1) {
      expect(await contextOf(a)).toBe(a);
      await expect(lookupTenantByHost(UNKNOWN)).resolves.toBeNull();
      expect(await contextOf(b)).toBe(b);
      await expect(
        Promise.all(Array.from({ length: 12 }, () => lookupTenantByHost(UNKNOWN))),
      ).resolves.toEqual(Array.from({ length: 12 }, () => null));
    }
  });

  it('rejects with DB_CLOSED after closeDatabase, and works again after openDatabase', async () => {
    await closeDatabase();
    try {
      const error = await failureOf(() => lookupTenantByHost(UNKNOWN));
      expect((error as DbAccessError).code).toBe('DB_CLOSED');
    } finally {
      openDatabase();
    }
    await expect(lookupTenantByHost(UNKNOWN)).resolves.toBeNull();
  });
});
