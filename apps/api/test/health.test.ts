// Bootstrap (main() in app.module.ts) and entry (src/main.ts) tests come next, then the HTTP
// platform (request id, allowlist logging, problem responses) at the end of this file.
// HTTP test against a real Nest server listening on an ephemeral loopback port (no external calls).
// /healthz is a public, tenant-free liveness probe: it reads no tenant data and has no permission,
// so the four permission cases of definition-of-done §5 (in scope / 403 / 404 / other tenant) do not
// apply. They start with the first protected endpoint.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEventListeners, once } from 'node:events';
import { get as httpGet } from 'node:http';
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import 'reflect-metadata';
import {
  type ArgumentsHost,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Injectable,
  Logger,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  Param,
  Res,
  ParseIntPipe,
  type INestApplication,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Public } from '../src/platform/security/route-access.js';
import { API_PORT, createApp, main, STARTUP_CLOSE_TIMEOUT_MS } from '../src/app.module.js';
import type { Request, Response } from 'express';
import { Redis } from 'ioredis';
import {
  type ApiConfig,
  ConfigError,
  type Env,
  loadApiConfig,
  redisOptions,
} from '../src/platform/config/config.module.js';
import {
  closeDatabase,
  DbAccessError,
  LOOKUP_TENANT_SQL,
  openDatabase,
  ping,
  PING_APPLICATION_NAME,
  PING_SQL,
  poolMax,
  withTenant,
} from '../src/platform/db/index.js';
import { AppException, ProblemFilter, toProblem } from '../src/platform/errors/problem.filter.js';
import {
  READINESS_CACHE_MS,
  READINESS_TIMEOUT_MS,
  ReadinessService,
} from '../src/platform/health/health.module.js';
import {
  ConfiguredTenantResolver,
  READINESS_LOOKUP_HOST,
  type TenantResolver,
} from '../src/platform/tenant/tenant.js';
import { NestLogger } from '../src/platform/logger/http-logging.js';
import { createLogger, errorFields, LOG, type LogFields, UNMATCHED_ROUTE } from '@spamkt/logger';
import { REQUEST_ID_HEADER } from '@spamkt/shared';
import {
  answerClientQuery,
  failClientConstruction,
  failureOf,
  onFreshConnection,
  spyClientQueries,
  spyPoolCounts,
  spyPoolErrorListener,
} from './support/db.js';

// Explicit configuration: tests never depend on the ambient DB_* of the container.
const SECRET = 'sentinel-Secret-9f3b';
// The api also validates spa_platform's settings at startup (S1-03c).
const testEnv: Env = {
  NODE_ENV: 'test',
  DB_PASSWORD: SECRET,
  DB_PLATFORM_USER: 'spa_platform',
  DB_PLATFORM_PASSWORD: SECRET,
};
const PROBE_TENANT = randomUUID();
/** A ReadinessService outside Nest: with the configured tenant resolver, or `resolver`. */
const readinessOf = (
  config: ApiConfig,
  resolver: TenantResolver = new ConfiguredTenantResolver(config),
) => new ReadinessService(config, resolver);
const signals = ['SIGTERM', 'SIGINT'] as const;
const listenerCounts = () => signals.map((s) => process.listenerCount(s));

/** A pino destination collecting the JSON log lines. */
const capture = () => {
  const lines: string[] = [];
  const parsed = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { lines, parsed, write: (line: string) => void lines.push(line) };
};

const urlOf = (app: INestApplication) => {
  const { port } = app.getHttpServer().address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
};

