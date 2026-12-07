// `SEED_ALLOW=dev make seed`, step 1 of 2: DEVELOPMENT ONLY demo tenant "Spa Demo" with two branches
// (S0-09c). Runs in the Compose `seed` service (tools image, from source) with spa_app's and
// spa_platform's credentials: the demo tenant, when absent, atomically through provision_tenant
// (S1-16g, ProvisionTenantService.provisionForSeed: tenant, domain, subscription, keys, roles,
// first branch, invited owner), then the remaining branches and the verification through withTenant
// as spa_app (src/dev-seed.ts), then the plan check, the subscription check (made by provision_tenant) and the branch counter (S1-04d); all
// after the two guards below. Step 2, the demo hostname row in
// tenant_domains (skipped when provisioning already registered the default domain), is apps/api/db/dev/seed-domains.sql in the `migrate` service (Makefile). Never in the runtime image: tsconfig.build.json excludes this file and dev-seed.
//
// Two guards, both required:
//   1. seedRefusal(env), before importing anything that connects or builds key material: NODE_ENV
//      must be development, SEED_ALLOW=dev (passed by the Makefile from the invocation, never a
//      default), and the target the dev database `spamkt` on the Compose `postgres` host.
//   2. On the spa_app connection, before any write (spa_platform's included): the database must
//      carry the dev-only marker app.environment = 'development' (DEV_DATABASE_ENVIRONMENT), which
//      only the dev compose sets (compose.yaml `postgres` command). Test (`spamkt_test`, app.environment = 'test') and any
//      production database never carry it.
// Logs codes only (no names, hostnames, SQL or secrets). Exit: 0 seeded (or already complete),
// 1 failed (a rerun completes a partial seed), 2 refused.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@spamkt/logger';
import {
  PLAN_FEATURE_CAMPAIGN,
  PLAN_FEATURE_INVENTORY,
  PLAN_FEATURE_CUSTOMER_APP,
  PLAN_FEATURE_CUSTOMER_APP_PHASE2,
} from '@spamkt/shared';
import { type Env, processEnv } from './platform/config/config.module.js';

/** The only database and host the seed writes to (compose.yaml `seed` service). */
const SEED_DATABASE = 'spamkt';
const SEED_DB_HOST = 'postgres';
/** The marker the dev compose sets on its Postgres server (current_setting('app.environment')). */
export const DEV_DATABASE_ENVIRONMENT = 'development';

/** A catalog plan the seed ensures (created when its code is absent, never changed otherwise). */
export interface SeedPlan {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly maxBranches: number;
  readonly maxUsers: number;
  readonly features?: readonly string[];
}

/**
 * The bootstrap trial plan (S1-04d; Q-18: real plans and prices at go-live). Migration 0013
 * creates the same row (apps/api/test/tenant/seed.test.ts checks the literals); the values are
 * only the defaults of a fresh installation: an existing 'trial' row edited by an operator is kept,
 * and new subscriptions copy the row's current quotas.
 */
export const TRIAL_PLAN: SeedPlan = Object.freeze({
  id: '0199f000-0000-7000-8000-00000000a001',
  code: 'trial',
  name: 'Dùng thử',
  maxBranches: 2,
  maxUsers: 10,
});

/**
 * Dev plan of the demo tenant with campaign, inventory and both customer app features (S10-02b).
 * An already seeded dev DB keeps its existing plan and subscription unchanged.
 */
export const DEV_FULL_PLAN: SeedPlan = Object.freeze({
  id: '0199f000-0000-7000-8000-00000000a002',
  code: 'dev_full',
  name: 'Dev đầy đủ',
  maxBranches: 2,
  maxUsers: 10,
  features: Object.freeze([
    PLAN_FEATURE_CAMPAIGN,
    PLAN_FEATURE_INVENTORY,
    PLAN_FEATURE_CUSTOMER_APP,
    PLAN_FEATURE_CUSTOMER_APP_PHASE2,
  ]),
});

/** A seed fixture: fixed ids, so every run targets the same rows. */
export interface SeedFixture {
  readonly tenantId: string;
  readonly name: string;
  /** The tenant's slug (globally unique, tenants_slug_format), set when the row is created. */
  readonly slug: string;
  readonly branches: readonly { readonly id: string; readonly name: string }[];
  /** The plan of the tenant's subscription, ensured in the catalog first. */
  readonly plan: SeedPlan;
}

/**
 * The development demo tenant (fixed UUIDv7 ids, documented in README "Dữ liệu demo"). The single
 * source of these ids in TypeScript; apps/api/db/dev/seed-domains.sql repeats the tenant id as a
 * literal and apps/api/test/tenant/seed.test.ts checks that they match.
 */
export const DEMO_FIXTURE: SeedFixture = Object.freeze({
  tenantId: '0199f000-0000-7000-8000-00000000d001',
  name: 'Spa Demo',
  slug: 'demo',
  plan: DEV_FULL_PLAN,
  branches: Object.freeze([
    Object.freeze({ id: '0199f000-0000-7000-8000-00000000d101', name: 'Spa Demo - Cơ sở 1' }),
    Object.freeze({ id: '0199f000-0000-7000-8000-00000000d102', name: 'Spa Demo - Cơ sở 2' }),
  ]),
});

