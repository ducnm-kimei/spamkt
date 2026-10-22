// S0-09c: the development seed (src/seed.ts, platform/db/dev-seed.ts).
//   - Guard: the real entry point, spawned, refuses every disallowed NODE_ENV / SEED_ALLOW / DB_NAME /
//     DB_HOST before any database access (exit 2, one fixed code). Runs in the normal suite.
//   - Database: idempotent reruns, concurrency, rollback, partial completion, conflicts, and Host
//     resolution of the seeded domain through the real resolver and lookup_tenant (the "real lookup
//     hit"). These need spa_migrator (the directory write), so `make test` runs this file a second
//     time in the Compose `seed` container on the TEST database (SEED_DB_TESTS=required); the normal
//     tools run has no migrator password and skips that part.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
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
import {
  closeDatabase,
  createSeedTenant,
  DEMO_FIXTURE,
  lookupTenantByHost,
  registerSeedDomain,
  SeedError,
  type SeedFixture,
  seedTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { ConfiguredTenantResolver } from '../../src/platform/tenant/tenant.js';
import { failureOf, onFreshConnection, sqlState } from '../support/db.js';

const API_DIR = fileURLToPath(new URL('../..', import.meta.url));
const HAS_MIGRATOR = Boolean(process.env.DB_MIGRATOR_PASSWORD);
if (process.env.SEED_DB_TESTS === 'required' && !HAS_MIGRATOR) {
  throw new Error('SEED_DB_TESTS=required but DB_MIGRATOR_* is not set (run through make test)');
}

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

  it('registers only canonical *.spa.localhost hostnames, before connecting', async () => {
    for (const hostname of ['evil.example.com', 'Demo.spa.localhost', 'spa.localhost', 'a..b']) {
      const error = await failureOf(() => registerSeedDomain({ tenantId: uuidv7(), hostname }, {}));
      expect(error).toBeInstanceOf(SeedError);
      expect((error as SeedError).code).toBe('SEED_DOMAIN_INVALID');
    }
  });
});

