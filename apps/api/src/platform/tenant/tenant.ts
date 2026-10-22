// Request tenant resolution (S0-09b; architecture.md §4, CLAUDE.md invariants 1-2):
//
//   multi_tenant  (default)  raw Host → normalizeHost → TenantDirectory (cache) → lookupTenantByHost
//   single_tenant            always the configured SINGLE_TENANT_ID: Host is never read (an IP,
//                            localhost or a service name all work), no directory lookup, no fallback
//
// single_tenant checks at startup that SINGLE_TENANT_ID names a tenant (read through withTenant,
// under RLS). A missing tenant is a configuration error: startup fails. A database that does not
// answer is not: the API starts, /readyz reports NOT_READY and every request is a 503 until a check
// succeeds (retried in the background every SINGLE_TENANT_RETRY_MS and on each readiness check).
//
// TenantMiddleware runs on every HTTP route except the tenant-free probes (PROBE_ROUTES, excluded
// with Nest's router matcher), after request logging and before controllers. It stores the tenant id
// server-side (tenantIdOf; nothing a client sends can set it) and binds it to the request's logger.
// An unknown or malformed Host is one indistinguishable 404 TENANT_NOT_FOUND (nothing echoed); a
// failed lookup is a 503 with Retry-After (ProblemFilter). The id only names the tenant: it grants no
// permission or branch scope and opens no transaction; data access still goes through withTenant
// (RLS), and permission checks belong to each endpoint. A Host lookup is not an audited event (no
// tenant data is read). The worker never loads this module. OpenAPI generation builds the app
// without init, so the startup check (onApplicationBootstrap) never touches the database there.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type DynamicModule,
  Inject,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
  type NestModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  Optional,
  RequestMethod,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { type AppLogger, LOG } from '@spamkt/logger';
import { API_ERROR_CODES } from '@spamkt/shared';
import { tenants } from '../../db/schema/index.js';
import { type ApiConfig, InjectApiConfig, routesByHost } from '../config/config.module.js';
import { DbAccessError, lookupTenantByHost, withTenant } from '../db/index.js';
import { AppException } from '../errors/problem.filter.js';
import { bindRequestLogger, LOGGER, PROBE_ROUTES } from '../logger/http-logging.js';
import { normalizeHost, TenantDirectory } from './host.js';

/** Development-only response header of a resolved GET /readyz (HealthController). */
export const DEBUG_TENANT_HEADER = 'X-Debug-Tenant-Id';
/** Hostname the readiness check looks up (RFC 6761 reserved `.invalid`: never a tenant domain). */
export const READINESS_LOOKUP_HOST = 'readyz.invalid';
/** single_tenant: how often an unverified configured tenant is checked again in the background. */
export const SINGLE_TENANT_RETRY_MS = 5_000;

/** Request → tenant id; rejects with the 404 or a DbAccessError (503). */
export interface TenantResolver {
  resolve(req: IncomingMessage): Promise<string>;
  /** Readiness of tenant resolution (the Host lookup pool, or the configured tenant verified);
   * omitted means always ready. */
  ready?(): Promise<boolean>;
}
export const TENANT_RESOLVER = Symbol('TENANT_RESOLVER');

/** Raised at startup when SINGLE_TENANT_ID names no tenant: a configuration error, no fallback. */
export class TenantConfigError extends Error {
  override readonly name = 'TenantConfigError';
  readonly code = 'SINGLE_TENANT_NOT_FOUND';
  constructor() {
    super('SINGLE_TENANT_ID does not name an existing tenant');
  }
}

const notFound = () => new AppException(404, API_ERROR_CODES.TENANT_NOT_FOUND);

/** Every Host value of the request: Node keeps only the first in headers.host. */
function hostValues(req: IncomingMessage): string[] {
  const values: string[] = [];
  const raw = req.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i]!.toLowerCase() === 'host') values.push(raw[i + 1]!);
  }
  return values;
}

