import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import {
  type DynamicModule,
  type INestApplicationContext,
  Module,
  type Type,
} from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { AuditLogModule } from './modules/audit/audit-log.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { AuthGuard } from './modules/auth/auth.guard.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { TenantProfileModule } from './modules/tenant/tenant.module.js';
import { BrandPublicModule } from './modules/brand/brand-public.module.js';
import { BranchModule } from './modules/branch/branch.module.js';
import { ChannelModule } from './modules/channel/channel.module.js';
import { CallModule } from './modules/call/call.module.js';
import { ChatModule } from './modules/chat/chat.module.js';
import { BookingModule } from './modules/booking/booking.module.js';
import { PortalModule } from './modules/portal/portal.module.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';
import { ShiftModule } from './modules/shift/shift.module.js';
import { CampaignModule } from './modules/campaign/campaign.module.js';
import { CustomerModule } from './modules/customer/customer.module.js';
import { RealtimeModule } from './modules/realtime/realtime.module.js';
import { DashboardModule } from './modules/dashboard/dashboard.module.js';
import { ReportModule } from './modules/report/report.module.js';
import type { RealtimeOptions } from './modules/realtime/realtime.server.js';
import { UserModule } from './modules/user/user.module.js';
import { PlatformAuthModule } from './modules/platform/auth/platform-auth.module.js';
import { createPlatformGuard } from './modules/platform/auth/platform.guard.js';
import { PlatformChannelHealthModule } from './modules/platform/channel-health/channel-health.module.js';
import { PlatformTenantsModule } from './modules/platform/tenants/tenants.module.js';
import { PermissionGuard } from './modules/rbac/permission.guard.js';
import { PermissionsService } from './modules/rbac/permissions.service.js';
import { RbacModule } from './modules/rbac/rbac.module.js';
import { AUTH_JWT_SECRET_FILE } from './platform/config/auth.js';
import { PushModule } from './modules/push/push.module.js';
import { DevPushModule } from './modules/push/dev-push.module.js';
import {
  type ApiConfig,
  ApiConfigModule,
  ConfigError,
  type Env,
  loadApiConfig,
  withPlatformDatabase,
  processEnv,
} from './platform/config/config.module.js';
import { CryptoModule } from './platform/crypto/crypto.module.js';
import { DatabaseLifecycle } from './platform/db/index.js';
import { ProblemFilter } from './platform/errors/problem.filter.js';
import { HealthModule } from './platform/health/health.module.js';
import { SameOriginGuard } from './platform/security/same-origin.guard.js';
import { surfaceOf, TenantModule, type TenantResolver } from './platform/tenant/tenant.js';
import {
  createWorker,
  startWorker,
  WORKER_REGISTRATIONS,
  WORKER_SUBSCRIPTIONS,
} from './platform/queue/worker.module.js';
import { loggerModule, NestLogger, requestLogging } from './platform/logger/http-logging.js';
import {
  type AppLogger,
  createLogger,
  type DestinationStream,
  flushLogs,
  LOG,
} from '@spamkt/logger';

// /healthz and /readyz (HealthModule). DatabaseLifecycle closes the spa_app pool on app.close() /
// shutdown signals, after HealthModule has refused new readiness checks (onModuleDestroy).
// AuditModule provides AuditWriter (S0-07) to feature modules. createApp adds TenantModule (S0-09):
// every route except the probes resolves its tenant from Host or SINGLE_TENANT_ID. AuthModule
// (S1-07i): login, refresh, logout. PlatformAuthModule (S1-15m): the Super Admin login, refresh
// and logout, mounted with the platform guard only (same condition). RbacModule (S1-08h): the
// effective permissions behind PermissionGuard and the audited permission changes. DevPushModule
// (S0-11c): the push check routes and sender in development only, an empty module otherwise.
@Module({
  imports: [HealthModule, CryptoModule, AuditModule],
  providers: [DatabaseLifecycle],
})
export class AppModule {}