describe.runIf(HAS_MIGRATOR)(
  'seed on the database (spa_app + the migrator directory write)',
  () => {
    const config = loadApiConfig({
      NODE_ENV: 'test',
      DB_HOST: process.env.DB_HOST,
      DB_NAME: process.env.DB_NAME,
      DB_PASSWORD: process.env.DB_PASSWORD,
    });
    const crypto = new CryptoService(new ConfigKeyProvider(config), new TenantKeyRepository());
    const initialize = (tx: Parameters<CryptoService['initialize']>[0], id: string) =>
      crypto.initialize(tx, id);
    const env = process.env;
    const fresh = (): SeedFixture => {
      const tag = uuidv7().slice(-12);
      return {
        tenantId: uuidv7(),
        name: `Spa ${tag}`,
        branches: [
          { id: uuidv7(), name: 'Cơ sở 1' },
          { id: uuidv7(), name: 'Cơ sở 2' },
        ],
        hostname: `s009c-${tag}.spa.localhost`,
      };
    };
    /** Everything the seed owns for a tenant, read under RLS. */
    const snapshot = (tenantId: string) =>
      withTenant(tenantId, async (tx) => ({
        tenants: await tx.select().from(tenants),
        branches: await tx.select().from(branches).orderBy(branches.id),
        keys: await tx.select().from(tenantEncryptionKeys),
        indexKeys: await tx.select().from(tenantIndexKeys),
      }));

    it('seeds the demo fixture; a rerun changes nothing (keys, branches, domain)', async () => {
      expect(await seedTenant(DEMO_FIXTURE, initialize, env)).toBe(1);
      const first = await snapshot(DEMO_FIXTURE.tenantId);
      expect(await seedTenant(DEMO_FIXTURE, initialize, env)).toBe(1);
      const second = await snapshot(DEMO_FIXTURE.tenantId);
      expect(second).toEqual(first);
      expect(first.tenants.map((t) => t.name)).toEqual(['Spa Demo']);
      expect(first.branches.map((b) => b.id)).toEqual(DEMO_FIXTURE.branches.map((b) => b.id));
      expect(first.keys).toHaveLength(1);
      expect(first.indexKeys).toHaveLength(1);
      expect(await lookupTenantByHost(DEMO_FIXTURE.hostname)).toBe(DEMO_FIXTURE.tenantId);
    });

    it('resolves Host demo.spa.localhost to the demo tenant through the real resolver', async () => {
      await seedTenant(DEMO_FIXTURE, initialize, env);
      const resolver = new ConfiguredTenantResolver(config, createLogger('silent')); // multi_tenant
      const req = (host: string, extra: Record<string, string> = {}) =>
        ({ headers: { host, ...extra }, headersDistinct: { host: [host] } }) as never;
      try {
        expect(await resolver.resolve(req('demo.spa.localhost'))).toBe(DEMO_FIXTURE.tenantId);
        expect(await resolver.resolve(req('DEMO.spa.localhost:8093'))).toBe(DEMO_FIXTURE.tenantId);
        // Forwarding and tenant headers select nothing; an unregistered sibling is a 404.
        const spoofed = req('s009c-unregistered.spa.localhost', {
          'x-forwarded-host': 'demo.spa.localhost',
          forwarded: 'host=demo.spa.localhost',
          'x-tenant-id': DEMO_FIXTURE.tenantId,
        });
        const error = await failureOf(() => resolver.resolve(spoofed));
        expect((error as AppException).getStatus()).toBe(404);
      } finally {
        resolver.onApplicationShutdown();
      }
    });

    it('concurrent runs converge: one tenant, two branches, key version 1, one mapping', async () => {
      const fixture = fresh();
      const versions = await Promise.all([1, 2, 3].map(() => seedTenant(fixture, initialize, env)));
      expect(versions).toEqual([1, 1, 1]);
      const state = await snapshot(fixture.tenantId);
      expect(state.tenants).toHaveLength(1);
      expect(state.branches).toHaveLength(2);
      expect(state.keys).toHaveLength(1);
      expect(await lookupTenantByHost(fixture.hostname)).toBe(fixture.tenantId);
    });

    it('a failure in the creation transaction rolls back tenant, branches and keys together', async () => {
      const fixture = fresh();
      const failing = async (tx: Parameters<typeof initialize>[0], id: string) => {
        await initialize(tx, id);
        throw new Error('injected');
      };
      expect(await failureOf(() => seedTenant(fixture, failing, env))).toMatchObject({
        message: 'injected',
      });
      expect(await snapshot(fixture.tenantId)).toEqual({
        tenants: [],
        branches: [],
        keys: [],
        indexKeys: [],
      });
      expect(await lookupTenantByHost(fixture.hostname)).toBeNull();
    });

    it('a rerun completes a seed that stopped after the tenant commit', async () => {
      const fixture = fresh();
      await createSeedTenant(fixture, initialize);
      const before = await snapshot(fixture.tenantId);
      expect(await lookupTenantByHost(fixture.hostname)).toBeNull(); // committed but unroutable
      await seedTenant(fixture, initialize, env);
      expect(await snapshot(fixture.tenantId)).toEqual(before);
      expect(await lookupTenantByHost(fixture.hostname)).toBe(fixture.tenantId);
    });

    it('keeps conflicting fixture rows and domains (fixed codes, no takeover)', async () => {
      const owner = fresh();
      await seedTenant(owner, initialize, env);
      // Same tenant id, another name: nothing is renamed.
      const renamed = { ...owner, name: 'Renamed' };
      expect(await failureOf(() => seedTenant(renamed, initialize, env))).toMatchObject({
        code: 'SEED_FIXTURE_CONFLICT',
      });
      // Another tenant claiming the owner's hostname: its tenant is created, the domain is kept.
      const claimant = { ...fresh(), hostname: owner.hostname };
      expect(await failureOf(() => seedTenant(claimant, initialize, env))).toMatchObject({
        code: 'SEED_DOMAIN_CONFLICT',
      });
      expect(await lookupTenantByHost(owner.hostname)).toBe(owner.tenantId);
      const names = await withTenant(owner.tenantId, (tx) =>
        tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, owner.tenantId)),
      );
      expect(names).toEqual([{ name: owner.name }]);
    });

    it('leaves spa_app without any privilege on tenant_domains', async () => {
      const insert = `INSERT INTO public.tenant_domains (id, tenant_id, hostname)
      VALUES ('${uuidv7()}', '${DEMO_FIXTURE.tenantId}', 'x.spa.localhost')`;
      expect(await sqlState(onFreshConnection((q) => q(insert)))).toBe('42501');
    });
  },
);
