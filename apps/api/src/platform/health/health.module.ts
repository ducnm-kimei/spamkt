// Probe routes, both public and tenant-free (they read no tenant data and have no permission):
//   GET /healthz  liveness: the process serves HTTP; touches no dependency.
//   GET /readyz   readiness: 200 {"status":"ok"} when Postgres answers `SELECT 1` as spa_app and
//                 withTenant's pool is not saturated (ping() of platform/db), Redis answers PING
//                 and tenant resolution is ready (TenantResolver.ready(), #104), each within
//                 READINESS_TIMEOUT_MS; otherwise a 503 problem (code NOT_READY) that names neither
//                 the dependency nor its error.
//
// Neither probe needs a tenant (TenantMiddleware skips both) nor an Origin (@SameOriginExempt). In NODE_ENV=development only, /readyz
// also resolves its request's tenant, waiting no longer than the (possibly cached) check, failures
// ignored, and returns it in X-Debug-Tenant-Id to check Host routing locally (S0-09).
//
// /readyz is for MONITORING ONLY (owner decision 2(a), 20/10): a burst of load that keeps requests
// waiting for the pool for 2 s answers 503, so it must never be used to take the instance out of
// rotation or restart it. Caddy and Compose health checks use /healthz.
//
// One check at a time (single-flight: concurrent requests share it) and its result is reused for
// READINESS_CACHE_MS, so a burst of /readyz costs one Postgres and one Redis connection. The
// Redis probe is one short-lived ioredis client (#62: AUTH with an optional ACL user, optional TLS,
// RESP2, so the wire exchange is AUTH + PING as before) with reconnects, offline queue, ready check
// and client-info commands off: one connection per check, no retries, no background work. The
// deadline and shutdown destroy its socket at once (no waiting for the server's FIN), and every
// path ends that way. Shutdown (onModuleDestroy, before Nest closes the HTTP server and the pool)
// refuses new checks, destroys the open client's socket, aborts an in-flight DB ping (closing its
// connection) and answers a waiting /readyz 503 at once. Errors are dropped, not logged: they may
// quote hosts or server messages. NOT_READY is an expected state: it is answered here (not by
// ProblemFilter, which logs 5xx as errors) and access-logged once at warn level.
import {
  Controller,
  Get,
  Header,
  Inject,
  Injectable,
  Module,
  type OnModuleDestroy,
  Req,
  Res,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiResponse, ApiTags, getSchemaPath } from '@nestjs/swagger';
import { PROBLEM_CONTENT_TYPE, type Problem } from '@spamkt/shared';
import type { Request, Response } from 'express';
import { Redis } from 'ioredis';
import { type ApiConfig, InjectApiConfig, redisOptions } from '../config/config.module.js';
import { ping } from '../db/index.js';
import { AppException, toProblem } from '../errors/problem.filter.js';
import { ProbeStatusDto, ProblemDto } from '../openapi/dto.js';
import { SameOriginExempt } from '../security/same-origin.guard.js';
import { DEBUG_TENANT_HEADER, TENANT_RESOLVER, type TenantResolver } from '../tenant/tenant.js';

/** Deadline of each probe (they run in parallel): below the 3 s timeout of the Compose/Caddy probes. */
export const READINESS_TIMEOUT_MS = 2_000;
/** How long a finished check answers /readyz without probing again. */
export const READINESS_CACHE_MS = 1_000;

/** `start()`'s value, or `fallback` once `ms` have passed or when it rejects (or throws). */
function within<T, F>(start: () => Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  // Started synchronously (an executor's throw rejects).
  const settled = new Promise<T>((resolve) => resolve(start())).catch(() => fallback);
  return Promise.race([settled, deadline]).finally(() => clearTimeout(timer));
}

/** Ends a probe client's connection at once. disconnect() alone half-closes the socket (FIN) and
 * waits up to disconnectTimeout for the server to close its side: a server that never does would
 * stretch the deadline and keep shutdown's event loop alive. The stream is unset before connecting. */
function teardown(client: Redis): void {
  client.disconnect();
  (client.stream as Redis['stream'] | undefined)?.destroy();
}

@Injectable()
export class ReadinessService implements OnModuleDestroy {
  private readonly open = new Set<Redis>();
  /** Aborted by onModuleDestroy: ends waiting /readyz calls and an in-flight DB ping. */
  private readonly shutdown = new AbortController();
  private inflight: Promise<boolean> | undefined;
  private last: { ready: boolean; at: number } | undefined;

  constructor(
    @InjectApiConfig() private readonly config: ApiConfig,
    @Inject(TENANT_RESOLVER) private readonly resolver: TenantResolver,
  ) {}