/** The resolver of the configured deployment mode. */
@Injectable()
export class ConfiguredTenantResolver
  implements TenantResolver, OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly directory: TenantDirectory;
  /** single_tenant: the configured tenant was found. */
  private verified = false;
  private verifying: Promise<boolean> | undefined;
  private retry: NodeJS.Timeout | undefined;
  private reportedMissing = false;

  constructor(
    @InjectApiConfig() private readonly config: ApiConfig,
    @Optional() @Inject(LOGGER) private readonly logger?: AppLogger,
  ) {
    this.directory = new TenantDirectory({ lookup: lookupTenantByHost, logger });
  }

  async resolve(req: IncomingMessage): Promise<string> {
    const { tenancy } = this.config;
    if (!routesByHost(tenancy)) {
      if (!this.verified && !(await this.verify())) throw new DbAccessError('HOST_LOOKUP_FAILED');
      return tenancy.tenantId;
    }
    const host = normalizeHost(req.headers.host, hostValues(req));
    if (host === undefined) throw notFound();
    const tenantId = await this.directory.resolve(host);
    if (tenantId === null) throw notFound();
    return tenantId;
  }

  ready(): Promise<boolean> {
    if (!routesByHost(this.config.tenancy)) {
      return this.verified ? Promise.resolve(true) : this.verify();
    }
    // The lookup's own deadline is LOOKUP_TENANT_TIMEOUT_MS (2 s).
    return lookupTenantByHost(READINESS_LOOKUP_HOST).then(
      () => true,
      () => false,
    );
  }

  /** single_tenant: a missing tenant fails startup; an unavailable database is retried. */
  async onApplicationBootstrap(): Promise<void> {
    if (routesByHost(this.config.tenancy)) return;
    let exists: boolean;
    try {
      exists = await this.tenantExists();
    } catch (error) {
      this.logger?.warn(LOG.singleTenantUnverified, { err: error });
      this.retry = setInterval(() => void this.verify(), SINGLE_TENANT_RETRY_MS);
      this.retry.unref();
      return;
    }
    if (!exists) throw new TenantConfigError();
    this.verified = true;
  }

  onApplicationShutdown(): void {
    clearInterval(this.retry);
    this.directory.clear();
  }

  /** One check at a time; true once the configured tenant is found. */
  private verify(): Promise<boolean> {
    this.verifying ??= this.tenantExists()
      .then(
        (exists) => {
          if (exists) {
            this.verified = true;
            clearInterval(this.retry);
          } else if (!this.reportedMissing) {
            // Missing once the database answers: stay unready (503), say so once, never fall back.
            this.reportedMissing = true;
            this.logger?.error(LOG.singleTenantUnverified, { err: new TenantConfigError() });
          }
          return exists;
        },
        () => false,
      )
      .finally(() => (this.verifying = undefined));
    return this.verifying;
  }

  private async tenantExists(): Promise<boolean> {
    if (routesByHost(this.config.tenancy)) return false;
    const { tenantId } = this.config.tenancy;
    const rows = await withTenant(tenantId, (tx) =>
      tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId)),
    );
    return rows.length === 1;
  }
}

const resolved = new WeakMap<object, string>();

/** The tenant id TenantMiddleware resolved for `req`, if any. */
export const tenantIdOf = (req: object): string | undefined => resolved.get(req);

@Injectable()
export class TenantMiddleware implements NestMiddleware {
  constructor(@Inject(TENANT_RESOLVER) private readonly resolver: TenantResolver) {}

  use(req: IncomingMessage, _res: ServerResponse, next: (error?: unknown) => void): void {
    void this.handle(req, next);
  }

  /** Any throw (synchronous or not) before next() goes to next(error); next() runs exactly once,
   * in the async context bindRequestLogger entered. */
  private async handle(req: IncomingMessage, next: (error?: unknown) => void): Promise<void> {
    try {
      const tenantId = await this.resolver.resolve(req);
      resolved.set(req, tenantId);
      bindRequestLogger(req, { tenantId });
    } catch (error) {
      next(error);
      return;
    }
    next();
  }
}

/**
 * Provides TENANT_RESOLVER (the configured one, or `resolver` from tests) to the whole app and
 * applies TenantMiddleware to every route except the probes (GET/HEAD PROBE_ROUTES).
 */
@Module({})
export class TenantModule implements NestModule {
  static forRoot(resolver?: TenantResolver): DynamicModule {
    return {
      module: TenantModule,
      global: true,
      providers: [
        resolver === undefined
          ? { provide: TENANT_RESOLVER, useClass: ConfiguredTenantResolver }
          : { provide: TENANT_RESOLVER, useValue: resolver },
      ],
      exports: [TENANT_RESOLVER],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(TenantMiddleware)
      .exclude(
        ...PROBE_ROUTES.flatMap((path) =>
          [RequestMethod.GET, RequestMethod.HEAD].map((method) => ({ path, method })),
        ),
      )
      .forRoutes('{*path}');
  }
}
