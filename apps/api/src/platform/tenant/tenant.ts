// Request tenant resolution (S0-09b; architecture.md §4, CLAUDE.md invariants 1-2):
//   multi_tenant  (default)  raw Host → normalizeHost → TenantDirectory (cache) → lookupTenantByHost
//   single_tenant            always the configured SINGLE_TENANT_ID: no lookup (Host is read only
//                            by the host isolation below, never to choose a tenant)
// single_tenant checks SINGLE_TENANT_ID through withTenant (RLS). Missing: startup fails, or the
// process exits 1 if found missing later. Database unavailable: /readyz is NOT_READY and requests
// get 503 TENANT_UNAVAILABLE until a check succeeds (every SINGLE_TENANT_RETRY_MS, and on demand).
// TenantMiddleware (every route but GET/HEAD of the probes, in any spelling the router accepts)
// stores the tenant id server-side (tenantIdOf) and binds it to the request's logger; an unknown or
// malformed Host is one 404 TENANT_NOT_FOUND. The id grants no permission and opens no transaction:
// data access still goes through withTenant (RLS).
// Host isolation (S1-03i), first, in both deployment modes: the platform routes (/platform and
// /platform/*, any case: Caddy strips /api, so /api/platform/* arrives as /platform/*) are served on
// PLATFORM_HOST only, with no tenant lookup; every other route there is refused. Platform
// controllers live in modules/platform and only they use the prefix (a test walks the controller
// metadata). Either mismatch, and a target Express would not route as plain origin-form (see
// routedPath), is one 404 NOT_FOUND before any lookup and before SameOriginGuard (guards run after
// middleware). The platform host is recognized from the
// raw Host only (normalizeHost: never X-Forwarded-Host, so TRUST_PROXY cannot select it); probes
// stay exempt on every host.
// Tenant-optional brand routes (S23-02b): GET/HEAD /brand/info and /brand/icon/<name> are the SOLE
// routes that may run without a tenant. They serve the white-label brand of the tenant the Host
// names, and the default spamkt brand when the Host is unknown, malformed or the platform host (a
// browser fetching the icon for a not-yet-provisioned domain must still get an answer, not a 404).
// Only the raw Host chooses the tenant (never X-Forwarded-Host, Forwarded, query or other headers);
// a lookup failure other than "no such tenant" (503, database error) stays an error. Every other
// route and method keeps the rules above.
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
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { type AppLogger, LOG } from '@spamkt/logger';
import { API_ERROR_CODES, PLATFORM_TENANT_EVENTS, TENANT_DOMAINS_CHANGED } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { tenants } from '../../db/schema/index.js';
import {
  type ApiConfig,
  InjectApiConfig,
  redisOptions,
  routesByHost,
} from '../config/config.module.js';
import { EventSubscriber, type EventSubscription } from '../outbox/subscriber.js';
import { lookupTenantByHost, withTenant } from '../db/index.js';
import { AppException } from '../errors/problem.filter.js';
import { bindRequestLogger, LOGGER, PROBE_ROUTES } from '../logger/http-logging.js';
import { normalizeHost, TenantDirectory, WARN_INTERVAL_MS } from './host.js';

/** Development-only response header of a resolved GET /readyz (HealthController). */
export const DEBUG_TENANT_HEADER = 'X-Debug-Tenant-Id';
/** Hostname the readiness check looks up (RFC 6761 reserved `.invalid`: never a tenant domain). */
export const READINESS_LOOKUP_HOST = 'readyz.invalid';
/** single_tenant: how often an unverified configured tenant is checked again in the background,
 * and the Retry-After (s) of TENANT_UNAVAILABLE. */
export const SINGLE_TENANT_RETRY_MS = 5_000;