  /** The shared (single-flight, briefly cached) check; false once shutdown has begun. */
  async ready(): Promise<boolean> {
    const { signal } = this.shutdown;
    if (signal.aborted) return false;
    if (this.last && performance.now() - this.last.at < READINESS_CACHE_MS) return this.last.ready;
    // A check that rejects counts as not ready; either way the next call may start a new one.
    this.inflight ??= this.check()
      .catch(() => false)
      .then((ready) => {
        this.last = { ready, at: performance.now() };
        return ready;
      })
      .finally(() => (this.inflight = undefined));
    const check = this.inflight;
    // One abort listener per waiting call, removed when the call settles: nothing accumulates.
    return new Promise((resolve) => {
      const onAbort = () => resolve(false);
      signal.addEventListener('abort', onAbort, { once: true });
      void check.then(resolve).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  onModuleDestroy(): void {
    this.shutdown.abort();
    for (const client of this.open) teardown(client);
  }

  /** Every probe in parallel; true only if all succeed within the deadline. */
  private async check(): Promise<boolean> {
    const results = await Promise.all([
      within(
        () => ping(READINESS_TIMEOUT_MS, this.shutdown.signal).then(() => true),
        READINESS_TIMEOUT_MS,
        false,
      ),
      this.pingRedis(),
      within(() => this.resolver.ready?.() ?? Promise.resolve(true), READINESS_TIMEOUT_MS, false),
    ]);
    return results.every(Boolean);
  }

  /** AUTH (if configured) and PING on a fresh client that the deadline and shutdown disconnect,
   * and that is always disconnected afterwards. */
  private async pingRedis(): Promise<boolean> {
    if (this.shutdown.signal.aborted) return false;
    // AUTH is sent here, not by ioredis, which ignores (and console.warns) an AUTH error when the
    // server has no password: a password the server refuses keeps meaning "not ready".
    const { username, password, ...location } = redisOptions(this.config.redis);
    const client = new Redis({
      ...location,
      protocol: 2,
      lazyConnect: true,
      connectTimeout: READINESS_TIMEOUT_MS,
      commandTimeout: READINESS_TIMEOUT_MS,
      retryStrategy: () => null,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      enableReadyCheck: false,
      disableClientInfo: true,
      disconnectTimeout: 0, // teardown() destroys the socket; never wait for the server's FIN
    });
    client.on('error', () => undefined); // the awaited calls below reject instead
    this.open.add(client);
    const timer = setTimeout(() => teardown(client), READINESS_TIMEOUT_MS);
    try {
      await client.connect();
      if (password !== undefined) {
        await (username === undefined ? client.auth(password) : client.auth(username, password));
      }
      return (await client.ping()) === 'PONG';
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      teardown(client);
      this.open.delete(client);
    }
  }
}

@ApiTags('health')
@Controller()
@SameOriginExempt() // probes: no browser origin (GET/HEAD only today; explicit for any future method)
export class HealthController {
  constructor(
    private readonly readiness: ReadinessService,
    @InjectApiConfig() private readonly config: ApiConfig,
    @Inject(TENANT_RESOLVER) private readonly resolver: TenantResolver,
  ) {}

  @Get('healthz')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getHealthz', summary: 'Liveness: the process serves HTTP.' })
  @ApiOkResponse({ type: ProbeStatusDto, description: 'Alive.' })
  liveness(): ProbeStatusDto {
    return { status: 'ok' };
  }

  @Get('readyz')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getReadyz',
    summary: 'Readiness (monitoring only): Postgres and Redis answer.',
  })
  @ApiOkResponse({
    type: ProbeStatusDto,
    description: 'Ready.',
    headers: {
      [DEBUG_TENANT_HEADER]: {
        description: 'Development only: the tenant resolved from Host, when there is one.',
        schema: { type: 'string', format: 'uuid' },
      },
    },
  })
  @ApiResponse({
    status: 503,
    description: 'Not ready (code NOT_READY); names no dependency.',
    content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: getSchemaPath(ProblemDto) } } },
  })
  async readyz(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProbeStatusDto | Problem> {
    const check = this.readiness.ready();
    let tenantId: string | undefined;
    if (this.config.nodeEnv === 'development') {
      // Alongside the check, never waiting longer than it (cached or not); failures ignored.
      const after = check.then(
        () => new Promise<undefined>((done) => setImmediate(() => done(undefined))),
      );
      const debug = () => Promise.race([this.resolver.resolve(req), after]);
      tenantId = await within(debug, READINESS_TIMEOUT_MS, undefined);
    }
    const ready = await check;
    if (tenantId !== undefined) res.setHeader(DEBUG_TENANT_HEADER, tenantId);
    if (ready) return { status: 'ok' };
    res.status(503).type(PROBLEM_CONTENT_TYPE);
    return toProblem(new AppException(503, 'NOT_READY'), req);
  }
}

@Module({ controllers: [HealthController], providers: [ReadinessService] })
export class HealthModule {}