describe('GET /healthz', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  const listenersBefore = listenerCounts();

  beforeAll(async () => {
    app = await createApp(loadApiConfig(testEnv), createLogger('silent'));
    await app.listen(0, '127.0.0.1');
    baseUrl = urlOf(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('returns 200 with exactly {"status":"ok"} as JSON', async () => {
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json\b/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(await res.text()).toBe('{"status":"ok"}');
  });

  it('answers HEAD as well (load balancer probes)', async () => {
    const res = await fetch(`${baseUrl}/healthz`, { method: 'HEAD' });
    expect(res.status).toBe(200);
  });

  it.each([
    ['POST', '/healthz'],
    ['GET', '/healthz/extra'],
    ['GET', '/api/healthz'],
    ['GET', '/'],
  ])('%s %s is not a route (404)', async (method, path) => {
    const res = await fetch(`${baseUrl}${path}`, { method });
    expect(res.status).toBe(404);
  });

  it('does not register process-wide signal listeners (main.ts does)', () => {
    expect(listenerCounts()).toEqual(listenersBefore);
  });
});

// Guards the decorator toolchain: without emitDecoratorMetadata, class-token constructor injection
// silently yields undefined and pipes lose parameter types (the same metadata @nestjs/swagger reads).
describe('decorator metadata', () => {
  @Injectable()
  class Greeter {
    greet(n: number) {
      return `hello ${n}`;
    }
  }

  @Controller('probe')
  @Public()
  class ProbeController {
    constructor(private readonly greeter: Greeter) {}

    @Get(':n')
    probe(@Param('n', ParseIntPipe) n: number) {
      return { msg: this.greeter.greet(n), type: typeof n };
    }
  }

  @Module({ controllers: [ProbeController], providers: [Greeter] })
  class ProbeModule {}

  let app: INestApplication;

  beforeAll(async () => {
    app = await NestFactory.create(ProbeModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  it('emits design:paramtypes for constructors and handlers', () => {
    expect(Reflect.getMetadata('design:paramtypes', ProbeController)).toEqual([Greeter]);
    expect(Reflect.getMetadata('design:paramtypes', ProbeController.prototype, 'probe')).toEqual([
      Number,
    ]);
  });

  it('injects a provider by class without @Inject and converts params by type', async () => {
    const res = await fetch(`${urlOf(app)}/probe/7`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ msg: 'hello 7', type: 'number' });
    expect((await fetch(`${urlOf(app)}/probe/x`)).status).toBe(400);
  });
});

const apiDir = fileURLToPath(new URL('..', import.meta.url));
/** Runs src/main.ts as the dev image does (without --watch), with only the given environment. */
const ENTRY_FLAGS = ['--conditions=@spamkt/source', '--import', '@swc-node/register/esm-register'];
// Deadline assertions under machine load (#211). This process runs the code under test, so when
// the machine is loaded it gets less CPU and every timer fires late, the deadline timer of the code
// under test included. A timer is late by about the longest single stall of the event loop, so
// `timed` reports `lag`: the largest overshoot one 10 ms probe tick saw (monitorEventLoopDelay
// records each full interval; its max minus the resolution), and an upper bound adds at most ONE
// such lag to its margin. It is not a sum of every tick's overshoot (which grows with the elapsed
// time and would let a wrong implementation pass): a deadline that is ignored, or waited for where
// the code must not wait, still misses by its whole margin.
const LAG_PROBE_MS = 10;
async function timed<T>(
  run: () => Promise<T>,
): Promise<{ value: T; elapsed: number; lag: number }> {
  const histogram = monitorEventLoopDelay({ resolution: LAG_PROBE_MS });
  histogram.enable();
  const started = performance.now();
  let value: T;
  try {
    value = await run();
  } finally {
    histogram.disable();
  }
  const elapsed = performance.now() - started;
  const stall = histogram.max / 1e6 - LAG_PROBE_MS;
  return { value, elapsed, lag: Number.isFinite(stall) ? Math.max(0, stall) : 0 };
}

// src/main.ts children compile the app with SWC at startup: a second idle, tens of seconds under
// machine load (#211). Their tests wait for the startup line or the child's exit (events, no fixed
// wait), bounded by ENTRY_TEST_MS only; what they assert (prompt exit, flushed lines) is unchanged.
const ENTRY_TEST_MS = 90_000;
/** Resolves once the child's output contains `marker`. Rejects if the child cannot start
 * ('error') or ends first: on 'close', once its stdio is drained, so the error carries all of
 * its output. */
function untilOutput(
  child: ReturnType<typeof spawn>,
  output: () => string,
  marker: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      child.stdout?.off('data', check);
      child.stderr?.off('data', check);
      child.off('close', closed);
      child.off('error', failed);
    };
    function check() {
      if (!output().includes(marker)) return;
      done();
      resolve();
    }
    function closed() {
      check(); // the last chunks may hold the marker
      done();
      reject(new Error(`exited before ${marker}: ${output().slice(-2_000)}`));
    }
    function failed(error: Error) {
      done();
      reject(new Error(`could not start: ${error.message}`));
    }
    // Registered after the caller's own data listeners, so output() already has the chunk.
    child.stdout?.on('data', check);
    child.stderr?.on('data', check);
    child.once('close', closed);
    child.once('error', failed);
    check();
  });
}

const runEntry = (env: Env) =>
  spawn(process.execPath, [...ENTRY_FLAGS, 'src/main.ts'], {
    cwd: apiDir,
    env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

describe('bootstrap: main()', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('importing app.module neither listens, writes nor registers signal handlers', async () => {
    const before = listenerCounts();
    const write = vi.spyOn(process.stdout, 'write');
    vi.resetModules();
    const mod = await import('../src/app.module.js');
    expect(typeof mod.main).toBe('function');
    expect(write).not.toHaveBeenCalled();
    expect(listenerCounts()).toEqual(before);
  });

  it('starts from an injected environment on an ephemeral port and installs shutdown hooks', async () => {
    const out = capture();
    const before = listenerCounts();
    const app = await main({ env: testEnv, port: 0, destination: out });
    try {
      expect(app).toBeDefined();
      const { port } = app?.getHttpServer().address() as AddressInfo;
      expect(listenerCounts()).toEqual(before.map((n) => n + 1));
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
      const listening = { service: 'api', level: 'info', msg: 'listening', port };
      expect(out.parsed().at(-1)).toMatchObject(listening);
      expect(out.lines.join('')).not.toContain(SECRET);
    } finally {
      await app?.close();
    }
    // Nest removes its signal listeners on close.
    expect(listenerCounts()).toEqual(before);
  });

  it('reports invalid configuration as one JSON line without values, then exits 1', async () => {
    const out = capture();
    const exit = vi.fn();
    const app = await main({
      env: {
        NODE_ENV: 'production',
        DB_HOST: 'db',
        DB_PORT: SECRET,
        DB_PASSWORD: SECRET,
        CRYPTO_MASTER_KEY: SECRET,
        CRYPTO_MASTER_KEY_VERSION: '1',
        REDIS_HOST: 'cache',
        PLATFORM_HOST: 'admin.spa-co.shop',
        TENANT_ROOT_DOMAIN: 'spa-co.shop',
      },
      port: 0,
      destination: out,
      exit,
    });
    expect(app).toBeUndefined();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(out.lines).toHaveLength(1);
    const line = out.lines[0] ?? '';
    expect(JSON.parse(line)).toMatchObject({
      service: 'api',
      level: 'fatal',
      msg: 'startup failed',
      variables: ['DB_NAME', 'AUTH_JWT_SECRET_FILE', 'DB_PORT', 'CRYPTO_MASTER_KEY'], // names only
      // The ConfigError's fixed reasons (README promises a readable cause), never a value.
      reasons: { CRYPTO_MASTER_KEY: 'production accepts only CRYPTO_MASTER_KEY_FILE' },
      err: { errorType: 'ConfigError' },
    });
    expect(line).not.toContain(SECRET);
  });

  it('logs a failed startup even with LOG_LEVEL=silent', async () => {
    const out = capture();
    const exit = vi.fn();
    await main({
      env: { ...testEnv, LOG_LEVEL: 'silent' },
      port: 0,
      destination: out,
      exit,
      build: () => Promise.reject(new Error(`no db at ${PHONE}`)),
    });
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(out.parsed()).toMatchObject([{ level: 'fatal', msg: 'startup failed' }]);
  });

  it('logs a failed NestFactory.create as fatal, by type only (no stack)', async () => {
    const out = capture();
    const exit = vi.fn();
    await main({
      env: testEnv,
      port: 0,
      destination: out,
      exit,
      build: (config, logger) => createApp(config, logger, [BrokenModule]),
    });
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(out.parsed().filter((l) => l.level !== 'info')).toMatchObject([
      { level: 'error', msg: 'nest.exception', context: 'ExceptionHandler' },
      { level: 'fatal', msg: 'startup failed', err: { errorType: 'Error' } },
    ]);
    checked(out.lines); // no stack key, no frame text
    expect(out.lines.join('')).not.toMatch(new RegExp(`${PHONE}|broken provider`));
  });

  it('exits 1 within the close timeout when a built app fails to start and never closes', async () => {
    const blocker = createServer().listen(0); // unspecified address, as main() binds
    await once(blocker, 'listening');
    let built: NestExpressApplication | undefined;
    const exit = vi.fn();
    try {
      const { elapsed, lag } = await timed(() =>
        main({
          env: testEnv,
          port: (blocker.address() as AddressInfo).port, // taken: listen() fails after the app exists
          destination: capture(),
          exit,
          build: async (config, logger) => {
            built = await createApp(config, logger);
            vi.spyOn(built, 'close').mockReturnValue(new Promise(() => undefined)); // hangs
            return built;
          },
        }),
      );
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(elapsed).toBeLessThan(STARTUP_CLOSE_TIMEOUT_MS + 1_000 + lag);
    } finally {
      vi.restoreAllMocks();
      await built?.close();
      blocker.close();
    }
  });
});

// src/main.ts always starts the server on the fixed API_PORT (3000), so these tests own that port
// in the test container; nothing else listens on it there.
describe('entry: src/main.ts', () => {
  it(
    'exits 1 promptly on invalid configuration, without echoing values',
    async () => {
      const child = runEntry({ NODE_ENV: 'production', DB_PASSWORD: SECRET });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      const [code] = (await once(child, 'exit')) as [number | null];
      expect(code).toBe(1);
      // Written synchronously, so the line survives the immediate process.exit(1).
      expect(JSON.parse(stdout)).toMatchObject({ level: 'fatal', msg: 'startup failed' });
      expect(stdout).toContain(
        '"variables":["DB_HOST","DB_NAME","CRYPTO_MASTER_KEY_VERSION","CRYPTO_MASTER_KEY_FILE","REDIS_HOST","PLATFORM_HOST","TENANT_ROOT_DOMAIN","AUTH_JWT_SECRET_FILE"]',
      );
      expect(stdout).not.toContain(SECRET);
    },
    ENTRY_TEST_MS,
  );

  it.each(signals)(
    'serves /healthz on API_PORT and exits promptly on %s',
    async (signal) => {
      const child = runEntry(testEnv);
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
      const exited = once(child, 'exit');
      const url = `http://127.0.0.1:${API_PORT}/healthz`;
      try {
        await untilOutput(child, () => output, '"msg":"listening"');
        expect((await fetch(url)).status).toBe(200);
        const started = Date.now();
        child.kill(signal);
        const [code, by] = (await exited) as [number | null, NodeJS.Signals | null];
        // Nest closes the server, then re-raises the signal to terminate the process.
        expect({ code, by }).toEqual({ code: null, by: signal });
        expect(Date.now() - started).toBeLessThan(5_000);
        await expect(fetch(url)).rejects.toThrow();
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    },
    ENTRY_TEST_MS,
  );

  // The ~2 MB of lines before the marker cannot leave through the async stdout pipe before the
  // signal lands: only a flush after every hook writes it out. The DB lifecycle hook (pool end) is
  // in the root module; the global logger module's flush must still run after it.
  const flood = `(logger) => {
    for (let i = 0; i < 20_000; i++) logger.info('nest.log', { context: 'Filler', count: i });
    logger.info('nest.log', { context: 'HookRan' });
  }`;
  it.each([
    [
      'a probe module',
      `const probe = (logger) => ({
        module: class ShutdownProbe {},
        providers: [{ provide: 'P', useValue: { onApplicationShutdown: () => flood(logger) } }],
      });
      await main({ port: 0, build: (config, logger) => createApp(config, logger, [probe(logger)]) });`,
    ],
    [
      'the DB lifecycle (pool end)',
      `const end = DatabaseLifecycle.prototype.onApplicationShutdown;
      DatabaseLifecycle.prototype.onApplicationShutdown = async function () {
        await end.call(this);
        flood(this.logger);
      };
      await main({ port: 0 });`,
    ],
  ])(
    'writes out a line logged in the shutdown hook of %s before SIGTERM ends it',
    async (_, body) => {
      const script = `
      import { createApp, main } from './src/app.module.js';
      import { DatabaseLifecycle } from './src/platform/db/index.js';
      const flood = ${flood};
      ${body}`;
      const env = { PATH: process.env.PATH, ...testEnv };
      const child = spawn(process.execPath, [...ENTRY_FLAGS, '--input-type=module', '-e', script], {
        cwd: apiDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      try {
        await untilOutput(child, () => stdout, '"msg":"listening"');
        const closed = once(child, 'close'); // after the last stdout chunk
        child.kill('SIGTERM');
        expect((await closed)[1]).toBe('SIGTERM');
        expect(stdout).toContain('"context":"HookRan"');
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    },
    ENTRY_TEST_MS,
  );
});

// ---------------------------------------------------------------------------------------------
// HTTP platform: request correlation, allowlist JSON logs and RFC 9457 problem responses.
// createApp() with probe routes (test-only, no tenant data); logs captured from the pino stream.
const PHONE = '0901234567';
const TOKEN = 'bk7Qz2xLm9Pw4Rt8Yv3Nc6Hd'; // a booking-link-like token
const SQL =
  'duplicate key value violates unique constraint "customers_pkey" SELECT * FROM customers';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** A fixed UUID per name: request ids sent as X-Request-Id (only UUIDs are accepted). */
const rids = new Map<string, string>();
const rid = (name: string): string => rids.get(name) ?? (rids.set(name, randomUUID()), rid(name));
/** Every key a log line may have (@spamkt/logger), plus pino's own. */
const LINE_KEYS = new Set([
  ...['level', 'time', 'msg', 'service', 'droppedFields'],
  ...['requestId', 'tenantId', 'userId', 'route', 'method', 'statusCode', 'durationMs', 'code'],
  ...['context', 'event', 'port', 'count', 'variables', 'reasons', 'err'],
]);
const ERR_KEYS = new Set(['errorType', 'code', 'causes']);
/** A stack or any frame of one (`at f (/app/f.js:1:1)`, `node:internal/...`): never logged. */
const STACK_TEXT = /"stack"|\bat [\w$.<>]+ \(|\.[cm]?[jt]s:\d+:\d+|node:internal/;
/** Asserts the allowlist shape of every captured line; returns them parsed. */
const checked = (lines: string[]) =>
  lines.map((text) => {
    const line = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(line).filter((k) => !LINE_KEYS.has(k))).toEqual([]);
    expect(Object.values(LOG)).toContain(line.msg);
    const err = (line.err ?? {}) as Record<string, unknown>;
    expect(Object.keys(err).filter((k) => !ERR_KEYS.has(k))).toEqual([]);
    expect(text).not.toMatch(STACK_TEXT);
    return line;
  });

@Controller('probe')
@Public()
class ProbeController {
  private readonly log = new Logger('ProbeController');

  @Get('log')
  logged() {
    this.log.log(`handler ran for ${PHONE}`);
    this.log.log({ user: { password: SECRET, phone: PHONE, profile: { apiKey: SECRET } } });
    this.log.warn({ headers: { authorization: `Bearer ${SECRET}`, cookie: `sid=${SECRET}` } });
    return { ok: true };
  }

  @Get('int/:n')
  int(@Param('n', ParseIntPipe) n: number) {
    return { n };
  }

  @Get('customers/by-phone/:phone')
  byPhone(@Param('phone') phone: string) {
    throw new Error(`lookup failed for ${phone}`, { cause: new Error(`retry ${phone} later`) });
  }

  @Get('forbidden')
  forbidden() {
    throw new ForbiddenException(`internal reason ${SECRET}`);
  }

  @Get('conflict')
  conflict() {
    throw new AppException(409, 'SLOT_TAKEN', 'Khung giờ này vừa có người đặt.');
  }

  @Get('foreign-coded')
  foreignCoded() {
    // Not the app's AppException: a code/detail in any other HttpException never reaches the client.
    throw new ConflictException({ code: 'SLOT_TAKEN', detail: `taken by ${PHONE}` });
  }

  @Get('revoked')
  revoked() {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    throw revocable.proxy; // `instanceof` on it throws
  }

  @Get('throwing-getter')
  throwingGetter() {
    throw Object.defineProperty({}, 'status', {
      enumerable: true,
      get() {
        throw new Error(`getter ${PHONE}`);
      },
    });
  }

  @Get('mw/:kind')
  middlewareTarget() {
    return { ok: true }; // never reached: the middleware below fails first
  }

  @Get('coded-500')
  coded500() {
    throw new AppException(500, 'PROBE_FAILED', `oops ${SECRET}`);
  }

  @Get('boom')
  boom() {
    throw new Error(`boom ${SECRET}`);
  }

  @Get('s3')
  s3() {
    // A downstream SDK failure carrying a 4xx status: a server error, not the client's.
    throw Object.assign(new Error(`AccessDenied for ${PHONE}`), { status: 403, statusCode: 403 });
  }

  @Get('partial')
  partial(@Res() res: Response) {
    res.status(200).write('partial'); // headers sent: the failure cannot become a problem
    throw new Error(`mid-stream ${PHONE}`);
  }

  @Get('http-error')
  httpError() {
    // http-errors' createError(404) from server code: `expose` alone does not make it the client's.
    throw Object.assign(new Error('Not Found'), { status: 404, statusCode: 404, expose: true });
  }

  @Get('slow')
  async slow() {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { ok: true };
  }

  @Get('db-closed')
  dbClosed() {
    throw new DbAccessError('DB_CLOSED');
  }

  @Get('tx-aborted')
  txAborted() {
    throw new DbAccessError('TX_ABORTED');
  }

  @Get('plain-object')
  plainObject() {
    // An SDK-style thrown non-Error: only its type may reach the log.
    throw { message: 'plain', config: { headers: { authorization: `Bearer ${SECRET}` } } };
  }

  @Get('sql')
  async sql() {
    await Promise.resolve();
    throw Object.assign(new Error(SQL), { code: '23505', detail: `Key (phone)=(${PHONE})` });
  }
}

/** An upstream (S3/HTTP client) 403 with its own code/detail, as an SDK or axios would throw it. */
const upstream403 = () =>
  Object.assign(new Error(`AccessDenied for ${PHONE}`), {
    status: 403,
    response: { status: 403, data: { code: 'ACCESS_DENIED', detail: `bucket of ${PHONE}` } },
  });

@Module({ controllers: [ProbeController] })
class ProbeModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    type Next = (error: unknown) => void;
    // Middleware errors reach Express' error handler, then Nest's mapException, then the filter.
    consumer
      .apply((_q: Request, _s: Response, next: Next) => next(upstream403()))
      .forRoutes('probe/mw/raw');
    const wrapped = () => new ForbiddenException(upstream403().response.data);
    consumer
      .apply((_q: Request, _s: Response, next: Next) => next(wrapped()))
      .forRoutes('probe/mw/http');
  }
}

@Injectable()
class BrokenProvider {
  constructor() {
    throw new Error(`broken provider ${PHONE}`);
  }
}

@Module({ providers: [BrokenProvider] })
class BrokenModule {}

// The logger's own leak table is in packages/logger; these are the Nest adapter's paths into it.
describe('NestLogger: no leak through Nest/application Logger calls', () => {
  const cyclic: Record<string, unknown> = { password: SECRET };
  for (let i = 0; i < 12; i++) cyclic[`r${i}`] = cyclic;
  const drizzleLike = new Error(`Failed query: select $1\nparams: lan@spa.vn,${PHONE}`);
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  const LEAK = new RegExp(`${PHONE}|${SECRET}|lan@spa\\.vn|params|Failed query`, 'i');

  it.each<[string, (nest: NestLogger) => void]>([
    ['error(err.message, err.stack)', (n) => n.error(drizzleLike.message, drizzleLike.stack)],
    ['text with context', (n) => n.warn(`retry ${PHONE} for lan@spa.vn`, 'Zalo')],
    ['object message', (n) => n.log({ user: { phone: PHONE, password: SECRET } })],
    ['%j-style args', (n) => n.log('to %j', { phone: PHONE, id: 1n }, 'CustomerService')],
    ['cyclic param', (n) => n.error('x', cyclic, 'CustomerService')],
    ['revoked Proxy', (n) => n.error(revocable.proxy)],
  ])('%s: no sentinel reaches the log, nothing throws', (_name, call) => {
    const own = capture();
    expect(() => call(new NestLogger(createLogger('trace', own)))).not.toThrow();
    expect(own.lines).toHaveLength(1);
    expect(own.lines.join('')).not.toMatch(LEAK);
    checked(own.lines);
  });
});

describe('HTTP platform', () => {
  const config = loadApiConfig({ ...testEnv, LOG_LEVEL: 'DEBUG' });
  const out = capture();
  let app: NestExpressApplication;
  let baseUrl: string;

  beforeAll(async () => {
    // Probe routes are tenant routes (S0-09): a fixed resolver stands in for Host routing.
    app = await createApp(config, createLogger(config.logLevel, out), [ProbeModule], {
      tenantResolver: { resolve: async () => PROBE_TENANT },
    });
    await app.listen(0, '127.0.0.1');
    baseUrl = urlOf(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    out.lines.length = 0;
  });

  afterEach(() => {
    checked(out.lines);
    expect(out.lines.join('')).not.toMatch(new RegExp(`${PHONE}|${SECRET}|${TOKEN}`));
  });

  /** The log lines of one request. */
  const linesOf = (requestId: string) => out.parsed().filter((l) => l.requestId === requestId);
  const accessLine = (requestId: string) =>
    linesOf(requestId).find((l) => l.msg === 'request completed');

  describe('request id', () => {
    it('generates a UUID, echoes it and binds it to every log line of the request', async () => {
      const res = await fetch(`${baseUrl}/probe/log`);
      const id = res.headers.get(REQUEST_ID_HEADER) ?? '';
      expect(id).toMatch(UUID);
      expect(linesOf(id).filter((l) => l.context === 'ProbeController')).toMatchObject([
        { level: 'info', msg: 'nest.log' },
        { level: 'info', msg: 'nest.log', err: { errorType: 'Object' } },
        { level: 'warn', msg: 'nest.log', err: { errorType: 'Object' } },
      ]);
      expect(accessLine(id)).toMatchObject({
        ...{ level: 'info', service: 'api', method: 'GET', route: '/probe/log' },
        ...{ statusCode: 200, durationMs: expect.any(Number) },
      });
    });

    it.each([
      ['v4', randomUUID()],
      ['v7, upper case', '0190F3E2-7A1B-7C3D-8E4F-123456789ABC'],
    ])('keeps an incoming UUID (%s) intact in every line', async (_name, id) => {
      const res = await fetch(`${baseUrl}/probe/log`, { headers: { 'X-Request-Id': id } });
      expect(res.headers.get(REQUEST_ID_HEADER)).toBe(id);
      expect(linesOf(id)).toHaveLength(4); // three handler lines and the access line
    });

    it.each([
      ['free text', 'abc-1.2:3_x'],
      ['a phone', PHONE],
      ['ULID', '01ARZ3NDEKTSV4RRFFQ69G5FAV'],
      ['W3C trace id', '4bf92f3577b34da6a3ce929d0e0e4736'],
      ['dashless UUID', '0190f3e27a1b7c3d8e4f123456789abc'],
      ['spaces', 'a b'],
      ['too long', 'x'.repeat(129)],
      ['injection', 'abc\\"}{"level":"fatal'],
      ['several values', 'a, b'],
    ])('replaces a non-UUID id (%s) with a fresh one, echoed and logged', async (_name, value) => {
      const res = await fetch(`${baseUrl}/probe/log`, { headers: { 'X-Request-Id': value } });
      const id = res.headers.get(REQUEST_ID_HEADER) ?? '';
      expect(id).toMatch(UUID);
      expect(linesOf(id)).toHaveLength(4);
      expect(out.lines.join('')).not.toContain(value);
    });

    it('replaces a repeated header', async () => {
      const headers = new Headers([
        ['X-Request-Id', 'one'],
        ['X-Request-Id', 'two'],
      ]);
      const res = await fetch(`${baseUrl}/healthz`, { headers });
      expect(res.headers.get(REQUEST_ID_HEADER)).toMatch(UUID);
    });
  });

  describe('access lines', () => {
    it('writes JSON lines only, without headers, query values or bodies', async () => {
      const headers = { Authorization: `Bearer ${SECRET}`, Cookie: `sid=${SECRET}`, 'X-Body': 'x' };
      await fetch(`${baseUrl}/probe/int/1?phone=${PHONE}&token=${SECRET}`, { headers });
      const body = JSON.stringify({ password: SECRET, phone: PHONE });
      const json = { 'Content-Type': 'application/json' };
      await fetch(`${baseUrl}/healthz`, { method: 'POST', body, headers: json });
      expect(out.lines.length).toBe(2);
      expect(out.lines.join('')).not.toMatch(/Bearer|sid=|x-body|"query"|"headers"/i);
    });

    it('logs route patterns, never raw paths; unmatched requests are UNMATCHED_ROUTE', async () => {
      const headers = { 'X-Request-Id': rid('req-path') };
      await fetch(`${baseUrl}/probe/customers/by-phone/${PHONE}`, { headers });
      await fetch(`${baseUrl}/book/${TOKEN}?x=1`, { headers: { 'X-Request-Id': rid('req-book') } });
      expect(accessLine(rid('req-path'))).toMatchObject({
        route: '/probe/customers/by-phone/:phone',
      });
      expect(accessLine(rid('req-book'))).toMatchObject({
        route: UNMATCHED_ROUTE,
        statusCode: 404,
      });
    });

    it('logs failed /healthz requests, not successful ones', async () => {
      await fetch(`${baseUrl}/healthz`, { headers: { 'X-Request-Id': rid('hz-ok') } });
      await fetch(`${baseUrl}/healthz`, {
        method: 'POST',
        headers: { 'X-Request-Id': rid('hz-404') },
      });
      expect(accessLine(rid('hz-ok'))).toBeUndefined();
      expect(accessLine(rid('hz-404'))).toMatchObject({ level: 'warn', route: UNMATCHED_ROUTE });
    });

    it('never serializes a logged config (an undeclared field)', () => {
      const own = capture();
      const logger = createLogger('info', own);
      logger.info(LOG.listening, { config } as LogFields);
      logger.info(LOG.listening, { db: { ...config.database } } as LogFields);
      expect(checked(own.lines)).toMatchObject([{ droppedFields: 1 }, { droppedFields: 1 }]);
      expect(own.lines.join('')).not.toContain(SECRET);
    });

    it('logs a request the client aborted as warn with event request.aborted', async () => {
      const controller = new AbortController();
      const pending = fetch(`${baseUrl}/probe/slow`, {
        signal: controller.signal,
        headers: { 'X-Request-Id': rid('req-abort') },
      });
      setTimeout(() => controller.abort(), 50);
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(accessLine(rid('req-abort'))).toBeDefined(), {
        timeout: 2_000,
      });
      expect(accessLine(rid('req-abort'))).toMatchObject({
        level: 'warn',
        event: 'request.aborted',
      });
    });

    it('logs a response the server cut off after its headers as error 500 request.failed', async () => {
      const headers = { 'X-Request-Id': rid('req-partial') };
      const read = fetch(`${baseUrl}/probe/partial`, { headers }).then((res) => res.text());
      await expect(read).rejects.toThrow(); // the server cut the response off
      await vi.waitFor(() => expect(accessLine(rid('req-partial'))).toBeDefined());
      expect(accessLine(rid('req-partial'))).toMatchObject({
        ...{ level: 'error', statusCode: 500, event: 'request.failed', route: '/probe/partial' },
      });
    });
  });

  describe('Nest logger', () => {
    it.each([
      ['log', ['a'], { level: 'info', msg: 'nest.log' }],
      ['log', ['a', 'CustomerService'], { msg: 'nest.log', context: 'CustomerService' }],
      ['log', ['a', 'b-1'], { msg: 'nest.log', droppedFields: 1 }], // not a context: dropped
      // A trailing argument that is not a class-name context may be a username: dropped.
      ['warn', ['login failed', 'nguyenthilan'], { msg: 'nest.log', droppedFields: 1 }],
      ['warn', ['login failed', 'NguyenVanA'], { msg: 'nest.log', droppedFields: 1 }],
      ['warn', ['login failed', 'Service'], { droppedFields: 1 }], // no class-name prefix
      ['error', ['bad token', 'bkQzxLmPwRtYvNcHd'], { droppedFields: 1 }],
      ['log', ['a', 42, 'CustomerService'], { context: 'CustomerService' }],
      ['log', ['a', { id: 7 }], { err: { errorType: 'Object' } }],
      ['error', ['upload failed', new TypeError('x')], { err: { errorType: 'TypeError' } }],
      ['error', [new Error('boom')], { level: 'error', err: { errorType: 'Error' } }],
      // A stack string is text: dropped (checked() asserts no frame reaches the line).
      ['error', ['a', 'Error: x\n    at f (/app/f.js:1:1)'], { msg: 'nest.log', droppedFields: 1 }],
      ['error', ['a', undefined, 'CustomerService'], { context: 'CustomerService' }],
      ['verbose', ['a', 'CustomerService'], { level: 'trace', context: 'CustomerService' }],
      // Short digit parts are kept; the logger's digit and length limits still apply.
      ['log', ['a', 'S3UploadService'], { context: 'S3UploadService' }],
      ['log', ['a', 'Oauth2Controller'], { context: 'Oauth2Controller' }],
      ['log', ['a', 'Lan0901234Service'], { droppedFields: 1 }], // > 4 digits
      ['log', ['a', `${'A'.repeat(34)}Service`], { droppedFields: 1 }], // 41 characters
    ] as const)(
      'NestLogger.%s(%j): level, context and error fields only',
      (level, args, expected) => {
        const own = capture();
        const [message, ...rest] = args as readonly unknown[];
        new NestLogger(createLogger('trace', own))[level](message, ...rest);
        expect(checked(own.lines)).toMatchObject([expected]);
        if (!('err' in expected)) expect(checked(own.lines)[0]).not.toHaveProperty('err');
      },
    );

    it('keeps every context the logger accepts, and only those (both directions)', () => {
      const names = ['S3UploadService', 'Oauth2Controller', `${'A'.repeat(33)}Service`];
      const rejected = [`${'A'.repeat(34)}Service`, 'A12345Service', 'Lan0901234Service'];
      for (const name of [...names, ...rejected]) {
        const own = capture();
        new NestLogger(createLogger('info', own)).log('a', name);
        createLogger('info', own).info(LOG.nestLog, { context: name });
        const [viaNest, direct] = checked(own.lines);
        expect(viaNest?.context, name).toBe(direct?.context);
        expect(direct?.context, name).toBe(names.includes(name) ? name : undefined);
      }
    });

    it("keeps Logger('CustomerService'); a context-less Logger's username argument is dropped", () => {
      new Logger('CustomerService').warn('login failed for', 'NguyenVanA');
      new Logger().warn('login failed', 'NguyenVanA');
      expect(checked(out.lines)).toMatchObject([
        { level: 'warn', msg: 'nest.log', context: 'CustomerService' },
        { level: 'warn', msg: 'nest.log', droppedFields: 1 },
      ]);
      expect(out.lines.join('')).not.toContain('NguyenVanA');
    });

    it("maps Nest's own lines by context; bootstrap chatter is debug, warnings stay", () => {
      const own = capture();
      const nest = new NestLogger(createLogger('info', own));
      nest.log('Mapped {/healthz, GET} route', 'RouterExplorer');
      nest.warn('something odd', 'RouterExplorer');
      nest.error('bootstrap failed', undefined, 'ExceptionHandler');
      nest.error('unhandled', new Error('x'), 'ExceptionsHandler'); // BaseExceptionFilter
      nest.log('Nest application successfully started', 'NestApplication');
      nest.log('x', 'constructor'); // not a declared context: plain nest.log, context dropped
      expect(checked(own.lines).map((l) => [l.level, l.msg])).toEqual([
        ['warn', 'nest.bootstrap'],
        ['error', 'nest.exception'],
        ['error', 'nest.exception'],
        ['info', 'nest.started'],
        ['info', 'nest.log'],
      ]);
    });
  });

  describe('database errors', () => {
    const terminateIdleClient = async (db: typeof import('../src/platform/db/index.js')) => {
      const pid = await db.withTenant(randomUUID(), async (tx) => {
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        return rows[0]?.pid;
      });
      // The connection is idle in the pool now; ending its backend makes pg emit 'error'.
      await onFreshConnection((query) => query('SELECT pg_terminate_backend($1)', [pid]));
    };

    it('keeps an error as type, stable code and cause types/codes, never a stack', async () => {
      // A fresh module with the real DB_* of the container: the app's own pool (testEnv's wrong
      // password) stays untouched for the other tests.
      vi.resetModules();
      const db = await import('../src/platform/db/index.js');
      const failure: unknown = await db
        .withTenant(randomUUID(), (tx) =>
          tx.execute(sql`SELECT ${'lan@spa.vn'}::text, ${PHONE}::text, 1 / 0`),
        )
        .catch((error: unknown) => error)
        .finally(db.closeDatabase);
      expect(String((failure as Error).message)).toContain('params: lan@spa.vn'); // as Drizzle 0.45
      const fields = errorFields(failure);
      expect(fields).toMatchObject({
        errorType: 'DrizzleQueryError',
        causes: [{ errorType: 'DatabaseError', code: '22012' }],
      });
      expect(fields).not.toHaveProperty('stack');
      expect(JSON.stringify(fields)).not.toMatch(STACK_TEXT);
      expect(JSON.stringify(fields)).not.toMatch(new RegExp(`lan@spa|${PHONE}|division|SELECT`));
      let deep: unknown = 'root';
      for (let i = 0; i < 10; i++) deep = new Error(`level ${i}`, { cause: deep });
      expect(errorFields(deep).causes).toHaveLength(4);
    });

    it('logs an idle database client error through the shared logger, SQLSTATE only', async () => {
      vi.resetModules();
      const db = await import('../src/platform/db/index.js');
      const own = capture();
      db.openDatabase(createLogger('info', own));
      try {
        await terminateIdleClient(db);
        await vi.waitFor(() => expect(own.parsed()).toHaveLength(1), { timeout: 5_000 });
        expect(own.parsed()[0]).toMatchObject({
          ...{ level: 'error', service: 'api', msg: 'idle database client error' },
          code: '57P01',
        });
        expect(Object.keys(own.parsed()[0] ?? {}).sort()).toEqual(
          ['code', 'level', 'msg', 'service', 'time'].sort(),
        );
      } finally {
        await db.closeDatabase();
      }
    });

    it('logs a codeless pool error without a code field (nothing dropped)', async () => {
      vi.resetModules();
      const pool = spyPoolErrorListener();
      const db = await import('../src/platform/db/index.js');
      const own = capture();
      db.openDatabase(createLogger('info', own));
      try {
        await db.withTenant(randomUUID(), async () => undefined); // creates the pool
        pool.listener()?.(new Error('Connection terminated unexpectedly'));
        expect(own.parsed()).toEqual([expect.objectContaining({ msg: LOG.dbIdleError })]);
        expect(own.parsed()[0]).not.toHaveProperty('code');
        expect(own.parsed()[0]).not.toHaveProperty('droppedFields');
      } finally {
        pool.restore();
        await db.closeDatabase();
      }
    });

    it('without an app logger (closeDatabase forgets it), a pool error goes to stderr', async () => {
      vi.resetModules();
      const db = await import('../src/platform/db/index.js');
      const own = capture();
      db.openDatabase(createLogger('info', own));
      await db.closeDatabase();
      db.openDatabase();
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await terminateIdleClient(db);
        const written = () => stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
        await vi.waitFor(() => expect(written()).toContain('idle database client error'), {
          timeout: 5_000,
        });
        expect(written()).toContain('"code":"57P01"');
        expect(own.lines).toEqual([]);
      } finally {
        stderr.mockRestore();
        await db.closeDatabase();
      }
    });
  });

  describe('problem responses', () => {
    const problemOf = async (path: string, init?: RequestInit) => {
      const res = await fetch(`${baseUrl}${path}`, init);
      expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json\b/);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      expect(text).not.toMatch(
        /\bat \S+:\d+|SELECT|constraint|Error:|Cannot GET|Validation failed/,
      );
      return { res, body: JSON.parse(text) as Record<string, unknown> };
    };

    it.each([
      ['/api/nope?x=1', 404, 'NOT_FOUND', 'Not Found', '/:unmatched'],
      [`/${PHONE}`, 404, 'NOT_FOUND', 'Not Found', '/:unmatched'],
      ['/lan@spa.vn', 404, 'NOT_FOUND', 'Not Found', '/:unmatched'],
      [`/customers/by-phone/${PHONE}`, 404, 'NOT_FOUND', 'Not Found', '/:unmatched'],
      [`/healthz/${PHONE}`, 404, 'NOT_FOUND', 'Not Found', '/:unmatched'],
      ['/probe/db-closed', 503, 'SERVICE_UNAVAILABLE', 'Service Unavailable', '/probe/db-closed'],
      ['/probe/tx-aborted', 500, 'INTERNAL_ERROR', 'Internal Server Error', '/probe/tx-aborted'],
      [
        '/probe/plain-object',
        500,
        'INTERNAL_ERROR',
        'Internal Server Error',
        '/probe/plain-object',
      ],
      ['/probe/int/x', 400, 'BAD_REQUEST', 'Bad Request', '/probe/int/:n'],
      ['/probe/forbidden', 403, 'FORBIDDEN', 'Forbidden', '/probe/forbidden'],
      ['/probe/boom', 500, 'INTERNAL_ERROR', 'Internal Server Error', '/probe/boom'],
      ['/probe/sql', 500, 'INTERNAL_ERROR', 'Internal Server Error', '/probe/sql'],
      ['/probe/s3', 500, 'INTERNAL_ERROR', 'Internal Server Error', '/probe/s3'],
      ['/probe/http-error', 500, 'INTERNAL_ERROR', 'Internal Server Error', '/probe/http-error'],
      ['/probe/coded-500', 500, 'PROBE_FAILED', 'Internal Server Error', '/probe/coded-500'],
      ['/probe/foreign-coded', 409, 'CONFLICT', 'Conflict', '/probe/foreign-coded'],
      ['/probe/revoked', 500, 'INTERNAL_ERROR', 'Internal Server Error', '/probe/revoked'],
      [
        '/probe/throwing-getter',
        500,
        'INTERNAL_ERROR',
        'Internal Server Error',
        '/probe/throwing-getter',
      ],
    ])('%s → %i %s', async (path, status, code, title, instance) => {
      const { res, body } = await problemOf(path, { headers: { 'X-Request-Id': rid('req-42') } });
      expect(res.status).toBe(status);
      expect(res.headers.get(REQUEST_ID_HEADER)).toBe(rid('req-42'));
      const problem = {
        type: 'about:blank',
        title,
        status,
        code,
        instance,
        requestId: rid('req-42'),
      };
      expect(body).toEqual(problem);
    });

    it('keeps an explicit business code and its client-facing detail', async () => {
      const { res, body } = await problemOf('/probe/conflict');
      expect(res.status).toBe(409);
      expect(body).toMatchObject({ code: 'SLOT_TAKEN', detail: 'Khung giờ này vừa có người đặt.' });
      expect(body.requestId).toBe(res.headers.get(REQUEST_ID_HEADER));
    });

    it.each([
      ['raw', 500, 'INTERNAL_ERROR'],
      ['http', 403, 'FORBIDDEN'],
    ])(
      'an upstream 403 from a middleware (%s) sends no upstream code/detail',
      async (kind, st, code) => {
        const headers = { 'X-Request-Id': rid(`req-mw-${kind}`) };
        const { res, body } = await problemOf(`/probe/mw/${kind}`, { headers });
        expect(res.status).toBe(st);
        expect(body).toMatchObject({ status: st, code });
        expect(body).not.toHaveProperty('detail');
        expect(JSON.stringify(body)).not.toMatch(new RegExp(`ACCESS_DENIED|AccessDenied|${PHONE}`));
      },
    );

    // Nest 12 re-routes an error thrown by a filter, so over HTTP the thrown value itself must be
    // logged (not the filter's own TypeError); the direct call below shows catch() never throws.
    it.each([
      ['/probe/revoked', 'Unknown'],
      ['/probe/throwing-getter', 'Object'],
    ])('%s: a logged 500 of the thrown value, never a hang', async (path, errorType) => {
      const headers = { 'X-Request-Id': rid(path) };
      const res = await fetch(`${baseUrl}${path}`, { headers, signal: AbortSignal.timeout(3_000) });
      expect(res.status).toBe(500);
      const failed = linesOf(rid(path)).filter((l) => l.msg === 'request failed');
      expect(failed).toEqual([
        expect.objectContaining({ code: 'INTERNAL_ERROR', err: { errorType } }),
      ]);
      expect(out.lines.join('')).not.toContain(PHONE);
    });

    it('ProblemFilter.catch never throws on a hostile value; it sends the generic 500', () => {
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();
      const getter = Object.defineProperty({}, 'status', {
        get() {
          throw new Error('getter');
        },
      });
      for (const hostile of [revocable.proxy, getter]) {
        const res = {
          headersSent: false,
          status: vi.fn(),
          set: vi.fn(),
          type: vi.fn(),
          send: vi.fn(),
        };
        for (const m of ['status', 'set', 'type'] as const) res[m].mockReturnValue(res);
        const req = { originalUrl: '/x', id: 'r' };
        const http = { getRequest: () => req, getResponse: () => res };
        const host = {
          getType: () => 'http',
          switchToHttp: () => http,
        } as unknown as ArgumentsHost;
        const filter = new ProblemFilter(createLogger('silent'));
        expect(() => filter.catch(hostile, host)).not.toThrow();
        expect(res.status).toHaveBeenCalledWith(500);
        expect(JSON.parse(res.send.mock.calls[0]?.[0] as string)).toMatchObject({
          status: 500,
          code: 'INTERNAL_ERROR',
        });
      }
    });

    it('answers malformed JSON (rejected by the body parser) as a 400 problem', async () => {
      const { res, body } = await problemOf('/healthz', {
        method: 'POST',
        body: `{"password":"${SECRET}"`,
        headers: { 'Content-Type': 'application/json' },
      });
      expect(res.status).toBe(400);
      const requestId = res.headers.get(REQUEST_ID_HEADER);
      expect(body).toMatchObject({ code: 'BAD_REQUEST', requestId });
    });

    it('answers an oversized JSON body (body-parser entity.too.large) as a 413 problem', async () => {
      const { res, body } = await problemOf('/healthz', {
        method: 'POST',
        body: JSON.stringify({ note: 'x'.repeat(200_000) }),
        headers: { 'Content-Type': 'application/json' },
      });
      expect(res.status).toBe(413);
      expect(body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    });

    it('answers an undecodable path parameter as a 400 problem without logging the input', async () => {
      const headers = { 'X-Request-Id': rid('req-decode') };
      const { res, body } = await problemOf('/probe/int/%E0%A4%A', { headers });
      expect(res.status).toBe(400);
      expect(body).toMatchObject({ code: 'BAD_REQUEST', requestId: rid('req-decode') });
      expect(linesOf(rid('req-decode')).map((l) => l.level)).toEqual(['warn']);
      expect(out.lines.join('')).not.toMatch(/%E0|%A4|Failed to decode/i);
    });

    it.each([
      [400, 'BAD_REQUEST'],
      [401, 'UNAUTHORIZED'],
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
      [405, 'METHOD_NOT_ALLOWED'],
      [408, 'REQUEST_TIMEOUT'],
      [409, 'CONFLICT'],
      [413, 'PAYLOAD_TOO_LARGE'],
      [415, 'UNSUPPORTED_MEDIA_TYPE'],
      [422, 'UNPROCESSABLE_ENTITY'],
      [429, 'TOO_MANY_REQUESTS'],
      [499, 'CLIENT_ERROR'],
      [500, 'INTERNAL_ERROR'],
      [502, 'BAD_GATEWAY'],
      [503, 'SERVICE_UNAVAILABLE'],
      [504, 'GATEWAY_TIMEOUT'],
      [599, 'INTERNAL_ERROR'],
    ])('status %i → code %s', (status, code) => {
      const req = { originalUrl: '/x', id: 'r' } as unknown as Request;
      expect(toProblem(new HttpException('internal text', status), req)).toMatchObject({
        status,
        code,
      });
    });

    it.each([302, 200, 600])('a business code on status %i becomes a 500 without detail', (st) => {
      const req = { originalUrl: '/x', id: 'r' } as unknown as Request;
      const problem = toProblem(new AppException(st, 'X_CODE', PHONE), req);
      expect(problem).toMatchObject({ status: 500, code: 'X_CODE' });
      expect(problem).not.toHaveProperty('detail');
    });

    it.each<[string, unknown, number, string]>([
      [
        'HttpException body',
        new HttpException({ code: 'X_CODE', detail: PHONE }, 409),
        409,
        'CONFLICT',
      ],
      [
        'HttpException 5xx',
        new HttpException({ code: 'X_CODE', detail: PHONE }, 502),
        502,
        'BAD_GATEWAY',
      ],
      ['AppException, bad code', new AppException(409, 'x-code', PHONE), 409, 'CONFLICT'],
    ])('%s: only the status reaches the client', (_name, error, status, code) => {
      const req = { originalUrl: '/x', id: 'r' } as unknown as Request;
      const problem = toProblem(error, req);
      expect(problem).toMatchObject({ status, code });
      expect(problem).not.toHaveProperty('detail');
    });

    it('rethrows outside HTTP without touching a response', () => {
      const switchToHttp = vi.fn();
      const host = { getType: () => 'ws', switchToHttp } as unknown as ArgumentsHost;
      const error = new Error('ws');
      expect(() => new ProblemFilter(createLogger('silent')).catch(error, host)).toThrow(error);
      expect(switchToHttp).not.toHaveBeenCalled();
    });

    it('logs 5xx as error type and code with the requestId, no stack; 4xx without', async () => {
      await fetch(`${baseUrl}/probe/sql`, { headers: { 'X-Request-Id': rid('req-500') } });
      expect(linesOf(rid('req-500')).find((l) => l.msg === 'request failed')).toMatchObject({
        ...{ level: 'error', code: 'INTERNAL_ERROR' },
        err: { errorType: 'Error', code: '23505' },
      });
      expect(JSON.stringify(linesOf(rid('req-500')))).not.toMatch(STACK_TEXT);
      expect(out.lines.join('')).not.toMatch(/duplicate key|SELECT|Key \(phone\)/);
      expect(accessLine(rid('req-500'))).toMatchObject({ level: 'error', statusCode: 500 });

      const cause = { 'X-Request-Id': rid('req-cause') };
      await fetch(`${baseUrl}/probe/customers/by-phone/${PHONE}`, { headers: cause });
      expect(linesOf(rid('req-cause')).find((l) => l.msg === 'request failed')).toMatchObject({
        err: { errorType: 'Error', causes: [{ errorType: 'Error' }] },
      });

      await fetch(`${baseUrl}/probe/s3`, { headers: { 'X-Request-Id': rid('req-s3') } });
      const foreign = linesOf(rid('req-s3')).find((l) => l.msg === 'request failed');
      expect(foreign).toMatchObject({ level: 'error', code: 'INTERNAL_ERROR' });
      expect(out.lines.join('')).not.toContain('AccessDenied');

      // A DbAccessError keeps its stable code in the log only (the client sees INTERNAL_ERROR).
      await fetch(`${baseUrl}/probe/tx-aborted`, { headers: { 'X-Request-Id': rid('req-tx') } });
      const tx = linesOf(rid('req-tx')).find((l) => l.msg === 'request failed');
      expect(tx).toMatchObject({ code: 'INTERNAL_ERROR', err: { code: 'TX_ABORTED' } });

      await fetch(`${baseUrl}/probe/plain-object`, { headers: { 'X-Request-Id': rid('req-obj') } });
      const plain = linesOf(rid('req-obj')).find((l) => l.msg === 'request failed');
      expect(plain?.err).toEqual({ errorType: 'Object' });

      await fetch(`${baseUrl}/probe/forbidden`, { headers: { 'X-Request-Id': rid('req-403') } });
      expect(linesOf(rid('req-403')).map((l) => l.msg)).not.toContain('request failed');
      expect(accessLine(rid('req-403'))).toMatchObject({ level: 'warn', statusCode: 403 });
    });
  });

  describe('LOG_LEVEL', () => {
    it.each([
      [undefined, 'info'],
      ['silent', 'silent'],
      ['DEBUG', 'debug'],
    ])('%s → %s', (value, level) => {
      expect(loadApiConfig({ ...testEnv, LOG_LEVEL: value }).logLevel).toBe(level);
    });

    it('reports an invalid level with the other invalid variables, without values', () => {
      const env = { ...testEnv, DB_PORT: 'x', LOG_LEVEL: SECRET };
      expect(() => loadApiConfig(env)).toThrow(ConfigError);
      try {
        loadApiConfig(env);
      } catch (error) {
        expect((error as ConfigError).invalid).toEqual(['DB_PORT', 'LOG_LEVEL']);
        expect((error as Error).message).not.toContain(SECRET);
      }
    });
  });
});

// GET /readyz against the real Compose Postgres (the app's spa_app pool) and Redis, plus isolated
// failures: an exhausted pool, closed ports, silent servers and a fake Redis on 127.0.0.1 inside
// this process. Shared services are never stopped or reconfigured. /readyz is public and tenant-free
// (SELECT 1 reads no table), so the four permission cases of definition-of-done §5 do not apply.
const REDIS_SECRET = 'redis-Sentinel-77c1';
/** The container's real spa_app and Redis settings (testEnv's password is deliberately wrong); the
 * app's pool connects with exactly these (ApiConfig.database, #30), so the test database too. */
const readyEnv: Env = {
  NODE_ENV: 'test',
  DB_HOST: process.env.DB_HOST,
  DB_PORT: process.env.DB_PORT,
  DB_NAME: process.env.DB_NAME,
  DB_PASSWORD: process.env.DB_PASSWORD ?? SECRET,
  REDIS_HOST: process.env.REDIS_HOST,
  REDIS_PORT: process.env.REDIS_PORT,
  REDIS_PASSWORD: process.env.REDIS_PASSWORD,
};

/** A local TCP server; `onSocket` decides what each connection gets (default: read and discard,
 * never answer; reading lets it see the client's FIN). `allowHalfOpen`: a client's FIN does not
 * close the server's side, so only the client destroying its socket ends the connection. */
async function tcpServer(
  onSocket: (socket: Socket) => void = (socket) => void socket.resume(),
  { allowHalfOpen = false } = {},
) {
  const sockets = new Set<Socket>();
  const server: Server = createServer({ allowHalfOpen }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => sockets.delete(socket));
    onSocket(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  let accepted = 0;
  server.on('connection', () => void accepted++);
  return {
    port: String(port),
    sockets,
    accepted: () => accepted,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A server that accepts, never answers and ignores the client's FIN (keeps its side open). */
const hangingServer = () => tcpServer(undefined, { allowHalfOpen: true });

/** Waits until the client side of every connection of `server` is destroyed, not just half-closed:
 * writing to a socket the client destroyed draws a reset, which closes the server's side. Within
 * `timeout`, well under ioredis's default disconnectTimeout (2 s), so only an immediate teardown
 * passes. */
async function expectClientsGone(server: { sockets: Set<Socket> }, timeout = 1_000) {
  await expect
    .poll(
      () => {
        for (const socket of server.sockets) socket.write('\r\n');
        return server.sockets.size;
      },
      { timeout, interval: 50 },
    )
    .toBe(0);
}

/** A port nothing listens on: bound once, then released. */
async function closedPort(): Promise<string> {
  const server = await tcpServer();
  await server.close();
  return server.port;
}

/** A fake Redis answering +PONG to each PING while `healthy()`; otherwise it hangs up. */
const fakeRedis = (healthy: () => boolean) =>
  tcpServer((socket) => {
    socket.on('data', (data) => {
      if (!healthy()) socket.destroy();
      else if (/ping/i.test(data.toString())) socket.write('+PONG\r\n');
    });
  });

/** Checks out every connection of the spa_app pool (withTenant calls parked on a gate); `waiting`
 * more withTenant calls then queue in pg-pool for a connection. */
function exhaustPool(waiting = 0) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  const holders = Array.from({ length: poolMax() + waiting }, () =>
    withTenant(randomUUID(), async () => {
      held++;
      await gate;
    }),
  );
  return {
    held: () => held,
    release: async () => {
      release();
      await Promise.all(holders);
    },
  };
}

const cleanups: (() => Promise<unknown>)[] = [];

/** A client on the shared Valkey for test setup only (ACL users), connected explicitly: one
 * attempt, no retries and no offline queue, so a Redis that is down fails the test at once instead
 * of hanging it. */
const aclAdmin = (env: Env = {}) =>
  new Redis({
    ...redisOptions(loadApiConfig({ ...readyEnv, ...env }).redis),
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    retryStrategy: () => null,
  }).on('error', () => undefined);

async function startApp(env: Env = {}, lines: string[] = []) {
  const config = loadApiConfig({ ...readyEnv, ...env });
  const logger = createLogger('info', { write: (line: string) => void lines.push(line) });
  const app: NestExpressApplication = await createApp(config, logger);
  await app.listen(0, '127.0.0.1');
  cleanups.push(() => app.close());
  const { port } = app.getHttpServer().address() as AddressInfo;
  const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);
  /** One request on its own connection (no keep-alive), so app.close() has no idle socket to wait on. */
  const getOnce = (path: string) =>
    new Promise<globalThis.Response>((resolve, reject) => {
      httpGet({ host: '127.0.0.1', port, path, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const headers = new Headers(res.headers as Record<string, string>);
          resolve(
            new globalThis.Response(Buffer.concat(chunks), { status: res.statusCode, headers }),
          );
        });
      }).on('error', reject);
    });
  return { app, get, getOnce, lines };
}

/** Waits until a cached readiness result has expired. */
const afterCache = () => new Promise((resolve) => setTimeout(resolve, READINESS_CACHE_MS + 50));

async function expectNotReady(res: globalThis.Response) {
  expect(res.status).toBe(503);
  expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json\b/);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const text = await res.text();
  const body = JSON.parse(text) as Record<string, unknown>;
  expect(body).toMatchObject({ status: 503, code: 'NOT_READY', instance: '/readyz' });
  expect(body.detail).toBeUndefined();
  // No dependency name, host, port, error code or secret.
  for (const word of ['postgres', 'redis', 'ECONN', '127.0.0.1', SECRET, REDIS_SECRET]) {
    expect(text.toLowerCase()).not.toContain(word.toLowerCase());
  }
}

describe('readiness', () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  describe('GET /readyz', () => {
    it('returns 200 when the Compose Postgres (spa_app pool) and Redis answer', async () => {
      const { get, lines } = await startApp();
      for (let i = 0; i < 3; i++) {
        const res = await get('/readyz');
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({ status: 'ok' });
      }
      // Successful probes are not access-logged, like /healthz.
      expect(lines.filter((l) => l.includes('/readyz'))).toEqual([]);
    });

    it('is not ready when the Host lookup pool fails, ready again once it answers (#104)', async () => {
      const failing = answerClientQuery(LOOKUP_TENANT_SQL, new Error(`no lookup ${SECRET}`));
      cleanups.push(async () => failing.restore());
      const { get } = await startApp();
      await expectNotReady(await get('/readyz'));
      failing.restore();
      await afterCache();
      expect((await get('/readyz')).status).toBe(200);
    });

    it('single_tenant mode does not probe the Host lookup pool', async () => {
      const queries = spyClientQueries();
      cleanups.push(async () => queries.restore());
      const single = loadApiConfig({
        ...readyEnv,
        DEPLOYMENT_MODE: 'single_tenant',
        SINGLE_TENANT_ID: PROBE_TENANT,
      });
      openDatabase();
      cleanups.push(closeDatabase);
      // PROBE_TENANT does not exist: the configured resolver is not ready, without any Host lookup.
      expect(await readinessOf(single).ready()).toBe(false);
      expect(queries.calls.map((c) => c.text)).not.toContain(LOOKUP_TENANT_SQL);
      const multi = readinessOf(loadApiConfig(readyEnv));
      expect(await multi.ready()).toBe(true);
      expect(queries.calls).toContainEqual({
        text: LOOKUP_TENANT_SQL,
        values: [READINESS_LOOKUP_HOST],
      });
    });

    it('tenant resolution readiness is bounded by the deadline: a hung resolver is not ready', async () => {
      openDatabase();
      cleanups.push(closeDatabase);
      const hung = readinessOf(loadApiConfig(readyEnv), {
        resolve: async () => PROBE_TENANT,
        ready: () => new Promise<boolean>(() => undefined),
      });
      const { value, elapsed, lag } = await timed(() => hung.ready());
      expect(value).toBe(false);
      expect(elapsed).toBeLessThan(READINESS_TIMEOUT_MS + 500 + lag);
    });

    it('shares one check among concurrent requests and reuses its result briefly', async () => {
      const redis = await fakeRedis(() => true);
      cleanups.push(redis.close);
      const { get } = await startApp({ REDIS_HOST: '127.0.0.1', REDIS_PORT: redis.port });
      const burst = await Promise.all(Array.from({ length: 25 }, () => get('/readyz')));
      expect(burst.map((r) => r.status)).toEqual(Array(25).fill(200));
      expect((await get('/readyz')).status).toBe(200); // within READINESS_CACHE_MS: cached
      expect(redis.accepted()).toBe(1);
      await afterCache();
      expect((await get('/readyz')).status).toBe(200);
      expect(redis.accepted()).toBe(2);
    });

    it('returns 503 within the deadline when requests wait for the spa_app pool; /healthz stays 200', async () => {
      const { get, lines } = await startApp();
      const pool = exhaustPool(1);
      cleanups.push(pool.release);
      await expect.poll(pool.held, { timeout: 5_000 }).toBe(poolMax());
      const { value, elapsed, lag } = await timed(() => get('/readyz'));
      await expectNotReady(value);
      expect(elapsed).toBeGreaterThanOrEqual(READINESS_TIMEOUT_MS - 50);
      expect(elapsed).toBeLessThan(READINESS_TIMEOUT_MS + 1_000 + lag);
      expect((await get('/healthz')).status).toBe(200);
      // Logged once, at warn (an expected state, not an error): route and status only.
      const readyz = lines
        .map((l) => JSON.parse(l))
        .filter((l) => JSON.stringify(l).includes('/readyz'));
      expect(readyz).toEqual([
        expect.objectContaining({ level: 'warn', msg: 'request completed', statusCode: 503 }),
      ]);
      expect(lines.join('')).not.toMatch(new RegExp(`timed out|127\\.0\\.0\\.1|${SECRET}`));
      // The pool recovers: the next check after the cache answers 200.
      await pool.release();
      await afterCache();
      expect((await get('/readyz')).status).toBe(200);
      // Explicit: two deadline-long waits plus app start and pool turnover, generous under load.
    }, 30_000);

    it('returns 503 when Redis is unreachable', async () => {
      const port = await closedPort();
      const { get } = await startApp({ REDIS_HOST: '127.0.0.1', REDIS_PORT: port });
      await expectNotReady(await get('/readyz'));
    });

    it('returns 503 when Redis rejects AUTH (the dev Valkey has no password)', async () => {
      const { get } = await startApp({ REDIS_PASSWORD: REDIS_SECRET });
      await expectNotReady(await get('/readyz'));
    });

    // A test-owned ACL user on the shared Valkey (removed afterwards; nothing else is changed).
    it('authenticates as an ACL user (REDIS_USERNAME); a wrong password answers 503', async () => {
      const admin = aclAdmin();
      const user = `readyz-${randomUUID()}`;
      try {
        await admin.connect();
        await admin.acl('SETUSER', user, 'on', `>${REDIS_SECRET}`, '-@all', '+ping', '+auth');
        try {
          const ok = await startApp({ REDIS_USERNAME: user, REDIS_PASSWORD: REDIS_SECRET });
          expect((await ok.get('/readyz')).status).toBe(200);
          const wrong = await startApp({
            REDIS_USERNAME: user,
            REDIS_PASSWORD: `${REDIS_SECRET}x`,
          });
          await expectNotReady(await wrong.get('/readyz'));
        } finally {
          await admin.acl('DELUSER', user);
        }
      } finally {
        admin.disconnect();
      }
    });

    it('the ACL admin client fails fast (no retry, no offline queue) and is disconnected', async () => {
      const port = await closedPort();
      const admin = aclAdmin({ REDIS_HOST: '127.0.0.1', REDIS_PORT: port });
      expect(admin.options).toMatchObject({ maxRetriesPerRequest: 0, enableOfflineQueue: false });
      expect(admin.options.retryStrategy?.(1)).toBeNull();
      const started = performance.now();
      try {
        await expect(admin.connect()).rejects.toThrow();
        await expect(admin.acl('WHOAMI')).rejects.toThrow(); // no offline queue: no waiting
      } finally {
        admin.disconnect();
      }
      expect(performance.now() - started).toBeLessThan(1_000);
      await expect.poll(() => admin.status, { timeout: 1_000 }).toBe('end');
    });

    it('speaks TLS when REDIS_TLS=true (the plain dev Valkey then answers 503)', async () => {
      const { get } = await startApp({ REDIS_TLS: 'true' });
      await expectNotReady(await get('/readyz'));
    });

    it('validates REDIS_TLS and refuses REDIS_USERNAME without a password, without values', async () => {
      const parse = (env: Env) => failureOf(() => loadApiConfig({ ...readyEnv, ...env }));
      expect(await parse({ REDIS_TLS: 'yes' })).toMatchObject({ invalid: ['REDIS_TLS'] });
      const noPassword = await parse({ REDIS_USERNAME: REDIS_SECRET, REDIS_PASSWORD: '' });
      expect(noPassword).toBeInstanceOf(ConfigError);
      expect(noPassword).toMatchObject({ invalid: ['REDIS_USERNAME'] });
      expect((noPassword as Error).message).not.toContain(REDIS_SECRET);
      const config = loadApiConfig({
        ...readyEnv,
        REDIS_USERNAME: 'app',
        REDIS_PASSWORD: REDIS_SECRET,
        REDIS_TLS: 'true',
      });
      expect(config.redis).toMatchObject({ username: 'app', tls: {} });
      expect(JSON.stringify(config)).not.toContain(REDIS_SECRET);
      expect(redisOptions(config.redis)).toEqual({
        host: config.redis.host,
        port: config.redis.port,
        username: 'app',
        password: REDIS_SECRET,
        tls: { servername: config.redis.host },
      });
    });

    it('sets no TLS servername for an IP address host (not a valid SNI name)', () => {
      for (const host of ['10.0.0.5', '::1']) {
        const config = loadApiConfig({ ...readyEnv, REDIS_HOST: host, REDIS_TLS: 'true' });
        expect(redisOptions(config.redis).tls).toEqual({});
      }
    });

    it('trusts the CA certificates of REDIS_TLS_CA_FILE; refuses other files with a reason, never a value', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'redis-ca-'));
      cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
      // A committed, test-only self-signed certificate (its key was discarded).
      const pem = readFileSync(new URL('fixtures/redis-ca.test-only.pem', import.meta.url), 'utf8');
      const caFile = join(dir, 'ca.pem');
      writeFileSync(caFile, pem);
      const config = loadApiConfig({ ...readyEnv, REDIS_TLS: 'true', REDIS_TLS_CA_FILE: caFile });
      expect(redisOptions(config.redis).tls).toEqual({ servername: config.redis.host, ca: pem });
      // A bundle of two is accepted; up to 1 MiB.
      const bundle = join(dir, 'bundle.pem');
      writeFileSync(bundle, `${pem}\n${pem}`);
      expect(
        loadApiConfig({ ...readyEnv, REDIS_TLS: 'true', REDIS_TLS_CA_FILE: bundle }).redis.tls,
      ).toEqual({ ca: `${pem}\n${pem}` });
      const write = (name: string, text: string | Buffer) => {
        const file = join(dir, name);
        writeFileSync(file, text);
        return file;
      };
      const block = (body: string) =>
        `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
      const unreadable = 'unreadable: missing or not a regular file';
      const notCerts = 'not a PEM file of valid certificates';
      const parse = (env: Env) => failureOf(() => loadApiConfig({ ...readyEnv, ...env }));
      for (const [file, reason] of [
        [join(dir, 'missing.pem'), unreadable],
        [dir, unreadable],
        [write('big.pem', Buffer.alloc(1024 * 1024 + 1, 'A')), 'larger than 1 MiB'],
        [write('ca.txt', 'not a certificate'), notCerts],
        // PEM-shaped but not a certificate (the old regex accepted it); the body is a secret.
        [write('fake.pem', block(`MIIB${REDIS_SECRET}`)), notCerts],
        // One good certificate does not excuse a broken one in the same bundle.
        [write('mixed.pem', `${pem}${block(`MIIB${REDIS_SECRET}`)}`), notCerts],
      ] as const) {
        const error = await parse({ REDIS_TLS: 'true', REDIS_TLS_CA_FILE: file });
        expect(error).toBeInstanceOf(ConfigError);
        expect(error).toMatchObject({
          invalid: ['REDIS_TLS_CA_FILE'],
          reasons: { REDIS_TLS_CA_FILE: reason },
        });
        expect((error as Error).message).not.toMatch(new RegExp(`${REDIS_SECRET}|${dir}|MIIB`));
      }
      // A CA without TLS is refused (it would be silently unused); no reason needed.
      const noTls = await parse({ REDIS_TLS_CA_FILE: caFile });
      expect(noTls).toMatchObject({ invalid: ['REDIS_TLS_CA_FILE'], reasons: {} });
    });

    it('lists every bad Redis variable in one error, cross-field rules included', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'redis-ca-'));
      cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
      const error = await failureOf(() =>
        loadApiConfig({
          ...readyEnv,
          REDIS_PORT: 'abc',
          REDIS_USERNAME: 'app',
          REDIS_PASSWORD: '',
          REDIS_TLS: 'true',
          REDIS_TLS_CA_FILE: join(dir, 'missing.pem'),
        }),
      );
      expect(error).toBeInstanceOf(ConfigError);
      expect([...(error as ConfigError).invalid].sort()).toEqual([
        'REDIS_PORT',
        'REDIS_TLS_CA_FILE',
        'REDIS_USERNAME',
      ]);
      expect((error as ConfigError).reasons).toEqual({
        REDIS_TLS_CA_FILE: 'unreadable: missing or not a regular file',
      });
      // A field failure does not hide a CA without TLS either.
      const second = await failureOf(() =>
        loadApiConfig({ ...readyEnv, REDIS_TLS: 'yes', REDIS_TLS_CA_FILE: join(dir, 'x.pem') }),
      );
      expect([...(second as ConfigError).invalid].sort()).toEqual([
        'REDIS_TLS',
        'REDIS_TLS_CA_FILE',
      ]);
    });

    it('ends a probe of a silent Redis at the deadline and closes its socket', async () => {
      const silent = await tcpServer();
      cleanups.push(silent.close);
      const { get } = await startApp({ REDIS_HOST: '127.0.0.1', REDIS_PORT: silent.port });
      const { value, elapsed, lag } = await timed(() => get('/readyz'));
      await expectNotReady(value);
      expect(elapsed).toBeGreaterThanOrEqual(READINESS_TIMEOUT_MS - 50);
      expect(elapsed).toBeLessThan(READINESS_TIMEOUT_MS + 1_000 + lag);
      // Exactly one connection (no retry), and it is gone: the deadline destroyed it.
      expect(silent.accepted()).toBe(1);
      await expect.poll(() => silent.sockets.size, { timeout: 1_000 }).toBe(0);
    });

    // The deadline is hard: the socket is destroyed, not half-closed and left for the server to close.
    for (const [name, env] of [
      ['AUTH', { REDIS_PASSWORD: REDIS_SECRET }],
      ['the TLS handshake', { REDIS_TLS: 'true' }],
    ] as const) {
      it(`answers 503 at the deadline and destroys the socket when Redis never answers ${name} and ignores the FIN`, async () => {
        const hanging = await hangingServer();
        cleanups.push(hanging.close);
        const { get } = await startApp({
          REDIS_HOST: '127.0.0.1',
          REDIS_PORT: hanging.port,
          ...env,
        });
        const { value, elapsed, lag } = await timed(() => get('/readyz'));
        await expectNotReady(value);
        expect(elapsed).toBeGreaterThanOrEqual(READINESS_TIMEOUT_MS - 50);
        expect(elapsed).toBeLessThan(READINESS_TIMEOUT_MS + 500 + lag);
        expect(hanging.accepted()).toBe(1);
        await expectClientsGone(hanging);
      });
    }

    it('recovers once Redis answers again (after the cache), one connection per check', async () => {
      let healthy = false;
      const redis = await fakeRedis(() => healthy);
      cleanups.push(redis.close);
      const { get } = await startApp({ REDIS_HOST: '127.0.0.1', REDIS_PORT: redis.port });
      await expectNotReady(await get('/readyz'));
      healthy = true;
      await expectNotReady(await get('/readyz')); // the failure is cached briefly too
      await afterCache();
      expect((await get('/readyz')).status).toBe(200);
      expect(redis.accepted()).toBe(2);
      await expect.poll(() => redis.sockets.size, { timeout: 1_000 }).toBe(0);
    });
  });

  describe('ping() of platform/db', () => {
    afterEach(async () => {
      await closeDatabase();
    });

    /** Open connections of ping() and their role's privileges (read through withTenant). */
    const pingSessions = () =>
      withTenant(randomUUID(), async (tx) => {
        const { rows } = await tx.execute(sql`
          SELECT a.usename, r.rolsuper, r.rolbypassrls FROM pg_stat_activity a
          JOIN pg_roles r ON r.rolname = a.usename
          WHERE a.application_name = ${PING_APPLICATION_NAME}`);
        return rows;
      });

    it('answers without a tenant context', async () => {
      openDatabase();
      await expect(ping(READINESS_TIMEOUT_MS)).resolves.toBeUndefined();
    });

    it('runs only the fixed PING_SQL (SELECT 1): no parameters, no tenant context, no table', async () => {
      // Invariant 1: ping() is the one tenant-free query path, so its SQL is pinned here.
      expect(PING_SQL).toBe('SELECT 1');
      openDatabase();
      const queries = spyClientQueries();
      cleanups.push(async () => queries.restore());
      await expect(ping(READINESS_TIMEOUT_MS)).resolves.toBeUndefined();
      expect(queries.calls).toEqual([{ text: 'SELECT 1', values: undefined }]);
    });

    it('uses its own spa_app connection (no superuser, no BYPASSRLS), takes no pool slot, closes it', async () => {
      const pool = spyPoolCounts();
      const queries = spyClientQueries(PING_SQL); // Postgres "accepts but never answers"
      cleanups.push(async () => (pool.restore(), queries.restore()));
      openDatabase();
      // The connection is inspected while ping waits on its signal, not on a 500 ms deadline that a
      // loaded machine reaches before pg_stat_activity answers (#211).
      const abort = new AbortController();
      const pending = ping(READINESS_TIMEOUT_MS * 10, abort.signal);
      pending.catch(() => undefined); // its rejection is asserted below, or after a failed step
      cleanups.push(async () => {
        abort.abort(); // a failed assertion below must not leave it holding a connection
        await pending.catch(() => undefined);
      });
      await expect.poll(() => queries.calls.length, { timeout: 5_000 }).toBe(1);
      expect(pool.counts()).toEqual({ total: 0, idle: 0, waiting: 0 }); // the pool is untouched
      expect(await pingSessions()).toEqual([
        { usename: 'spa_app', rolsuper: false, rolbypassrls: false },
      ]);
      abort.abort();
      await expect(pending).rejects.toThrow();
      await expect.poll(pingSessions, { timeout: 5_000 }).toEqual([]); // and its connection is gone
      // A query that never answers still ends at the deadline, and its connection with it.
      // It sent its query (a second PING_SQL) and failed at the deadline, not earlier.
      const { elapsed, lag } = await timed(() => expect(ping(500)).rejects.toThrow());
      expect(queries.calls.filter((c) => c.text === PING_SQL)).toHaveLength(2);
      expect(elapsed).toBeGreaterThanOrEqual(500 - 20);
      expect(elapsed).toBeLessThan(500 + 200 + lag);
      await expect.poll(pingSessions, { timeout: 5_000 }).toEqual([]);
      expect(pool.counts()?.waiting).toBe(0);
      // Explicit: above its four 5 s polls plus the 500 ms deadline.
    }, 30_000);

    it('ends a connect to a silent server at the deadline and closes the socket', async () => {
      const silent = await tcpServer();
      cleanups.push(silent.close, async () => vi.unstubAllEnvs());
      vi.stubEnv('DB_HOST', '127.0.0.1');
      vi.stubEnv('DB_PORT', silent.port);
      openDatabase();
      const { elapsed, lag } = await timed(() => expect(ping(200)).rejects.toThrow());
      expect(elapsed).toBeLessThan(200 + 150 + lag);
      expect(silent.accepted()).toBe(1);
      await expect.poll(() => silent.sockets.size, { timeout: 500 }).toBe(0);
    });

    it('rejects at the deadline while requests keep waiting for the pool, never queueing itself', async () => {
      const pool = spyPoolCounts();
      cleanups.push(async () => pool.restore());
      openDatabase();
      const busy = exhaustPool(); // every connection checked out, nobody waiting: still ready
      await expect.poll(busy.held, { timeout: 5_000 }).toBe(poolMax());
      await expect(ping(READINESS_TIMEOUT_MS)).resolves.toBeUndefined();
      const real = withTenant(randomUUID(), async () => 'ok'); // now one request waits
      await expect.poll(() => pool.counts()?.waiting, { timeout: 1_000 }).toBe(1);
      const { elapsed, lag } = await timed(() => expect(ping(300)).rejects.toThrow());
      expect(elapsed).toBeGreaterThanOrEqual(300 - 20);
      expect(elapsed).toBeLessThan(300 + 200 + lag);
      expect(pool.counts()).toMatchObject({ total: poolMax(), waiting: 1 }); // just `real`
      await busy.release();
      await expect(real).resolves.toBe('ok');
      await expect(ping(READINESS_TIMEOUT_MS)).resolves.toBeUndefined();
    });

    it('stays ready under steady load: the queue keeps refilling but no request waits the deadline', async () => {
      const pool = spyPoolCounts();
      cleanups.push(async () => pool.restore());
      openDatabase();
      let running = true;
      // Twice as many workers as connections, each holding one for 20 ms and queueing again at once.
      const worker = async () => {
        while (running) {
          await withTenant(randomUUID(), () => new Promise((r) => setTimeout(r, 20)));
        }
      };
      const workers = Array.from({ length: poolMax() * 2 }, worker);
      try {
        await expect.poll(() => pool.counts()?.waiting, { timeout: 5_000 }).toBeGreaterThan(0);
        // The production deadline: every acquire is served within ~20 ms, so only a ping waiting
        // for the queue to empty (it never does) reaches it; a 500 ms one was reached by the
        // connect alone on a loaded machine (#211).
        await expect(ping(READINESS_TIMEOUT_MS)).resolves.toBeUndefined();
        expect(pool.counts()?.waiting).toBeGreaterThan(0); // still queueing: waitingCount alone lies
      } finally {
        running = false;
        await Promise.all(workers);
      }
    });

    it('clears its deadline timer and abort listener when its setup throws', async () => {
      openDatabase();
      const client = failClientConstruction('setup failed');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      cleanups.push(async () => (vi.useRealTimers(), client.restore()));
      const abort = new AbortController();
      await expect(ping(READINESS_TIMEOUT_MS, abort.signal)).rejects.toThrow('setup failed');
      expect(client.calls()).toBe(1); // the timer and the listener were armed before it
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
    });

    it("connects with the pool's own options, not a fresh read of DB_*", async () => {
      openDatabase();
      await withTenant(randomUUID(), async () => undefined); // the pool exists with the real env
      vi.stubEnv('DB_HOST', '127.0.0.1');
      vi.stubEnv('DB_PORT', await closedPort());
      cleanups.push(async () => vi.unstubAllEnvs());
      await expect(ping(READINESS_TIMEOUT_MS)).resolves.toBeUndefined();
    });

    it('stays ready when a request briefly waits or holds a connection past the deadline', async () => {
      const pool = spyPoolCounts();
      cleanups.push(async () => pool.restore());
      openDatabase();
      await withTenant(randomUUID(), async () => undefined); // one idle pooled connection
      // r4321927423: a checkout in the same tick waits one tick (no event), then holds past the deadline.
      let release!: () => void;
      const slow = withTenant(randomUUID(), () => new Promise<void>((r) => (release = r)));
      expect(pool.counts()?.waiting).toBe(1);
      // `slow` is released only after ping answered, so it holds past any deadline; a 300 ms one
      // was reached by the connect alone on a loaded machine (#211).
      await expect(ping(READINESS_TIMEOUT_MS)).resolves.toBeUndefined();
      release();
      await slow;
    });

    it('rejects at once when its signal aborts, and opens nothing when already aborted', async () => {
      const silent = await tcpServer();
      cleanups.push(silent.close, async () => vi.unstubAllEnvs());
      vi.stubEnv('DB_HOST', '127.0.0.1');
      vi.stubEnv('DB_PORT', silent.port);
      openDatabase();
      const abort = new AbortController();
      const pending = ping(READINESS_TIMEOUT_MS, abort.signal);
      await expect.poll(silent.accepted, { timeout: 1_000 }).toBe(1);
      const { elapsed, lag } = await timed(async () => {
        abort.abort();
        await expect(pending).rejects.toThrow();
      });
      expect(elapsed).toBeLessThan(100 + lag);
      await expect.poll(() => silent.sockets.size, { timeout: 500 }).toBe(0);
      await expect(ping(READINESS_TIMEOUT_MS, abort.signal)).rejects.toThrow(); // already aborted
      expect(silent.accepted()).toBe(1);
    });

    it('rejects with DB_CLOSED once the pool is closed', async () => {
      await closeDatabase();
      await expect(ping(READINESS_TIMEOUT_MS)).rejects.toMatchObject({ code: 'DB_CLOSED' });
    });
  });

  describe('ReadinessService', () => {
    it('answers false when the check rejects, clears the in-flight check and checks again later', async () => {
      const service = readinessOf(loadApiConfig(readyEnv));
      const internals = service as unknown as {
        check: () => Promise<boolean>;
        inflight?: Promise<boolean>;
        shutdown: AbortController;
      };
      const check = vi
        .spyOn(internals, 'check')
        .mockRejectedValueOnce(new Error('probe crashed'))
        .mockResolvedValueOnce(true);
      expect(await Promise.all([service.ready(), service.ready()])).toEqual([false, false]);
      expect(check).toHaveBeenCalledTimes(1); // shared single-flight
      expect(internals.inflight).toBeUndefined();
      expect(getEventListeners(internals.shutdown.signal, 'abort')).toHaveLength(0);
      await afterCache();
      expect(await service.ready()).toBe(true);
      expect(check).toHaveBeenCalledTimes(2);
    });
  });

  describe('shutdown', () => {
    it('app.close() ends an in-flight check at once (503) instead of waiting for the deadline', async () => {
      const silent = await hangingServer();
      cleanups.push(silent.close);
      const { app, getOnce } = await startApp({
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: silent.port,
      });
      const pending = getOnce('/readyz');
      await expect.poll(() => silent.sockets.size, { timeout: 1_000 }).toBe(1);
      const { elapsed, lag } = await timed(() => app.close());
      expect(elapsed).toBeLessThan(READINESS_TIMEOUT_MS / 2 + lag);
      await expectNotReady(await pending);
      await expectClientsGone(silent);
    });

    it('destroys a hanging probe socket at once, so nothing keeps the event loop alive', async () => {
      const hanging = await hangingServer();
      cleanups.push(hanging.close, closeDatabase);
      openDatabase();
      const service = readinessOf(
        loadApiConfig({ ...readyEnv, REDIS_HOST: '127.0.0.1', REDIS_PORT: hanging.port }),
      );
      const result = service.ready();
      await expect.poll(() => hanging.sockets.size, { timeout: 1_000 }).toBe(1);
      const { value, elapsed, lag } = await timed(() => {
        service.onModuleDestroy();
        return result;
      });
      expect(value).toBe(false);
      expect(elapsed).toBeLessThan(READINESS_TIMEOUT_MS / 4 + lag);
      // The server never closes its side: only the client's destroy ends the connection.
      await expectClientsGone(hanging, READINESS_TIMEOUT_MS / 4);
    });

    it('aborts an in-flight DB ping, so closing the pool does not wait for its query', async () => {
      const redis = await fakeRedis(() => true);
      const queries = spyClientQueries(PING_SQL); // Postgres "accepts but never answers"
      cleanups.push(redis.close, async () => queries.restore(), closeDatabase);
      openDatabase();
      const service = readinessOf(
        loadApiConfig({ ...readyEnv, REDIS_HOST: '127.0.0.1', REDIS_PORT: redis.port }),
      );
      const result = service.ready();
      const pings = () => queries.calls.filter((c) => c.text === PING_SQL).length;
      await expect.poll(pings, { timeout: 2_000 }).toBe(1);
      const { value, elapsed, lag } = await timed(async () => {
        service.onModuleDestroy();
        const ready = await result;
        await closeDatabase();
        return ready;
      });
      expect(value).toBe(false);
      expect(elapsed).toBeLessThan(READINESS_TIMEOUT_MS / 4 + lag);
    });

    it('keeps no abort listener once its callers have their answer (no growth per request)', async () => {
      const redis = await fakeRedis(() => true);
      cleanups.push(redis.close, closeDatabase);
      openDatabase();
      const service = readinessOf(
        loadApiConfig({ ...readyEnv, REDIS_HOST: '127.0.0.1', REDIS_PORT: redis.port }),
      );
      const { signal } = (service as unknown as { shutdown: AbortController }).shutdown;
      for (let round = 0; round < 2; round++) {
        if (round > 0) await afterCache();
        const calls = Array.from({ length: 50 }, () => service.ready());
        // One per waiting call, plus one of the in-flight DB ping.
        expect(getEventListeners(signal, 'abort')).toHaveLength(51);
        expect(await Promise.all(calls)).toEqual(Array(50).fill(true));
        expect(getEventListeners(signal, 'abort')).toHaveLength(0);
      }
      expect(redis.accepted()).toBe(2);
    });

    it('opens no connection once shutdown has begun', async () => {
      const redis = await fakeRedis(() => true);
      cleanups.push(redis.close, closeDatabase);
      openDatabase();
      const config = loadApiConfig({
        ...readyEnv,
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: redis.port,
      });
      const service = readinessOf(config);
      expect(await service.ready()).toBe(true);
      service.onModuleDestroy();
      expect(await service.ready()).toBe(false);
      expect(redis.accepted()).toBe(1);
    });
  });
});
