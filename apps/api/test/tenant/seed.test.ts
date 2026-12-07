// S0-09c: step 1 of the development seed (src/seed.ts, src/dev-seed.ts), as spa_platform (the
// tenant row, S1-03f) and spa_app (the rest) on the test database, once per `make test` (the
// normal Vitest run; no container here has the migrator password). Step 2 (apps/api/db/dev/seed-domains.sql: the tenant_domains row, then lookup_tenant
// resolving it) is covered as spa_migrator by apps/api/test/db/seed-domains.test.sql, rolled back.
//   - Guard 1: seedRefusal(env) refuses every disallowed NODE_ENV / SEED_ALLOW / DB_NAME / DB_HOST
//     (in-process table); the real entry point, spawned once, exits 2 with one fixed line.
//   - Guard 2: the test database lacks the dev marker (app.environment is 'test', make test-db), so
//     databaseRefusal(databaseEnvironment()) refuses it; the pure table covers the other values.
//   - DEMO_FIXTURE (src/seed.ts) is the one source of the demo ids: the mock below uses it and the
//     literal in seed-domains.sql must equal it.
//   - Database: idempotent reruns, concurrency, rollback, recovery of a run stopped between the
//     platform and the tenant stage, and conflicts. Tenants are never deleted (no runtime role may,
//     after S1-03g): the demo fixture has fixed ids, other fixtures fresh UUID v7 tenants that stay
//     behind, hidden by RLS (test/support/tenant-fixture.ts).
//   - Host resolution of demo.spa.localhost through the real ConfiguredTenantResolver over a stub
//     directory answering what lookup_tenant answers once step 2 ran (proven in the SQL suite).
import {
  planHasCampaign,
  planHasCustomerApp,
  planHasCustomerAppPhase2,
  planHasInventory,
} from '@spamkt/shared';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import {
  branches,
  plans,
  rolePermissions,
  roles,
  subscriptions,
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
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import {
  createSeedTenant as seedTenant,
  databaseEnvironment,
  type SeedProvisioner,
} from '../../src/dev-seed.js';
import { createBareTenant, setQuotas } from '../support/bare-tenant-fixture.js';
import {
  databaseRefusal,
  DEMO_FIXTURE,
  DEV_FULL_PLAN,
  type SeedFixture,
  seedRefusal,
  TRIAL_PLAN,
  activationPrinter,
} from '../../src/seed.js';
import {
  DEV_SEED_PROVISION_TOKEN,
  ProvisionError,
  ProvisionTenantService,
} from '../../src/modules/platform/tenants/provision-tenant.service.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { ConfiguredTenantResolver } from '../../src/platform/tenant/tenant.js';
import { failureOf, onFreshConnection, sqlState } from '../support/db.js';
import {
  createTestPlatformAdmin,
  testProvisionService,
} from '../support/provisioned-tenant-fixture.js';
import { freshSlug } from '../support/tenant-fixture.js';

/** The directory after seed-domains.sql: demo.spa.localhost only (see the SQL suite). */
const directory = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../../src/platform/db/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/platform/db/index.js')>();
  return {
    ...real,
    lookupTenantByHost: async (host: string) => {
      directory.calls.push(host);
      const { DEMO_FIXTURE: demo } = await import('../../src/seed.js');
      return host === 'demo.spa.localhost' ? demo.tenantId : null;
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

describe('seed guard 1: environment (before any database access)', () => {
  const allowed = {
    NODE_ENV: 'development',
    SEED_ALLOW: 'dev',
    DB_HOST: 'postgres',
    DB_NAME: 'spamkt',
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
    ['DB_NAME unset', without('DB_NAME'), 'SEED_WRONG_DATABASE'],
    ['another host', { ...allowed, DB_HOST: 'db.example.vn' }, 'SEED_WRONG_DATABASE'],
    ['DB_HOST unset', without('DB_HOST'), 'SEED_WRONG_DATABASE'],
  ])('refuses %s', (_name, env, code) => {
    expect(seedRefusal(env)).toBe(code);
  });
  it('lets only the dev invocation through', () => {
    expect(seedRefusal(allowed)).toBeUndefined();
  });

  it('the real entry point refuses with exit 2 and one fixed line', async () => {
    // A wrong password: had the guard let it through, it would fail later with exit 1.
    const { status, stdout } = await runSeed({
      ...allowed,
      NODE_ENV: 'production',
      DB_USER: 'spa_app',
      DB_PASSWORD: 'never-used-by-a-refused-seed',
    });
    expect(status).toBe(2);
    const lines = stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      service: 'seed',
      msg: 'seed.refused',
      code: 'SEED_NOT_DEVELOPMENT',
    });
  }, 60_000);
});