/** Request → tenant id; rejects with the 404, a 503 or a DbAccessError (503). */
export interface TenantResolver {
  resolve(req: IncomingMessage): Promise<string>;
  /** Readiness of tenant resolution (a directory lookup, or the configured tenant verified);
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

/** 503 of single_tenant while its tenant is unverified (the database has not answered yet). */
export const TENANT_UNAVAILABLE = 'TENANT_UNAVAILABLE';
const notFound = () => new AppException(404, API_ERROR_CODES.TENANT_NOT_FOUND);
const PROBE_PATHS = new Set<string>(PROBE_ROUTES);
/** Internal path prefix of the Super Admin API (public /api/platform, Caddy strips /api): the one
 * source for the middleware and the controller-metadata test. */
export const PLATFORM_ROUTE_PREFIX = '/platform';

/** Characters that send parseurl (what Express routes on) from its fast path to url.parse, whose
 * lenient rewriting (a backslash becomes '/', a fragment is dropped) no string check follows. A
 * backslash is refused anywhere (defense in depth). */
const UNROUTED = /[\t\n\f\r #\u00a0\ufeff\\]/;

/**
 * The lower-cased pathname Express routes `url` to (Express matches case-insensitively), or
 * undefined (refused with 404) unless parseurl would take its fast path: an origin-form target
 * without the characters of UNROUTED. Then parseurl's pathname is exactly what precedes the first
 * '?', so the middleware classifies the very path the router matches.
 */
export function routedPath(url: string): string | undefined {
  if (!url.startsWith('/') || UNROUTED.test(url)) return undefined;
  return url.split('?', 1)[0]!.toLowerCase();
}

/** The API surface of a routed path (/platformish is not /platform); undefined when refused. */
export function surfaceOf(url: string): 'platform' | 'tenant' | undefined {
  const path = routedPath(url);
  if (path === undefined) return undefined;
  const platform = path === PLATFORM_ROUTE_PREFIX || path.startsWith(`${PLATFORM_ROUTE_PREFIX}/`);
  return platform ? 'platform' : 'tenant';
}

/** GET/HEAD of a probe in any spelling Express routes there (any case, one trailing slash). */
function isProbe(req: IncomingMessage & { originalUrl?: string }): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const path = routedPath(req.originalUrl ?? req.url ?? '');
  if (path === undefined) return false;
  return PROBE_PATHS.has(path.endsWith('/') ? path.slice(0, -1) : path);
}

const BRAND_ICON_PATH = /^\/brand\/icon\/[^/]+$/;

/** GET/HEAD of /brand/info or /brand/icon/<name> (any case, one trailing slash): the only
 * tenant-optional routes. */
export function isPublicBrandRoute(req: IncomingMessage & { originalUrl?: string }): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const path = routedPath(req.originalUrl ?? req.url ?? '');
  if (path === undefined) return false;
  const p = path.endsWith('/') ? path.slice(0, -1) : path;
  return p === '/brand/info' || BRAND_ICON_PATH.test(p);
}

/** The resolver of the configured deployment mode. */
/** Minimum pause before a failed domain-change subscription is tried again. */
export const DOMAIN_LISTEN_RETRY_MS = 5_000;

