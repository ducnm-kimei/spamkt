// S0-09c: step 1 of the development seed (src/seed.ts, src/dev-seed.ts), as spa_app on the
// test database, once per `make test` (the normal Vitest run; no container here has the migrator
// password). Step 2 (apps/api/db/dev/seed-domains.sql: the tenant_domains row, then lookup_tenant
// resolving it) is covered as spa_migrator by apps/api/test/db/seed-domains.test.sql, rolled back.
//   - Guard: the real entry point, spawned, refuses every disallowed NODE_ENV / SEED_ALLOW / DB_NAME /
//     DB_HOST before any database access (exit 2, one fixed code).
//   - Database: idempotent reruns, concurrency, rollback and conflicts. No unbounded growth: the demo
//     fixture has fixed ids; other fixtures roll back, or are deleted (no key rows, which spa_app
//     cannot delete) after the test.
//   - Host resolution of demo.spa.localhost through the real ConfiguredTenantResolver over a stub
//     directory answering what lookup_tenant answers once step 2 ran (proven in the SQL suite).
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import {
  branches,
  tenantEncryptionKeys,
  tenantIndexKeys,
  tenants,
} from '../../src/db/schema/index.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { ConfigKeyProvider } from '../../src/platform/crypto/key-provider.js';
import { TenantKeyRepository } from '../../src/platform/crypto/tenant-key.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createSeedTenant, DEMO_FIXTURE, type SeedFixture } from '../../src/dev-seed.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { ConfiguredTenantResolver } from '../../src/platform/tenant/tenant.js';
import { failureOf, onFreshConnection, sqlState } from '../support/db.js';

/** The directory after seed-domains.sql: demo.spa.localhost only (see the SQL suite). */
const directory = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../../src/platform/db/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/platform/db/index.js')>();
  return {
    ...real,
    lookupTenantByHost: async (host: string) => {
      directory.calls.push(host);
      return host === 'demo.spa.localhost' ? '0199f000-0000-7000-8000-00000000d001' : null;
    },
  };
});

const API_DIR = fileURLToPath(new URL('../..', import.meta.url));

afterAll(async () => {
  await closeDatabase();
});

/** Runs src/seed.ts exactly as the Compose service does, with only `env`. */
function runSeed(env: Record<string, string>) {
  return new Promise<{ status: number | null; stdout: string }>((resolve) => {
    execFile(
      process.execPath,
      ['--conditions=@spamkt/source', '--import', '@swc-node/register/esm-register', 'src/seed.ts'],
      { cwd: API_DIR, env: { PATH: process.env.PATH ?? '', ...env }, timeout: 60_000 },
      (error, stdout) =>
        resolve({ status: error ? ((error as { code?: number }).code ?? null) : 0, stdout }),
    );
  });
}

describe('seed guard (before any database access)', () => {
  // A wrong password: had the guard let a case through, it would fail later with exit 1.
  const allowed = {
    NODE_ENV: 'development',
    SEED_ALLOW: 'dev',
    DB_HOST: 'postgres',
    DB_NAME: 'spamkt',
    DB_USER: 'spa_app',
    DB_PASSWORD: 'never-used-by-a-refused-seed',
  };
  const without = (key: keyof typeof allowed) =>
    Object.fromEntries(Object.entries(allowed).filter(([name]) => name !== key));
  it.each([
    ['NODE_ENV unset', without('NODE_ENV'), 'SEED_NOT_DEVELOPMENT'],
    ['NODE_ENV=production', { ...allowed, NODE_ENV: 'production' }, 'SEED_NOT_DEVELOPMENT'],
    ['NODE_ENV=test', { ...allowed, NODE_ENV: 'test' }, 'SEED_NOT_DEVELOPMENT'],
    ['SEED_ALLOW unset', without('SEED_ALLOW'), 'SEED_NOT_ALLOWED'],
    ['SEED_ALLOW=1', { ...allowed, SEED_ALLOW: '1' }, 'SEED_NOT_ALLOWED'],
    ['the test database', { ...allowed, DB_NAME: 'spamkt_test' }, 'SEED_WRONG_DATABASE'],
    ['another database', { ...allowed, DB_NAME: 'SPAMKT' }, 'SEED_WRONG_DATABASE'],
    ['another host', { ...allowed, DB_HOST: 'db.example.vn' }, 'SEED_WRONG_DATABASE'],
  ])(
    'refuses %s (exit 2, one fixed line)',
    async (_name, env, code) => {
      const { status, stdout } = await runSeed(env);
      expect(status).toBe(2);
      const lines = stdout.trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ service: 'seed', msg: 'seed.refused', code });
    },
    60_000,
  );
});