/** Fixed container port: Caddy, the Compose healthcheck and EXPOSE all use api:3000. */
export const API_PORT = 3000;

/**
 * Builds the HTTP application without listening, so main() and the tests share one setup. The
 * validated configuration is provided globally (API_CONFIG); tests pass an explicit one, a capture
 * logger and probe modules, and may replace the configured tenant resolver (`tenantResolver`). One
 * pino logger serves Nest, access lines and errors (problem+json). SameOriginGuard, AuthGuard, then
 * PermissionGuard, are global; without `config.auth` (never set for APP_ROLE=worker) the app is not built. AuthGuard
 * hands @Platform() routes to the platform guard, built only with the platform auth settings:
 * without them the app still starts, without PlatformAuthModule, and refuses every platform route
 * (S1-15l, S1-15m).
 */
export async function createApp(
  config: ApiConfig,
  logger: AppLogger = createLogger(config.logLevel),
  modules: readonly (Type | DynamicModule)[] = [],
  options: { tenantResolver?: TenantResolver; realtime?: RealtimeOptions } = {},
): Promise<NestExpressApplication> {
  // Fail closed: an api without its auth settings would have no way to check a token.
  const { auth } = config;
  if (auth === undefined) throw new ConfigError([AUTH_JWT_SECRET_FILE], []);
  const platform = createPlatformGuard(config);
  const imports = [
    ApiConfigModule.forRoot(config),
    loggerModule(logger),
    TenantModule.forRoot(options.tenantResolver),
    AuthModule,
    RbacModule,
    TenantProfileModule,
    BrandPublicModule,
    BranchModule,
    ChannelModule,
    CallModule, // S36-02c: in-app calls, staff and customer routes.
    ChatModule,
    CustomerModule,
    BookingModule, // S4-05c: service catalogue and per-branch services (booking.settings).
    PortalModule,
    InventoryModule,
    ShiftModule,
    CampaignModule,
    ReportModule, // S3-16e: response time report (report.view).
    DashboardModule, // S5-11b: dashboard cards.
    RealtimeModule.forRoot(options.realtime), // S2-15: Socket.IO on this HTTP server (api only)
    UserModule,
    AuditLogModule,
    // Without the platform settings neither the guard nor these routes exist: 404 (fail closed).
    ...(platform === undefined
      ? []
      : [PlatformAuthModule, PlatformTenantsModule, PlatformChannelHealthModule]),
    PushModule, // S3-14a: per-user push devices.
    DevPushModule.register(config),
    ...modules,
  ];
  const root = { module: AppModule, imports };
  const app = await NestFactory.create<NestExpressApplication>(root, {
    logger: new NestLogger(logger),
    // Throw bootstrap errors to the caller instead of process.abort().
    abortOnError: false,
  });
  app.disable('x-powered-by');
  // req.protocol from X-Forwarded-Proto only when the peer is a configured proxy (TRUST_PROXY).
  if (config.trustProxy !== undefined) app.set('trust proxy', [...config.trustProxy]);
  app.use(requestLogging(logger));
  // Platform, channel account and conversation responses are never cached, errors included: set
  // before any handler, so a problem response keeps it (the success routes also declare it).
  app.use((req: Request, res: Response, next: NextFunction) => {
    const url = req.originalUrl ?? req.url;
    if (
      surfaceOf(url) === 'platform' ||
      /^\/(?:channel-accounts|conversations|messages)(?:[/?]|$)/i.test(url)
    )
      res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.useGlobalFilters(new ProblemFilter(logger));
  // Same-origin + JSON on every unsafe method, any NODE_ENV or tenancy mode (S1-02), then tenant
  // authentication of every route not @Public() (S1-07h), then the functional permission of every
  // @RequirePermission() route, from AuthGuard's verified principal only (S1-08h): guards run in
  // this order after TenantMiddleware and the body parser, before any controller guard or handler.
  const reflector = app.get(Reflector);
  app.useGlobalGuards(
    new SameOriginGuard(reflector),
    new AuthGuard(reflector, auth, logger, platform),
    new PermissionGuard(reflector, app.get(PermissionsService), logger),
  );
  return app;
}

export interface MainOptions {
  env?: Env;
  /** Tests listen on 0 (an ephemeral port) and read the bound port from the server. */
  port?: number;
  /** Where the JSON log lines go (stdout by default; tests capture them). */
  destination?: DestinationStream;
  /** Builds the app (tests inject a failing step). */
  build?: (config: ApiConfig, logger: AppLogger) => Promise<NestExpressApplication>;
  /** Builds the worker context for APP_ROLE=worker (tests inject their registrations). */
  buildWorker?: (config: ApiConfig, logger: AppLogger) => Promise<INestApplicationContext>;
  /** Called with 1 after a failed startup; tests replace process.exit. */
  exit?: (code: number) => void;
}

/** A failed startup gives app.close() this long before exiting anyway. */
export const STARTUP_CLOSE_TIMEOUT_MS = 2_000;

/**
 * Process bootstrap, called only by main.ts. Validates the configuration, starts the HTTP server
 * (APP_ROLE=api) or the worker context without any port (APP_ROLE=worker; resolves undefined) and
 * installs SIGTERM/SIGINT shutdown hooks (`docker stop`, Ctrl+C: Nest closes the server, then
 * re-raises the signal). A failed startup is reported as one JSON line, then whatever was built is
 * closed (bounded) and the process exits 1, so an open pool or socket never keeps it alive.
 */
export async function main({
  env = processEnv(),
  port = API_PORT,
  destination,
  build = createApp,
  buildWorker = (config, logger) =>
    createWorker(config, logger, {
      media: true,
      send: {},
      // S3-15d2 (US-PUSH-03; brainstorm §3.6; invariant 4): consume business push jobs.
      push: {},
      registrations: WORKER_REGISTRATIONS,
      subscriptions: WORKER_SUBSCRIPTIONS,
      destination,
    }),
  exit = (code) => process.exit(code),
}: MainOptions = {}): Promise<NestExpressApplication | undefined> {
  let app: NestExpressApplication | undefined;
  let context: INestApplicationContext | undefined; // app, or the worker's
  let logger: AppLogger | undefined;
  try {
    const config = loadApiConfig(env);
    logger = createLogger(config.logLevel, destination);
    if (config.role === 'worker') {
      // Created and initialized (spa_app pool only); the hooks go in before anything runs, and a
      // failing start is closed below like a failing app: relay loop, Redis, workers, both pools.
      context = await buildWorker(config, logger);
      context.enableShutdownHooks(['SIGTERM', 'SIGINT']);
      await startWorker(context);
      return undefined;
    }
    // The api alone also gets spa_platform's settings (S1-03): missing or invalid, a ConfigError.
    context = app = await build(withPlatformDatabase(config, env), logger);
    app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
    // No host: Node binds the unspecified address (dual-stack ::), reachable from other containers
    // and via both 127.0.0.1 and ::1 inside this one.
    await app.listen(port);
  } catch (error) {
    // Error type and code (and those of its causes) only, plus a ConfigError's variable names and
    // fixed reasons (never values). Its own fatal-level logger: visible whatever LOG_LEVEL says;
    // flushed before exit (pino's exit-time flush skips a write in flight, #107).
    const config = error instanceof ConfigError ? error : undefined;
    const fatal = createLogger('fatal', destination);
    fatal.fatal(LOG.startupFailed, {
      err: error,
      variables: config === undefined ? [] : [...config.missing, ...config.invalid],
      reasons: config?.reasons,
    });
    if (context !== undefined) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STARTUP_CLOSE_TIMEOUT_MS);
      });
      await Promise.race([context.close().catch(() => undefined), timeout]);
      clearTimeout(timer);
    }
    await flushLogs(fatal);
    exit(1);
    return undefined;
  }
  // Outside the try: a logging problem here is not a failed startup.
  const bound = (app.getHttpServer().address() as AddressInfo).port;
  logger.info(LOG.listening, { port: bound });
  return app;
}