/** Guard 1 (pure): the refusal code for this environment, or undefined when it may proceed. */
export function seedRefusal(env: Env) {
  if (env.NODE_ENV !== 'development') return 'SEED_NOT_DEVELOPMENT';
  if (env.SEED_ALLOW !== 'dev') return 'SEED_NOT_ALLOWED';
  if (env.DB_NAME !== SEED_DATABASE || env.DB_HOST !== SEED_DB_HOST) return 'SEED_WRONG_DATABASE';
  return undefined;
}

/** Guard 2 (pure): the refusal code for the database's app.environment, or undefined. */
export function databaseRefusal(databaseEnvironment: string | null) {
  return databaseEnvironment === DEV_DATABASE_ENVIRONMENT ? undefined : 'SEED_NOT_DEV_DATABASE';
}

const LOG_SPEC = {
  service: 'seed',
  messages: ['seed.refused', 'seed.done', 'seed.failed'] as const,
  fields: {
    code: 'code',
    provisionCode: 'code',
    tenantId: 'tenantId',
    keyVersion: { int: [1, 1_000_000] },
    err: 'err',
  },
} as const;
type SeedLogFields = { [K in keyof typeof LOG_SPEC.fields]?: unknown };

/**
 * The onActivation callback: the one-time owner link goes to this console only, never the logger
 * (no token in any log). Called by createSeedTenant right after provisioning commits, so a later
 * stage failure cannot lose the only copy.
 */
export function activationPrinter(slug: string, rootDomain: string | undefined) {
  return (activation: { token: string; expiresAt: Date }) => {
    const link = `http://${slug}.${rootDomain}/kich-hoat#${activation.token}`;
    // eslint-disable-next-line output/no-process-write -- operator console only, never a log
    process.stdout.write(
      `Demo owner activation link (one time, expires ${activation.expiresAt.toISOString()}; add :<HTTP_HOST_PORT> if not 80):\n${link}\n`,
    );
  };
}

async function main() {
  const logger = createLogger<(typeof LOG_SPEC.messages)[number], SeedLogFields>(
    'info',
    undefined,
    LOG_SPEC,
  );
  const env = processEnv();
  const refusal = seedRefusal(env);
  if (refusal !== undefined) {
    logger.error('seed.refused', { code: refusal });
    process.exitCode = 2;
    return;
  }
  // Loaded only after guard 1 passed. dev-seed is not part of platform/db; it also hands over
  // closeDatabase, so this entry never loads the database index (and its platform helpers) itself.
  const [
    { NestFactory },
    config,
    { CryptoModule },
    { CryptoService },
    seed,
    provisioning,
    { ConfigKeyProvider },
  ] = await Promise.all([
    import('@nestjs/core'),
    import('./platform/config/config.module.js'),
    import('./platform/crypto/crypto.module.js'),
    import('./platform/crypto/crypto.service.js'),
    import('./dev-seed.js'),
    import('./modules/platform/tenants/provision-tenant.service.js'),
    import('./platform/crypto/key-provider.js'),
  ]);
  try {
    const dbRefusal = databaseRefusal(await seed.databaseEnvironment(DEMO_FIXTURE.tenantId));
    if (dbRefusal !== undefined) {
      logger.error('seed.refused', { code: dbRefusal });
      process.exitCode = 2;
      return;
    }
    const apiConfig = config.loadApiConfig(env); // the api's crypto settings; scrubs inline keys
    const app = await NestFactory.createApplicationContext(
      { module: CryptoModule, imports: [config.ApiConfigModule.forRoot(apiConfig)] },
      { logger: false, abortOnError: false },
    );
    try {
      const crypto = app.get(CryptoService);
      const provisioner = new provisioning.ProvisionTenantService(
        new ConfigKeyProvider(apiConfig),
        apiConfig,
      );
      const keyVersion = await seed.createSeedTenant(
        DEMO_FIXTURE,
        (tx, tenantId) => crypto.initialize(tx, tenantId),
        provisioner,
        // Printed the moment provisioning commits, before any later stage can fail.
        activationPrinter(DEMO_FIXTURE.slug, apiConfig.tenantRootDomain),
      );
      logger.info('seed.done', { tenantId: DEMO_FIXTURE.tenantId, keyVersion });
    } finally {
      await app.close();
    }
  } catch (error) {
    const code = error instanceof seed.SeedError ? error.code : 'SEED_FAILED';
    const provisionCode = error instanceof seed.SeedError ? error.provisionCode : undefined;
    logger.error('seed.failed', { code, provisionCode, err: error });
    process.exitCode = 1;
  } finally {
    await seed.closeDatabase();
  }
}

// Runs only as the entry point (the Compose `seed` service); importing it (tests) has no effect.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