describe('seed step 1 on the database (spa_app)', () => {
  const config = loadApiConfig({
    NODE_ENV: 'test',
    DB_HOST: process.env.DB_HOST,
    DB_NAME: process.env.DB_NAME,
    DB_PASSWORD: process.env.DB_PASSWORD,
  });
  const crypto = new CryptoService(new ConfigKeyProvider(config), new TenantKeyRepository());
  const initialize = (tx: Parameters<CryptoService['initialize']>[0], id: string) =>
    crypto.initialize(tx, id);
  const fresh = (): SeedFixture => ({
    tenantId: uuidv7(),
    name: `Spa ${uuidv7().slice(-12)}`,
    branches: [
      { id: uuidv7(), name: 'Cơ sở 1' },
      { id: uuidv7(), name: 'Cơ sở 2' },
    ],
  });
  /** Everything the seed owns for a tenant, read under RLS. */
  const snapshot = (tenantId: string) =>
    withTenant(tenantId, async (tx) => ({
      tenants: await tx.select().from(tenants),
      branches: await tx.select().from(branches).orderBy(branches.id),
      keys: await tx.select().from(tenantEncryptionKeys),
      indexKeys: await tx.select().from(tenantIndexKeys),
    }));

  it('seeds the demo fixture; a rerun changes nothing (tenant, branches, keys)', async () => {
    expect(await createSeedTenant(DEMO_FIXTURE, initialize)).toBe(1);
    const first = await snapshot(DEMO_FIXTURE.tenantId);
    expect(await createSeedTenant(DEMO_FIXTURE, initialize)).toBe(1);
    expect(await snapshot(DEMO_FIXTURE.tenantId)).toEqual(first);
    expect(first.tenants.map((t) => t.name)).toEqual(['Spa Demo']);
    expect(first.branches.map((b) => b.id)).toEqual(DEMO_FIXTURE.branches.map((b) => b.id));
    expect(first.keys).toHaveLength(1);
    expect(first.indexKeys).toHaveLength(1);
  });

  it('concurrent runs converge on one tenant and two branches (then deleted)', async () => {
    const fixture = fresh();
    // No key rows (spa_app cannot delete them), so the fixture can be removed afterwards.
    const noKeys = async () => 1;
    try {
      const runs = [1, 2, 3].map(() => createSeedTenant(fixture, noKeys));
      expect(await Promise.all(runs)).toEqual([1, 1, 1]);
      const state = await snapshot(fixture.tenantId);
      expect(state.tenants).toHaveLength(1);
      expect(state.branches.map((b) => b.name)).toEqual(fixture.branches.map((b) => b.name));
    } finally {
      await withTenant(fixture.tenantId, async (tx) => {
        await tx.delete(branches);
        await tx.delete(tenants);
      });
    }
    expect((await snapshot(fixture.tenantId)).tenants).toEqual([]);
  });

  it('a failure in the creation transaction rolls back tenant, branches and keys together', async () => {
    const fixture = fresh();
    const failing = async (tx: Parameters<typeof initialize>[0], id: string) => {
      await initialize(tx, id);
      throw new Error('injected');
    };
    expect(await failureOf(() => createSeedTenant(fixture, failing))).toMatchObject({
      message: 'injected',
    });
    expect(await snapshot(fixture.tenantId)).toEqual({
      tenants: [],
      branches: [],
      keys: [],
      indexKeys: [],
    });
  });

  it('keeps conflicting fixture rows (SEED_FIXTURE_CONFLICT, nothing renamed or added)', async () => {
    await createSeedTenant(DEMO_FIXTURE, initialize);
    const before = await snapshot(DEMO_FIXTURE.tenantId);
    const renamed = { ...DEMO_FIXTURE, name: 'Renamed' };
    expect(await failureOf(() => createSeedTenant(renamed, initialize))).toMatchObject({
      code: 'SEED_FIXTURE_CONFLICT',
    });
    // Another tenant whose branch id is the demo's: rolled back, nothing of it remains.
    const thief = { ...fresh(), branches: [DEMO_FIXTURE.branches[0]!] };
    expect(await failureOf(() => createSeedTenant(thief, initialize))).toMatchObject({
      code: 'SEED_FIXTURE_CONFLICT',
    });
    expect((await snapshot(thief.tenantId)).tenants).toEqual([]);
    expect(await snapshot(DEMO_FIXTURE.tenantId)).toEqual(before);
    const names = await withTenant(DEMO_FIXTURE.tenantId, (tx) =>
      tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, DEMO_FIXTURE.tenantId)),
    );
    expect(names).toEqual([{ name: 'Spa Demo' }]);
  });

  it('leaves spa_app without any privilege on tenant_domains', async () => {
    const insert = `INSERT INTO public.tenant_domains (id, tenant_id, hostname)
      VALUES ('${uuidv7()}', '${DEMO_FIXTURE.tenantId}', 'x.spa.localhost')`;
    expect(await sqlState(onFreshConnection((q) => q(insert)))).toBe('42501');
  });
});

describe('Host demo.spa.localhost after step 2 (stub directory)', () => {
  it('resolves to the demo tenant through the real resolver; spoofing selects nothing', async () => {
    const config = loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: 'unused' }); // multi_tenant
    const resolver = new ConfiguredTenantResolver(config, createLogger('silent'));
    const req = (host: string, extra: Record<string, string> = {}) =>
      ({ headers: { host, ...extra }, headersDistinct: { host: [host] } }) as never;
    try {
      expect(await resolver.resolve(req('demo.spa.localhost'))).toBe(DEMO_FIXTURE.tenantId);
      expect(await resolver.resolve(req('DEMO.spa.localhost:8093'))).toBe(DEMO_FIXTURE.tenantId);
      const spoofed = req('s009c-unregistered.spa.localhost', {
        'x-forwarded-host': 'demo.spa.localhost',
        forwarded: 'host=demo.spa.localhost',
        'x-tenant-id': DEMO_FIXTURE.tenantId,
      });
      expect(((await failureOf(() => resolver.resolve(spoofed))) as AppException).getStatus()).toBe(
        404,
      );
      // The directory saw canonical hostnames only.
      expect(directory.calls).toEqual(
        expect.arrayContaining(['demo.spa.localhost', 's009c-unregistered.spa.localhost']),
      );
      expect(directory.calls.every((h) => h === h.toLowerCase() && !h.includes(':'))).toBe(true);
    } finally {
      resolver.onApplicationShutdown();
    }
  });
});