@Injectable()
export class ConfiguredTenantResolver
  implements TenantResolver, OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly directory: TenantDirectory;
  /** single_tenant: the configured tenant was found. */
  private verified = false;
  private verifying: Promise<boolean> | undefined;
  private retry: NodeJS.Timeout | undefined;
  private invalidation: EventSubscriber | undefined;
  /** The subscription attempt in progress, and when a failed one may be tried again. */
  private listening: Promise<boolean> | undefined;
  private listenRetryAt = 0;
  /** TENANT_UNAVAILABLE answers since the last (rate-limited) warn. */
  private refused = { at: -Infinity, count: 0 };

  constructor(
    @InjectApiConfig() private readonly config: ApiConfig,
    @Optional() @Inject(LOGGER) private readonly logger?: AppLogger,
  ) {
    this.directory = new TenantDirectory({ lookup: lookupTenantByHost, logger });
  }

  async resolve(req: IncomingMessage): Promise<string> {
    const { tenancy } = this.config;
    if (!routesByHost(tenancy)) {
      if (!this.verified && !(await this.verify())) throw this.unavailable();
      return tenancy.tenantId;
    }
    // headersDistinct: every Host value (headers.host keeps only the first).
    const host = normalizeHost(req.headers.host, req.headersDistinct.host ?? []);
    if (host === undefined) throw notFound();
    const tenantId = await this.directory.resolve(host);
    if (tenantId === null) throw notFound();
    // Something is cached now that a domain change can make wrong: listen for those changes (once).
    this.listenForDomainChanges();
    return tenantId;
  }

  async ready(): Promise<boolean> {
    if (!routesByHost(this.config.tenancy)) return this.verified || this.verify();
    // Through the directory: its lane caps apply (busy is not ready), a cached miss answers.
    return this.directory
      .resolve(READINESS_LOOKUP_HOST)
      .then(() => true)
      .catch(() => false);
  }

  /** single_tenant: a missing tenant fails startup; an unavailable database is retried. */
  async onApplicationBootstrap(): Promise<void> {
    if (routesByHost(this.config.tenancy)) return;
    let exists: boolean;
    try {
      exists = await this.tenantExists();
    } catch (error) {
      this.logger?.warn(LOG.tenantLookupDegraded, { code: TENANT_UNAVAILABLE, err: error });
      this.retry = setInterval(() => void this.verify(), SINGLE_TENANT_RETRY_MS);
      this.retry.unref();
      return;
    }
    if (!exists) throw new TenantConfigError();
    this.verified = true;
  }

  onApplicationShutdown(): void {
    clearInterval(this.retry);
    this.invalidation?.close().catch(() => undefined);
    this.directory.clear();
  }

  /**
   * Every API instance drops its cached answer for a hostname the platform added or removed
   * (`tenant_domains.changed`, published by the outbox relay), so a removed hostname is a 404
   * here too without waiting for the cache TTL (US-ADM-04). Best effort and never fatal. Started by
   * the first positive answer, not at boot: an instance that has resolved no tenant yet holds
   * nothing a removed hostname could outlive (only a 30 s miss). If Redis is not ready when it
   * starts, the attempt is dropped (connection closed) and retried by a later positive answer, at
   * most every DOMAIN_LISTEN_RETRY_MS; once subscribed, ioredis re-subscribes by itself after a
   * reconnect. Until then the cache TTL (CACHE_TTL_MS) bounds the staleness.
   */
  private listenForDomainChanges(): void {
    if (this.invalidation !== undefined || this.listening !== undefined) return;
    if (performance.now() < this.listenRetryAt) return;
    const connection = new Redis({ ...redisOptions(this.config.redis), lazyConnect: true });
    connection.on('error', () => undefined);
    const subscription: EventSubscription = {
      type: TENANT_DOMAINS_CHANGED,
      version: 1,
      schema: PLATFORM_TENANT_EVENTS[TENANT_DOMAINS_CHANGED][1],
      handle: async ({ tenantId, data }) => {
        const { hostname, tenantId: named } = data as { hostname: string; tenantId: string };
        if (named !== tenantId) return;
        // The same spelling the request path caches under (lower case, no port, no final dot).
        this.directory.forget(normalizeHost(hostname, [hostname]) ?? hostname.toLowerCase());
      },
    };
    const subscriber = new EventSubscriber(connection, [subscription], (code, err) =>
      this.logger?.warn(LOG.tenantLookupDegraded, { code: `DOMAIN_EVENT_${code}`, err }),
    );
    this.listening = subscriber.start().then(
      () => {
        this.invalidation = subscriber;
        return true;
      },
      (err: unknown) => {
        this.logger?.warn(LOG.tenantLookupDegraded, { code: 'DOMAIN_EVENT_SUBSCRIBE_FAILED', err });
        subscriber.close().catch(() => undefined);
        this.listenRetryAt = performance.now() + DOMAIN_LISTEN_RETRY_MS;
        return false;
      },
    );
    void this.listening.finally(() => (this.listening = undefined));
  }

  /** Whether the domain-change listener is subscribed (waits for a start in progress); for tests. */
  async domainChangesReady(): Promise<boolean> {
    return this.invalidation !== undefined || ((await this.listening) ?? false);
  }

  /** One check at a time; true once the configured tenant is found. Missing once the database
   * answers: the startup failure, late (no fallback); the process exits 1. */
  private verify(): Promise<boolean> {
    this.verifying ??= this.tenantExists()
      .then(
        (exists) => {
          clearInterval(this.retry);
          if (!exists) this.fail();
          return (this.verified = exists);
        },
        () => false,
      )
      .finally(() => (this.verifying = undefined));
    return this.verifying;
  }

  private fail(): void {
    this.logger?.fatal(LOG.startupFailed, { err: new TenantConfigError() });
    process.exit(1);
  }

  /** 503 TENANT_UNAVAILABLE (Retry-After, quiet); a warn with the count at most once a minute. */
  private unavailable(): AppException {
    this.refused.count++;
    const now = performance.now();
    if (now - this.refused.at >= WARN_INTERVAL_MS) {
      const { count } = this.refused;
      this.logger?.warn(LOG.tenantLookupDegraded, { code: TENANT_UNAVAILABLE, count });
      this.refused = { at: now, count: 0 };
    }
    return new AppException(503, TENANT_UNAVAILABLE, undefined, {
      retryAfter: SINGLE_TENANT_RETRY_MS / 1000,
      quiet: true,
    });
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
  constructor(
    @Inject(TENANT_RESOLVER) private readonly resolver: TenantResolver,
    @InjectApiConfig() private readonly config: ApiConfig,
  ) {}

  use(
    req: IncomingMessage & { originalUrl?: string },
    _res: ServerResponse,
    next: (error?: unknown) => void,
  ): void {
    if (isProbe(req)) return next();
    if (isPublicBrandRoute(req)) {
      void this.handleBrand(req, next);
      return;
    }
    const surface = surfaceOf(req.originalUrl ?? req.url ?? '');
    const host = normalizeHost(req.headers.host, req.headersDistinct.host ?? []);
    const onPlatformHost = host !== undefined && host === this.config.platformHost;
    if (surface === undefined || (surface === 'platform') !== onPlatformHost) {
      return next(new AppException(404, API_ERROR_CODES.NOT_FOUND));
    }
    if (surface === 'platform') return next(); // tenant-free: no lookup, no tenantIdOf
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

  /** Brand routes: the tenant of a known Host, none otherwise (unknown, malformed or repeated
   * Host, PLATFORM_HOST: the resolver is not asked). Only TENANT_NOT_FOUND is absorbed; next()
   * runs exactly once. */
  private async handleBrand(req: IncomingMessage, next: (error?: unknown) => void): Promise<void> {
    try {
      const host = normalizeHost(req.headers.host, req.headersDistinct.host ?? []);
      if (host !== undefined && host !== this.config.platformHost) {
        const tenantId = await this.resolver.resolve(req);
        resolved.set(req, tenantId);
        bindRequestLogger(req, { tenantId });
      }
    } catch (error) {
      if (!(error instanceof AppException && error.code === API_ERROR_CODES.TENANT_NOT_FOUND)) {
        next(error);
        return;
      }
    }
    next();
  }
}

/** Provides TENANT_RESOLVER (the configured one, or `resolver` from tests) to the whole app and
 * applies TenantMiddleware to every route (it skips the probes itself). */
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
    consumer.apply(TenantMiddleware).forRoutes('{*path}');
  }
}
