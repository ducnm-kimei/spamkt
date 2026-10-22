// Request tenant resolution (S0-09b; architecture.md §4, CLAUDE.md invariants 1-2):
//
//   multi_tenant  (default)  raw Host → normalizeHost → TenantDirectory (cache) → lookupTenantByHost
//   single_tenant            Host syntax checked, then always the configured SINGLE_TENANT_ID: no
//                            directory lookup, no fallback; startup fails if that tenant is absent
//
// TenantMiddleware runs on every HTTP route except the tenant-free probes (GET /healthz, /readyz),
// after request logging and before controllers (in NODE_ENV=development only, it also resolves
// /readyz's tenant for the X-Debug-Tenant-Id header, ignoring failures). It stores the tenant id server-side (tenantIdOf;
// nothing a client sends can set it) and binds it to the request's logger. An unknown or malformed
// Host is one indistinguishable 404 TENANT_NOT_FOUND (nothing echoed); a failed lookup is a 503
// with Retry-After (ProblemFilter). The id only names the tenant: it grants no permission or branch
// scope and opens no transaction; data access still goes through withTenant (RLS), and permission
// checks belong to each endpoint. A Host lookup is not an audited event (no tenant data is read).
// The worker never loads this module. OpenAPI generation builds the app without init, so the
// startup check (onApplicationBootstrap) never touches the database there.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type DynamicModule,
  Inject,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type NestModule,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { tenants } from '../../db/schema/index.js';
import { type ApiConfig, InjectApiConfig } from '../config/config.module.js';
import { lookupTenantByHost, withTenant } from '../db/index.js';
import { AppException, TENANT_NOT_FOUND } from '../errors/problem.filter.js';
import { bindRequestLogger } from '../logger/http-logging.js';
import { normalizeHost, TenantDirectory } from './host.js';

/** Development-only response header of a resolved GET /readyz. */
export const DEBUG_TENANT_HEADER = 'X-Debug-Tenant-Id';
/** Routes that never resolve a tenant (lower-case path, no trailing slash). */
const TENANT_FREE = new Set(['/healthz', '/readyz']);

/** Request → tenant id; rejects with the 404 or a DbAccessError (503). */
export interface TenantResolver {
  resolve(req: IncomingMessage): Promise<string>;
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

const notFound = () => new AppException(404, TENANT_NOT_FOUND);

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
  private readonly directory = new TenantDirectory({ lookup: lookupTenantByHost });

  constructor(@InjectApiConfig() private readonly config: ApiConfig) {}

  async resolve(req: IncomingMessage): Promise<string> {
    const host = normalizeHost(req.headers.host, hostValues(req));
    if (host === undefined) throw notFound();
    const { tenancy } = this.config;
    if (tenancy.mode === 'single_tenant') return tenancy.tenantId;
    const tenantId = await this.directory.resolve(host);
    if (tenantId === null) throw notFound();
    return tenantId;
  }

  /** single_tenant: the configured tenant must exist (read through withTenant, under RLS). */
  async onApplicationBootstrap(): Promise<void> {
    const { tenancy } = this.config;
    if (tenancy.mode !== 'single_tenant') return;
    const { tenantId } = tenancy;
    const rows = await withTenant(tenantId, (tx) =>
      tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId)),
    );
    if (rows.length !== 1) throw new TenantConfigError();
  }

  onApplicationShutdown(): void {
    this.directory.clear();
  }
}

/** The tenant-free probe route of `req` (exact path, any query, Express' loose matching). */
function tenantFreeRoute(req: IncomingMessage & { originalUrl?: string }): string | undefined {
  if (req.method !== 'GET' && req.method !== 'HEAD') return undefined;
  const path = (req.originalUrl ?? req.url ?? '').split('?')[0]!.toLowerCase();
  const exact = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return TENANT_FREE.has(exact) ? exact : undefined;
}

const resolved = new WeakMap<object, string>();

/** The tenant id TenantMiddleware resolved for `req`, if any. */
export const tenantIdOf = (req: object): string | undefined => resolved.get(req);

@Injectable()
export class TenantMiddleware implements NestMiddleware {
  constructor(
    @Inject(TENANT_RESOLVER) private readonly resolver: TenantResolver,
    @InjectApiConfig() private readonly config: ApiConfig,
  ) {}

  use(req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): void {
    const probe = tenantFreeRoute(req);
    if (probe !== undefined) {
      if (probe !== '/readyz' || this.config.nodeEnv !== 'development') return next();
      this.resolver
        .resolve(req)
        .then((tenantId) => res.setHeader(DEBUG_TENANT_HEADER, tenantId))
        .catch(() => undefined)
        .finally(() => next());
      return;
    }
    this.resolver.resolve(req).then(
      (tenantId) => {
        resolved.set(req, tenantId);
        bindRequestLogger(req, { tenantId });
        next();
      },
      (error: unknown) => next(error),
    );
  }
}

/**
 * Provides TENANT_RESOLVER (the configured one, or `resolver` from tests) and applies
 * TenantMiddleware to every route.
 */
@Module({})
export class TenantModule implements NestModule {
  static forRoot(resolver?: TenantResolver): DynamicModule {
    return {
      module: TenantModule,
      providers: [
        resolver === undefined
          ? { provide: TENANT_RESOLVER, useClass: ConfiguredTenantResolver }
          : { provide: TENANT_RESOLVER, useValue: resolver },
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(TenantMiddleware).forRoutes('{*path}');
  }
}