describe('seed guard 2: the database marker', () => {
  it.each([
    [null, 'SEED_NOT_DEV_DATABASE'],
    ['test', 'SEED_NOT_DEV_DATABASE'],
    ['production', 'SEED_NOT_DEV_DATABASE'],
    ['Development', 'SEED_NOT_DEV_DATABASE'],
    ['development', undefined],
  ])('app.environment %s -> %s', (value, code) => {
    expect(databaseRefusal(value)).toBe(code);
  });

  it('refuses the test database: it never carries the dev marker (make test-db sets test)', async () => {
    const value = await databaseEnvironment(uuidv7());
    expect(value).toBe('test');
    expect(databaseRefusal(value)).toBe('SEED_NOT_DEV_DATABASE');
  });

  it('seed-domains.sql maps the hostname to DEMO_FIXTURE.tenantId', async () => {
    const text = await readFile(new URL('../../db/dev/seed-domains.sql', import.meta.url), 'utf8');
    expect(text.match(/demo_tenant constant uuid := '([^']+)'/)?.[1]).toBe(DEMO_FIXTURE.tenantId);
  });
});

describe('seed step 1 on the database (spa_platform, then spa_app)', () => {
  const config = loadApiConfig({
    NODE_ENV: 'test',
    DB_HOST: process.env.DB_HOST,
    DB_NAME: process.env.DB_NAME,
    DB_PASSWORD: process.env.DB_PASSWORD,
  });
  const crypto = new CryptoService(new ConfigKeyProvider(config), new TenantKeyRepository());
  const initialize = (tx: Parameters<CryptoService['initialize']>[0], id: string) =>
    crypto.initialize(tx, id);
  // The real provisioning service, counting calls; an admin exists for the whole suite.
  const calls = { provision: 0 };
  const service = testProvisionService().service;
  const provisioner: SeedProvisioner = {
    provisionForSeed: (input, seed) => {
      calls.provision += 1;
      return service.provisionForSeed(input, seed);
    },
  };
  beforeAll(async () => {
    await createTestPlatformAdmin();
  });
  const createSeedTenant = (
    fixture: SeedFixture,
    init: typeof initialize | (() => Promise<number>),
    p: SeedProvisioner = provisioner,
    onActivation?: Parameters<typeof seedTenant>[3],
  ) => seedTenant(fixture, init, p, onActivation);
  const fresh = (): SeedFixture => ({
    tenantId: uuidv7(),
    name: `Spa ${uuidv7().slice(-12)}`,
    slug: freshSlug(),
    plan: TRIAL_PLAN,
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
      // System roles (S1-05e): key/id pairs and the grant count; exact contents are checked in
      // test/rbac/seed-system-roles.integration.test.ts.
      roles: (await tx.select().from(roles).orderBy(roles.systemKey)).map(
        (r) => `${r.systemKey}:${r.id}`,
      ),
      grants: (await tx.select().from(rolePermissions)).length,
    }));

  /** The tenant's subscription rows (spa_app, RLS), with the plan code. */
  const subscriptionOf = (tenantId: string) =>
    withTenant(tenantId, (tx) =>
      tx
        .select({
          code: plans.code,
          branchQuota: subscriptions.branchQuota,
          userQuota: subscriptions.userQuota,
          usedBranches: subscriptions.usedBranches,
          usedUsers: subscriptions.usedUsers,
          updatedAt: subscriptions.updatedAt,
        })
        .from(subscriptions)
        .innerJoin(plans, eq(plans.id, subscriptions.planId)),
    );

  it('migration 0013 creates the same trial plan as TRIAL_PLAN', async () => {
    const text = await readFile(
      new URL('../../db/migrations/0013_subscriptions.sql', import.meta.url),
      'utf8',
    );
    const { id, code, name, maxBranches, maxUsers } = TRIAL_PLAN;
    expect(text).toContain(`VALUES ('${id}', '${code}', '${name}', ${maxBranches}, ${maxUsers})`);
  });

  it('DEV_FULL_PLAN has the campaign, inventory and customer app features, TRIAL_PLAN none', () => {
    expect(planHasCampaign(DEV_FULL_PLAN.features ?? [])).toBe(true);
    expect(planHasInventory(DEV_FULL_PLAN.features ?? [])).toBe(true);
    expect(planHasCustomerApp(DEV_FULL_PLAN.features ?? [])).toBe(true);
    expect(planHasCustomerAppPhase2(DEV_FULL_PLAN.features ?? [])).toBe(true);
    expect(planHasCampaign(TRIAL_PLAN.features ?? [])).toBe(false);
    expect(planHasInventory(TRIAL_PLAN.features ?? [])).toBe(false);
    expect(planHasCustomerApp(TRIAL_PLAN.features ?? [])).toBe(false);
    expect(planHasCustomerAppPhase2(TRIAL_PLAN.features ?? [])).toBe(false);
    expect(DEMO_FIXTURE.plan).toBe(DEV_FULL_PLAN);
  });

  it('a DEV_FULL_PLAN fixture gets a dev_full subscription counting its active branches; a rerun keeps it', async () => {
    // A fresh tenant, not DEMO_FIXTURE: the shared test DB may hold the demo from an older seed
    // (provisioning skips an existing tenant and keeps its subscription).
    const fixture = { ...fresh(), plan: DEV_FULL_PLAN };
    await createSeedTenant(fixture, initialize);
    const first = await subscriptionOf(fixture.tenantId);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ code: 'dev_full', usedBranches: 2, usedUsers: 1 });
    const features = () =>
      withPlatform((tx) =>
        tx.select({ features: plans.features }).from(plans).where(eq(plans.code, 'dev_full')),
      );
    const stored = await features();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.features).toContain('campaign');
    await createSeedTenant(fixture, initialize);
    expect(await subscriptionOf(fixture.tenantId)).toEqual(first);
    expect(await features()).toEqual(stored);
  });

  it('keeps operator edits (plan and subscription quotas); usage above a quota is stored', async () => {
    const plan = { ...TRIAL_PLAN, id: uuidv7(), code: `s104d_${uuidv7().slice(-12)}` };
    const fixture = { ...fresh(), plan };
    await createSeedTenant(fixture, async () => 1);
    expect(await subscriptionOf(fixture.tenantId)).toMatchObject([
      { code: plan.code, branchQuota: 2, userQuota: 10, usedBranches: 2, usedUsers: 1 },
    ]);
    // The Super Admin edits the plan and lowers the tenant's quota below its use (US-ADM-05).
    await withPlatform((tx) =>
      tx.update(plans).set({ maxBranches: 7, name: 'Edited' }).where(eq(plans.code, plan.code)),
    );
    await setQuotas(fixture.tenantId, { branchQuota: 1 });
    await createSeedTenant(fixture, async () => 1);
    expect(await subscriptionOf(fixture.tenantId)).toMatchObject([
      { code: plan.code, branchQuota: 1, userQuota: 10, usedBranches: 2 },
    ]);
    const [stored] = await withPlatform((tx) =>
      tx
        .select({ name: plans.name, maxBranches: plans.maxBranches })
        .from(plans)
        .where(eq(plans.code, plan.code)),
    );
    expect(stored).toEqual({ name: 'Edited', maxBranches: 7 });
  });

  it('a plan whose fixed id belongs to another code is SEED_PLAN_MISSING, nothing subscribed', async () => {
    const fixture = { ...fresh(), plan: { ...TRIAL_PLAN, code: `s104d_${uuidv7().slice(-12)}` } };
    expect(await failureOf(() => createSeedTenant(fixture, async () => 1))).toMatchObject({
      code: 'SEED_PLAN_MISSING',
    });
    expect(await subscriptionOf(fixture.tenantId)).toEqual([]);
  });

  it('seeds the demo fixture; a rerun changes nothing (tenant, branches, keys, roles)', async () => {
    // The test database persists across runs: the demo key version is whatever it already is.
    const version = await createSeedTenant(DEMO_FIXTURE, initialize);
    expect(version).toBeGreaterThanOrEqual(1);
    const first = await snapshot(DEMO_FIXTURE.tenantId);
    expect(await createSeedTenant(DEMO_FIXTURE, initialize)).toBe(version);
    expect(await snapshot(DEMO_FIXTURE.tenantId)).toEqual(first);
    expect(first.tenants.map((t) => [t.name, t.slug])).toEqual([['Spa Demo', 'demo']]);
    expect(first.branches.map((b) => b.id)).toEqual(DEMO_FIXTURE.branches.map((b) => b.id));
    expect(first.keys.length).toBeGreaterThanOrEqual(1);
    expect(first.indexKeys.length).toBeGreaterThanOrEqual(1);
    expect(first.roles.map((r) => r.split(':')[0]).sort()).toEqual([
      'doctor',
      'manager',
      'owner',
      'sale',
      'technician',
    ]);
  });

  it('concurrent runs converge on one tenant and two branches', async () => {
    const fixture = fresh();
    // Racing runs: one provisions, the others converge on its rows (PROVISION_TENANT_EXISTS).
    const noKeys = async () => 1;
    const runs = [1, 2, 3].map(() => createSeedTenant(fixture, noKeys));
    expect(await Promise.all(runs)).toEqual([1, 1, 1]);
    const state = await snapshot(fixture.tenantId);
    expect(state.tenants.map((t) => t.name)).toEqual([fixture.name]);
    expect(state.branches.map((b) => b.name)).toEqual(fixture.branches.map((b) => b.name));
    expect(state).toMatchObject({ keys: [expect.anything()], indexKeys: [expect.anything()] });
    expect(state.roles).toHaveLength(5);
    expect(await subscriptionOf(fixture.tenantId)).toHaveLength(1);
  });

  it("pins tenants' unique keys: the platform stage's targetless ON CONFLICT relies on them", async () => {
    // ON CONFLICT DO NOTHING without a target skips every unique (or exclusion) violation; with
    // (id), (tenant_id, id) and (slug), and id = tenant_id, a skip means "a row with this id
    // exists" or "another tenant holds this slug": the read-back tells them apart (tests below).
    // Any other new key fails this test: revisit tenant-bootstrap.ts then.
    const rows = await onFreshConnection((q) =>
      q(`SELECT pg_get_indexdef(indexrelid) AS def FROM pg_index
          WHERE indrelid = 'public.tenants'::regclass AND (indisunique OR indisexclusion)
          ORDER BY 1`),
    );
    expect(rows.map((r) => r.def)).toEqual([
      'CREATE UNIQUE INDEX tenants_pkey ON public.tenants USING btree (id)',
      'CREATE UNIQUE INDEX tenants_slug_key ON public.tenants USING btree (slug)',
      'CREATE UNIQUE INDEX tenants_tenant_id_id_key ON public.tenants USING btree (tenant_id, id)',
    ]);
  });

  it('without a platform admin the seed fails clearly and creates nothing (no implicit admin)', async () => {
    const fixture = fresh();
    const before = calls.provision;
    const none: SeedProvisioner = { ...provisioner, findAdmin: async () => undefined };
    expect(await failureOf(() => createSeedTenant(fixture, initialize, none))).toMatchObject({
      code: 'SEED_ADMIN_MISSING',
      message: expect.stringContaining('make platform-admin'),
    });
    expect(calls.provision).toBe(before);
    expect(await snapshot(fixture.tenantId)).toEqual({
      tenants: [],
      branches: [],
      keys: [],
      indexKeys: [],
      roles: [],
      grants: 0,
    });
  });

  it('provisions a fresh tenant atomically once (owner invited, audit by the admin) and a rerun only verifies', async () => {
    const fixture = fresh();
    const before = calls.provision;
    const seen: { token: string }[] = [];
    await createSeedTenant(fixture, initialize, provisioner, (a) => seen.push(a));
    expect(calls.provision).toBe(before + 1);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const state = await snapshot(fixture.tenantId);
    expect(state.keys).toHaveLength(1);
    expect(state.roles).toHaveLength(5);
    const rows = await withTenant(fixture.tenantId, async (tx) => ({
      users: (await tx.execute(sql`SELECT status FROM users`)).rows,
      audit: (await tx.execute(sql`SELECT count(*)::int AS n FROM audit_logs`)).rows,
    }));
    expect(rows.users).toEqual([{ status: 'invited' }]);
    expect(rows.audit[0]!.n).toBeGreaterThanOrEqual(1);
    await createSeedTenant(fixture, initialize, provisioner, (a) => seen.push(a));
    expect(calls.provision).toBe(before + 1);
    expect(seen).toHaveLength(1);
    expect(await snapshot(fixture.tenantId)).toEqual(state);
  });

  it('spa_platform can no longer insert a tenant row (INSERT revoked in 0027): 42501', async () => {
    const id = uuidv7();
    const insert = withPlatformTenant(id, (tx) =>
      tx.insert(tenants).values({ id, tenantId: id, name: 'Spa A', slug: freshSlug() }),
    );
    expect(await sqlState(insert)).toBe('42501');
    expect((await snapshot(id)).tenants).toEqual([]);
  });

  it('a fixture slug held by another tenant is SEED_TENANT_MISSING; the holder is untouched', async () => {
    const holder = fresh();
    await createBareTenant(holder.name, holder.tenantId, holder.slug);
    const before = await snapshot(holder.tenantId);
    const fixture = { ...fresh(), slug: holder.slug };
    // The targetless ON CONFLICT skips the insert on tenants_slug_key; the read-back (RLS: its own
    // tenant only) finds no row.
    expect(await failureOf(() => createSeedTenant(fixture, initialize))).toMatchObject({
      code: 'SEED_TENANT_MISSING',
    });
    expect(await snapshot(fixture.tenantId)).toEqual({
      tenants: [],
      branches: [],
      keys: [],
      indexKeys: [],
      roles: [],
      grants: 0,
    });
    expect(await snapshot(holder.tenantId)).toEqual(before);
  });

  it('a failure in the tenant stage keeps the provisioned tenant; a rerun completes it without provisioning again', async () => {
    const fixture = fresh();
    const failing = async (tx: Parameters<typeof initialize>[0], id: string) => {
      await initialize(tx, id);
      throw new Error('injected');
    };
    expect(await failureOf(() => createSeedTenant(fixture, failing))).toMatchObject({
      message: 'injected',
    });
    // Provisioning committed atomically (first branch, keys, roles); the second branch rolled back.
    const partial = await snapshot(fixture.tenantId);
    expect(partial.tenants.map((t) => t.name)).toEqual([fixture.name]);
    expect(partial.branches.map((b) => b.id)).toEqual([fixture.branches[0]!.id]);
    expect(partial.keys).toHaveLength(1);
    const before = calls.provision;
    expect(await createSeedTenant(fixture, initialize)).toBe(1);
    expect(calls.provision).toBe(before);
    const done = await snapshot(fixture.tenantId);
    expect(done.tenants).toEqual(partial.tenants);
    expect(done.branches.map((b) => b.id)).toEqual(fixture.branches.map((b) => b.id).sort());
    expect(done.keys).toHaveLength(1);
    expect(done.indexKeys).toHaveLength(1);
    expect(done.roles).toHaveLength(5);
  });

  it('a bare tenant row of an older seed is SEED_TENANT_INCOMPLETE with a reset hint, never success', async () => {
    const fixture = fresh();
    await createBareTenant(fixture.name, fixture.tenantId, fixture.slug);
    const before = calls.provision;
    expect(await failureOf(() => createSeedTenant(fixture, initialize))).toMatchObject({
      code: 'SEED_TENANT_INCOMPLETE',
      message: expect.stringContaining('make down'),
    });
    expect(calls.provision).toBe(before);
    expect(await snapshot(fixture.tenantId)).toMatchObject({ branches: [], keys: [] });
  });

  it('prints the owner link once through the callback even when a later stage fails, never via the logger', async () => {
    const fixture = fresh();
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const failing = async () => {
        throw new Error('injected');
      };
      await failureOf(() =>
        createSeedTenant(
          fixture,
          failing,
          provisioner,
          activationPrinter(fixture.slug, 'spa.test'),
        ),
      );
      const out = write.mock.calls.map((c) => String(c[0]));
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(
        new RegExp(`http://${fixture.slug}\\.spa\\.test/kich-hoat#[A-Za-z0-9_-]{20,}`),
      );
    } finally {
      write.mockRestore();
    }
  });

  it('SEED_PROVISION_FAILED carries the PROVISION_* code (message, field, cause)', async () => {
    const fixture = fresh();
    for (const code of ['PROVISION_CONTEXT_MISMATCH', 'PROVISION_PLAN_UNKNOWN'] as const) {
      const failing: SeedProvisioner = {
        ...provisioner,
        provisionForSeed: async () => {
          throw new ProvisionError(code);
        },
      };
      const error = await failureOf(() => createSeedTenant(fixture, initialize, failing));
      expect(error).toMatchObject({ code: 'SEED_PROVISION_FAILED', provisionCode: code });
      expect((error as Error).message).toContain(code);
      expect((error as Error).cause).toBeInstanceOf(ProvisionError);
    }
  });

  it('provisioning under another TENANT_ROOT_DOMAIN registers that domain (spa.test), and the seed accepts it', async () => {
    const fixture = fresh();
    const other = testProvisionService({ TENANT_ROOT_DOMAIN: 'spa.test' }).service;
    const seen: string[] = [];
    const p: SeedProvisioner = {
      ...provisioner,
      provisionForSeed: async (input, seed) => {
        const r = await other.provisionForSeed(input, seed);
        seen.push(r.domain);
        return r;
      },
    };
    await createSeedTenant(fixture, initialize, p);
    expect(seen).toEqual([`${fixture.slug}.spa.test`]);
  });

  it('fixed ids are seed-only: refused in production, without the token, or when not UUIDs', async () => {
    const fixture = fresh();
    const input = {
      request: {
        slug: fixture.slug,
        name: fixture.name,
        planId: TRIAL_PLAN.id,
        firstBranchName: 'Cơ sở 1',
        owner: { fullName: 'Chủ', email: 'o@example.vn' },
      },
      adminId: uuidv7(),
      ip: null,
      requestId: uuidv7(),
    };
    const ok = { token: DEV_SEED_PROVISION_TOKEN, tenantId: fixture.tenantId, branchId: uuidv7() };
    const { config: base } = testProvisionService();
    const prod = new ProvisionTenantService(new ConfigKeyProvider(base), {
      ...base,
      nodeEnv: 'production',
    });
    expect(await failureOf(() => prod.provisionForSeed(input, ok))).toMatchObject({
      code: 'PROVISION_CONTEXT_MISMATCH',
    });
    expect(
      await failureOf(() =>
        service.provisionForSeed(input, { ...ok, token: 'x' as typeof DEV_SEED_PROVISION_TOKEN }),
      ),
    ).toMatchObject({ code: 'PROVISION_CONTEXT_MISMATCH' });
    expect(
      await failureOf(() => service.provisionForSeed(input, { ...ok, tenantId: 'not-a-uuid' })),
    ).toMatchObject({ code: 'PROVISION_ARGUMENT_INVALID' });
    // The public provision() takes no ids at all: a stray fixedIds is ignored.
    expect(service.provision.length).toBe(1);
    expect((await snapshot(fixture.tenantId)).tenants).toEqual([]);
  });

  it('keeps conflicting fixture rows (SEED_FIXTURE_CONFLICT, nothing renamed or added)', async () => {
    await createSeedTenant(DEMO_FIXTURE, initialize);
    const before = await snapshot(DEMO_FIXTURE.tenantId);
    const renamed = { ...DEMO_FIXTURE, name: 'Renamed' };
    expect(await failureOf(() => createSeedTenant(renamed, initialize))).toMatchObject({
      code: 'SEED_FIXTURE_CONFLICT',
    });
    // The demo row exists with another slug than the fixture's: kept, a conflict.
    const reslugged = { ...DEMO_FIXTURE, slug: freshSlug() };
    expect(await failureOf(() => createSeedTenant(reslugged, initialize))).toMatchObject({
      code: 'SEED_FIXTURE_CONFLICT',
    });
    // Another tenant asking for the demo's slug: the platform insert is skipped (UNIQUE (slug),
    // targetless ON CONFLICT), so no row of its own is read back: SEED_TENANT_MISSING.
    const squatter = { ...fresh(), slug: DEMO_FIXTURE.slug };
    expect(await failureOf(() => createSeedTenant(squatter, initialize))).toMatchObject({
      code: 'SEED_TENANT_MISSING',
    });
    expect(await snapshot(squatter.tenantId)).toEqual({
      tenants: [],
      branches: [],
      keys: [],
      indexKeys: [],
      roles: [],
      grants: 0,
    });
    // Another tenant whose branch id is the demo's: provisioning is atomic, so nothing of it stays.
    const thief = { ...fresh(), branches: [DEMO_FIXTURE.branches[0]!] };
    expect(await failureOf(() => createSeedTenant(thief, initialize))).toMatchObject({
      code: 'SEED_PROVISION_FAILED',
    });
    expect(await snapshot(thief.tenantId)).toEqual({
      tenants: [],
      branches: [],
      keys: [],
      indexKeys: [],
      roles: [],
      grants: 0,
    });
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
