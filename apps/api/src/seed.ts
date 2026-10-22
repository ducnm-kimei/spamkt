// `SEED_ALLOW=dev make seed`: DEVELOPMENT ONLY demo tenant "Spa Demo" with two branches at
// http://demo.spa.localhost (S0-09c). Runs in the Compose `seed` service (tools image), the only
// container besides `migrate` that holds spa_migrator's password, used solely for the
// tenant_domains row (platform/db/dev-seed.ts). Tenant data goes through withTenant as spa_app.
//
// The guard runs first and imports nothing that connects or builds key material: it refuses unless
// NODE_ENV=development, SEED_ALLOW=dev (passed by the Makefile from the invocation, never a default)
// and the target is the dev database `spamkt` on the Compose `postgres` host. So production, test
// (`spamkt_test`) and any other database are refused before any connection.
// Logs codes only (no names, hostnames, SQL or secrets). Exit: 0 seeded (or already complete),
// 1 failed (a rerun completes a partial seed), 2 refused.
import { createLogger } from '@spamkt/logger';
import { processEnv } from './platform/config/config.module.js';

/** The only database and host the seed writes to (compose.yaml `seed` service). */
const SEED_DATABASE = 'spamkt';
const SEED_DB_HOST = 'postgres';

const LOG_SPEC = {
  service: 'seed',
  messages: ['seed.refused', 'seed.done', 'seed.failed'] as const,
  fields: { code: 'code', tenantId: 'tenantId', count: 'count', err: 'err' },
} as const;
type SeedLogFields = { [K in keyof typeof LOG_SPEC.fields]?: unknown };
const logger = createLogger<(typeof LOG_SPEC.messages)[number], SeedLogFields>(
  'info',
  undefined,
  LOG_SPEC,
);

const env = processEnv();
const refusal =
  env.NODE_ENV !== 'development'
    ? 'SEED_NOT_DEVELOPMENT'
    : env.SEED_ALLOW !== 'dev'
      ? 'SEED_NOT_ALLOWED'
      : env.DB_NAME !== SEED_DATABASE || env.DB_HOST !== SEED_DB_HOST
        ? 'SEED_WRONG_DATABASE'
        : undefined;

if (refusal !== undefined) {
  logger.error('seed.refused', { code: refusal });
  process.exitCode = 2;
} else {
  // Loaded only after the guard passed.
  const [{ NestFactory }, config, { CryptoModule }, { CryptoService }, db] = await Promise.all([
    import('@nestjs/core'),
    import('./platform/config/config.module.js'),
    import('./platform/crypto/crypto.module.js'),
    import('./platform/crypto/crypto.service.js'),
    import('./platform/db/index.js'),
  ]);
  try {
    const apiConfig = config.loadApiConfig(env); // the api's crypto settings; scrubs inline keys
    const app = await NestFactory.createApplicationContext(
      { module: CryptoModule, imports: [config.ApiConfigModule.forRoot(apiConfig)] },
      { logger: false, abortOnError: false },
    );
    try {
      const crypto = app.get(CryptoService);
      const keyVersion = await db.seedTenant(
        db.DEMO_FIXTURE,
        (tx, tenantId) => crypto.initialize(tx, tenantId),
        env,
      );
      logger.info('seed.done', { tenantId: db.DEMO_FIXTURE.tenantId, count: keyVersion });
    } finally {
      await Promise.allSettled([app.close(), db.closeDatabase()]);
    }
  } catch (error) {
    const code = error instanceof db.SeedError ? error.code : 'SEED_FAILED';
    logger.error('seed.failed', { code, err: error });
    process.exitCode = 1;
  }
}
