// Bootstrap (main() in app.module.ts) and entry (src/main.ts) tests come next, then the HTTP
// platform (request id, allowlist logging, problem responses) at the end of this file.
// HTTP test against a real Nest server listening on an ephemeral loopback port (no external calls).
// /healthz is a public, tenant-free liveness probe: it reads no tenant data and has no permission,
// so the four permission cases of definition-of-done §5 (in scope / 403 / 404 / other tenant) do not
// apply. They start with the first protected endpoint.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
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
  InternalServerErrorException,
  Logger,
  Module,
  Param,
  ParseIntPipe,
  type INestApplication,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_PORT, createApp, main, STARTUP_CLOSE_TIMEOUT_MS } from '../src/app.module.js';
import type { Request } from 'express';
import { ConfigError, type Env, loadApiConfig } from '../src/platform/config/config.module.js';
import { DbAccessError, withTenant } from '../src/platform/db/index.js';
import { ProblemFilter, toProblem } from '../src/platform/errors/problem.filter.js';
import { NestLogger, REQUEST_ID_HEADER } from '../src/platform/logger/http-logging.js';
import {
  buildFields,
  createLogger,
  errorFields,
  LOG,
  type LogFields,
} from '../src/platform/logger/log.js';
import { onFreshConnection } from './support/db.js';

// Explicit configuration: tests never depend on the ambient DB_* of the container.
const SECRET = 'sentinel-Secret-9f3b';
const testEnv: Env = { NODE_ENV: 'test', DB_PASSWORD: SECRET };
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
      env: { NODE_ENV: 'production', DB_HOST: 'db', DB_PORT: SECRET, DB_PASSWORD: SECRET },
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
      variables: ['DB_NAME', 'DB_PORT'], // names only: no message, no value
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

  it('logs a failed NestFactory.create as fatal, by type and frames only', async () => {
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
      { level: 'fatal', msg: 'startup failed', err: { errorType: 'Error', stack: /^at / } },
    ]);
    expect(out.lines.join('')).not.toMatch(new RegExp(`${PHONE}|broken provider`));
  });

  it('exits 1 within the close timeout when a built app fails to start and never closes', async () => {
    const blocker = createServer().listen(0); // unspecified address, as main() binds
    await once(blocker, 'listening');
    let built: NestExpressApplication | undefined;
    const exit = vi.fn();
    try {
      const started = Date.now();
      await main({
        env: testEnv,
        port: (blocker.address() as AddressInfo).port, // taken: listen() fails after the app exists
        destination: capture(),
        exit,
        build: async (config, logger) => {
          built = await createApp(config, logger);
          vi.spyOn(built, 'close').mockReturnValue(new Promise(() => undefined)); // hangs
          return built;
        },
      });
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(Date.now() - started).toBeLessThan(STARTUP_CLOSE_TIMEOUT_MS + 1_000);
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
  it('exits 1 promptly on invalid configuration, without echoing values', async () => {
    const child = runEntry({ NODE_ENV: 'production', DB_PASSWORD: SECRET });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    const [code] = (await once(child, 'exit')) as [number | null];
    expect(code).toBe(1);
    // Written synchronously, so the line survives the immediate process.exit(1).
    expect(JSON.parse(stdout)).toMatchObject({ level: 'fatal', msg: 'startup failed' });
    expect(stdout).toContain('"variables":["DB_HOST","DB_NAME"]');
    expect(stdout).not.toContain(SECRET);
  }, 30_000);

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
        await vi.waitFor(() => expect(output).toContain('"msg":"listening"'), {
          timeout: 20_000,
          interval: 100,
        });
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
    30_000,
  );

  it('writes out a line logged by a shutdown hook before the re-raised SIGTERM ends it', async () => {
    // main() with a module whose onApplicationShutdown logs (plain JS: no decorators needed). The
    // ~2 MB of lines before it cannot leave through the async stdout pipe before the signal lands.
    const script = `
      import { createApp, main } from './src/app.module.js';
      const hook = (logger) => () => {
        for (let i = 0; i < 20_000; i++) logger.info('nest.log', { context: 'Filler', count: i });
        logger.info('nest.log', { context: 'HookRan' });
      };
      const probe = (logger) => ({
        module: class ShutdownProbe {},
        providers: [{ provide: 'P', useValue: { onApplicationShutdown: hook(logger) } }],
      });
      await main({ port: 0, build: (config, logger) => createApp(config, logger, [probe(logger)]) });`;
    const env = { PATH: process.env.PATH, ...testEnv };
    const child = spawn(process.execPath, [...ENTRY_FLAGS, '--input-type=module', '-e', script], {
      cwd: apiDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    try {
      await vi.waitFor(() => expect(stdout).toContain('"msg":"listening"'), { timeout: 20_000 });
      const closed = once(child, 'close'); // after the last stdout chunk
      child.kill('SIGTERM');
      expect((await closed)[1]).toBe('SIGTERM');
      expect(stdout).toContain('"context":"HookRan"');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// HTTP platform: request correlation, allowlist JSON logs and RFC 9457 problem responses.
// createApp() with probe routes (test-only, no tenant data); logs captured from the pino stream.
const PHONE = '0901234567';
const TOKEN = 'bk7Qz2xLm9Pw4Rt8Yv3Nc6Hd'; // a booking-link-like token
const SQL =
  'duplicate key value violates unique constraint "customers_pkey" SELECT * FROM customers';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Every key a log line may have (log.ts), plus pino's own. */
const LINE_KEYS = new Set([
  ...['level', 'time', 'msg', 'service', 'droppedFields'],
  ...['requestId', 'tenantId', 'userId', 'route', 'method', 'statusCode', 'durationMs', 'code'],
  ...['context', 'event', 'port', 'count', 'variables', 'err'],
]);
const ERR_KEYS = new Set(['errorType', 'code', 'stack', 'causes']);
const FRAME_LINE = /^at (?:[\w$.<>[\] ]+ \()?(?:node:|file:\/\/|\/)[\w./@+~-]+:\d+:\d+\)?$/;
/** Asserts the allowlist shape of every captured line; returns them parsed. */
const checked = (lines: string[]) =>
  lines.map((text) => {
    const line = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(line).filter((k) => !LINE_KEYS.has(k))).toEqual([]);
    expect(Object.values(LOG)).toContain(line.msg);
    const err = (line.err ?? {}) as Record<string, unknown>;
    expect(Object.keys(err).filter((k) => !ERR_KEYS.has(k))).toEqual([]);
    for (const frame of String(err.stack ?? 'at /x:1:1').split('\n')) {
      expect(frame).toMatch(FRAME_LINE);
    }
    return line;
  });

@Controller('probe')
class ProbeController {
  private readonly log = new Logger('Probe');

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
    throw new ConflictException({ code: 'SLOT_TAKEN', detail: 'Khung giờ này vừa có người đặt.' });
  }

  @Get('coded-500')
  coded500() {
    throw new InternalServerErrorException({ code: 'PROBE_FAILED', detail: `oops ${SECRET}` });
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

@Module({ controllers: [ProbeController] })
class ProbeModule {}

@Injectable()
class BrokenProvider {
  constructor() {
    throw new Error(`broken provider ${PHONE}`);
  }
}

@Module({ providers: [BrokenProvider] })
class BrokenModule {}

describe('allowlist logger', () => {
  const cyclic: Record<string, unknown> = { password: SECRET };
  for (let i = 0; i < 12; i++) cyclic[`r${i}`] = cyclic;
  const drizzleLike = Object.assign(
    new Error(`Failed query: select $1\nparams: lan@spa.vn,${PHONE},Nguyen Van A`),
    { query: 'select $1', params: ['lan@spa.vn', PHONE] },
  );
  const pgCause = Object.assign(new Error('invalid input syntax for type uuid: "lan@spa.vn"'), {
    code: '22P02',
    detail: `Key (phone)=(${PHONE})`,
  });
  const presigned = `https://s3.vn/tenants/x/photo.jpg?X-Amz-Signature=SIGSENTINEL&p=${PHONE}`;
  const dsn = 'postgres://spa_app:DSNPASS@db:5432/spamkt';
  const hostile = new Proxy(
    {},
    {
      get: () => `${PHONE} ${SECRET}`, // every read: free text, never a valid field
      ownKeys: () => {
        throw new Error(SECRET);
      },
    },
  );
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  // Any sentinel in a line is a leak: phones, secrets, emails, names, URLs, DSNs, SQL and params.
  const SENTINELS = [PHONE, SECRET, 'lan@spa.vn', 'Nguyen Van A', 'SIGSENTINEL', 'DSNPASS'];
  const LEAK = new RegExp(`${SENTINELS.join('|')}|COOKIE|params|Failed query|invalid input`, 'i');
  const err = (message: string) => new Error(message);
  type Call = (log: ReturnType<typeof createLogger>, nest: NestLogger) => void;
  const failed = (e: unknown): LogFields => ({ err: e });

  it.each<[string, Call]>([
    ['phone in an error message', (l) => l.error(LOG.requestFailed, failed(err(`to ${PHONE}`)))],
    [
      'phone written into the stack',
      (l) => l.error(LOG.requestFailed, failed({ stack: `E: ${PHONE}\n  at /a/${PHONE}:1:1 x` })),
    ],
    [
      'undeclared keys',
      (l) => l.info(LOG.listening, { password: SECRET, token: SECRET, phone: PHONE } as LogFields),
    ],
    ['fields first, free text', (l) => l.write('info', { port: 1 }, `call ${PHONE}`)],
    [
      'free text in declared fields',
      (l) =>
        l.info(LOG.listening, {
          ...{ code: PHONE, route: `/c/${PHONE}`, context: `a ${SECRET}`, method: SECRET },
          ...{ tenantId: PHONE, variables: [`${PHONE}`, 'lan@spa.vn'], event: SECRET as never },
        }),
    ],
    [
      'presigned URL and DSN',
      (l) =>
        l.warn(LOG.listening, {
          ...{ url: presigned, connectionString: dsn },
          err: err(`GET ${presigned} via ${dsn}`),
        } as LogFields),
    ],
    [
      'Drizzle message with params, pg cause',
      (l) => l.error(LOG.requestFailed, failed(Object.assign(drizzleLike, { cause: pgCause }))),
    ],
    [
      'cookie header',
      (l) => l.info(LOG.listening, { headers: { cookie: 'zpsid=COOKIE' } } as LogFields),
    ],
    [
      'plain object thrown',
      (l) => l.error(LOG.requestFailed, failed({ message: SECRET, config: { url: presigned } })),
    ],
    ['thrown string', (l) => l.error(LOG.requestFailed, failed(`zpsid=COOKIE ${PHONE}`))],
    ['cyclic object', (l) => l.info(LOG.listening, cyclic as LogFields)],
    [
      'cyclic cause',
      (l) => l.error(LOG.requestFailed, failed(new Error('c', { cause: { cause: cyclic } }))),
    ],
    [
      'BigInt values',
      (l) => l.info(LOG.listening, { count: 10n, port: 1n, to: 84901234567n } as never),
    ],
    ['hostile Proxy', (l) => l.info(LOG.listening, hostile)],
    ['hostile Proxy as err', (l) => l.error(LOG.requestFailed, failed(hostile))],
    ['revoked Proxy', (l) => l.error(LOG.requestFailed, revocable.proxy)],
    ['1 MB message', (l) => l.error(LOG.requestFailed, failed(err(`${PHONE} `.repeat(100_000))))],
    [
      'Nest error(err.message, err.stack)',
      (_, n) => n.error(drizzleLike.message, drizzleLike.stack),
    ],
    ['Nest text with context', (_, n) => n.warn(`retry ${PHONE} for lan@spa.vn`, 'Zalo')],
    ['Nest object message', (_, n) => n.log({ user: { phone: PHONE, password: SECRET } })],
    ['Nest %j-style args', (_, n) => n.log('to %j', { phone: PHONE, id: 1n }, 'Ctx')],
    ['Nest cyclic param', (_, n) => n.error('x', cyclic, 'Ctx')],
    ['Nest revoked Proxy', (_, n) => n.error(revocable.proxy)],
  ])('%s: no sentinel reaches the log, nothing throws', (_name, call) => {
    const own = capture();
    const logger = createLogger('trace', own);
    const started = Date.now();
    expect(() => call(logger, new NestLogger(logger))).not.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000); // no deep walk: only declared keys are read
    expect(own.lines).toHaveLength(1);
    expect(own.lines.join('')).not.toMatch(LEAK);
    checked(own.lines);
  });

  it('counts dropped fields and keeps the valid declared ones', () => {
    const tenantId = randomUUID();
    const fields = { tenantId, statusCode: 200, durationMs: 1.6, phone: PHONE, port: -1, x: 1 };
    expect(buildFields(fields)).toEqual({
      ...{ tenantId, statusCode: 200, durationMs: 2 },
      droppedFields: 3,
    });
    const valid = { code: '23505', route: '/c/:id', method: 'GET', variables: ['DB_HOST'] };
    expect(buildFields(valid)).toEqual(valid);
  });
});

describe('HTTP platform', () => {
  const config = loadApiConfig({ ...testEnv, LOG_LEVEL: 'DEBUG' });
  const out = capture();
  let app: NestExpressApplication;
  let baseUrl: string;

  beforeAll(async () => {
    app = await createApp(config, createLogger(config.logLevel, out), [ProbeModule]);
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
      expect(linesOf(id).filter((l) => l.context === 'Probe')).toMatchObject([
        { level: 'info', msg: 'nest.log' },
        { level: 'info', msg: 'nest.log', err: { errorType: 'Object' } },
        { level: 'warn', msg: 'nest.log', err: { errorType: 'Object' } },
      ]);
      expect(accessLine(id)).toMatchObject({
        ...{ level: 'info', service: 'api', method: 'GET', route: '/probe/log' },
        ...{ statusCode: 200, durationMs: expect.any(Number) },
      });
    });

    it('accepts a sane incoming X-Request-Id', async () => {
      const headers = { 'X-Request-Id': 'abc-1.2:3_x' };
      const res = await fetch(`${baseUrl}/probe/log`, { headers });
      expect(res.headers.get(REQUEST_ID_HEADER)).toBe('abc-1.2:3_x');
      expect(accessLine('abc-1.2:3_x')).toBeDefined();
    });

    it.each([
      ['spaces', 'a b'],
      ['too long', 'x'.repeat(129)],
      ['injection', 'abc\\"}{"level":"fatal'],
      ['several values', 'a, b'],
    ])('replaces an invalid id (%s)', async (_name, value) => {
      const res = await fetch(`${baseUrl}/healthz`, { headers: { 'X-Request-Id': value } });
      expect(res.headers.get(REQUEST_ID_HEADER)).toMatch(UUID);
    });

    it('replaces a repeated header', async () => {
      const headers = new Headers([
        ['X-Request-Id', 'one'],
        ['X-Request-Id', 'two'],
      ]);
      const res = await fetch(`${baseUrl}/healthz`, { headers });
      expect(res.headers.get(REQUEST_ID_HEADER)).toMatch(UUID);
    });

    it.each([
      ['ULID', '01ARZ3NDEKTSV4RRFFQ69G5FAV'],
      ['W3C trace id', '4bf92f3577b34da6a3ce929d0e0e4736'],
      ['dashless UUIDv7', '0190f3e27a1b7c3d8e4f123456789abc'],
    ])('keeps an accepted %s request id intact in every line', async (_name, id) => {
      const res = await fetch(`${baseUrl}/probe/log`, { headers: { 'X-Request-Id': id } });
      expect(res.headers.get(REQUEST_ID_HEADER)).toBe(id);
      expect(linesOf(id)).toHaveLength(4); // three handler lines and the access line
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

    it('logs route patterns, never raw paths; unmatched requests are /:unmatched', async () => {
      const headers = { 'X-Request-Id': 'req-path' };
      await fetch(`${baseUrl}/probe/customers/by-phone/${PHONE}`, { headers });
      await fetch(`${baseUrl}/book/${TOKEN}?x=1`, { headers: { 'X-Request-Id': 'req-book' } });
      expect(accessLine('req-path')).toMatchObject({ route: '/probe/customers/by-phone/:phone' });
      expect(accessLine('req-book')).toMatchObject({ route: '/:unmatched', statusCode: 404 });
    });

    it('logs failed /healthz requests, not successful ones', async () => {
      await fetch(`${baseUrl}/healthz`, { headers: { 'X-Request-Id': 'hz-ok' } });
      await fetch(`${baseUrl}/healthz`, { method: 'POST', headers: { 'X-Request-Id': 'hz-404' } });
      expect(accessLine('hz-ok')).toBeUndefined();
      expect(accessLine('hz-404')).toMatchObject({ level: 'warn', route: '/:unmatched' });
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
        headers: { 'X-Request-Id': 'req-abort' },
      });
      setTimeout(() => controller.abort(), 50);
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(accessLine('req-abort')).toBeDefined(), { timeout: 2_000 });
      expect(accessLine('req-abort')).toMatchObject({ level: 'warn', event: 'request.aborted' });
    });
  });

  describe('Nest logger', () => {
    it.each([
      ['log', ['a'], { level: 'info', msg: 'nest.log' }],
      ['log', ['a', 'Ctx'], { msg: 'nest.log', context: 'Ctx' }],
      ['log', ['a', 'b-1'], { msg: 'nest.log', droppedFields: 1 }], // not a context: dropped
      ['log', ['a', 42, 'Ctx'], { context: 'Ctx' }],
      ['log', ['a', { id: 7 }], { err: { errorType: 'Object' } }],
      ['error', ['upload failed', new TypeError('x')], { err: { errorType: 'TypeError' } }],
      ['error', [new Error('boom')], { level: 'error', err: { errorType: 'Error' } }],
      [
        'error',
        ['a', 'Error: x\n    at f (/app/f.js:1:1)'],
        { err: { stack: 'at f (/app/f.js:1:1)' } },
      ],
      ['error', ['a', undefined, 'Ctx'], { context: 'Ctx' }],
      ['verbose', ['a', 'Ctx'], { level: 'trace', context: 'Ctx' }],
    ] as const)(
      'NestLogger.%s(%j): level, context and error fields only',
      (level, args, expected) => {
        const own = capture();
        const [message, ...rest] = args as readonly unknown[];
        new NestLogger(createLogger('trace', own))[level](message, ...rest);
        expect(checked(own.lines)).toMatchObject([expected]);
      },
    );

    it("maps Nest's own lines by context; bootstrap chatter is debug, warnings stay", () => {
      const own = capture();
      const nest = new NestLogger(createLogger('info', own));
      nest.log('Mapped {/healthz, GET} route', 'RouterExplorer');
      nest.warn('something odd', 'RouterExplorer');
      nest.error('bootstrap failed', undefined, 'ExceptionHandler');
      nest.log('Nest application successfully started', 'NestApplication');
      nest.log('x', 'constructor'); // not a Nest context: plain nest.log
      expect(checked(own.lines).map((l) => [l.level, l.msg])).toEqual([
        ['warn', 'nest.bootstrap'],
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

    it('keeps an error as type, stable code, frame locations and cause types/codes', async () => {
      const failure: unknown = await withTenant(randomUUID(), (tx) =>
        tx.execute(sql`SELECT ${'lan@spa.vn'}::text, ${PHONE}::text, 1 / 0`),
      ).catch((error: unknown) => error);
      expect(String((failure as Error).message)).toContain('params: lan@spa.vn'); // as Drizzle 0.45
      const fields = errorFields(failure);
      expect(fields).toMatchObject({
        errorType: 'DrizzleQueryError',
        stack: expect.stringMatching(/^at /),
        causes: [{ errorType: 'DatabaseError', code: '22012' }],
      });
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
      ['/probe/coded-500', 500, 'PROBE_FAILED', 'Internal Server Error', '/probe/coded-500'],
    ])('%s → %i %s', async (path, status, code, title, instance) => {
      const { res, body } = await problemOf(path, { headers: { 'X-Request-Id': 'req-42' } });
      expect(res.status).toBe(status);
      expect(res.headers.get(REQUEST_ID_HEADER)).toBe('req-42');
      const problem = { type: 'about:blank', title, status, code, instance, requestId: 'req-42' };
      expect(body).toEqual(problem);
    });

    it('keeps an explicit business code and its client-facing detail', async () => {
      const { res, body } = await problemOf('/probe/conflict');
      expect(res.status).toBe(409);
      expect(body).toMatchObject({ code: 'SLOT_TAKEN', detail: 'Khung giờ này vừa có người đặt.' });
      expect(body.requestId).toBe(res.headers.get(REQUEST_ID_HEADER));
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

    it('answers an undecodable path parameter as a 400 problem without logging the input', async () => {
      const headers = { 'X-Request-Id': 'req-decode' };
      const { res, body } = await problemOf('/probe/int/%E0%A4%A', { headers });
      expect(res.status).toBe(400);
      expect(body).toMatchObject({ code: 'BAD_REQUEST', requestId: 'req-decode' });
      expect(linesOf('req-decode').map((l) => l.level)).toEqual(['warn']);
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

    it('rethrows outside HTTP without touching a response', () => {
      const switchToHttp = vi.fn();
      const host = { getType: () => 'ws', switchToHttp } as unknown as ArgumentsHost;
      const error = new Error('ws');
      expect(() => new ProblemFilter(createLogger('silent')).catch(error, host)).toThrow(error);
      expect(switchToHttp).not.toHaveBeenCalled();
    });

    it('logs 5xx as error type, code and frames with the requestId; 4xx without', async () => {
      await fetch(`${baseUrl}/probe/sql`, { headers: { 'X-Request-Id': 'req-500' } });
      expect(linesOf('req-500').find((l) => l.msg === 'request failed')).toMatchObject({
        ...{ level: 'error', code: 'INTERNAL_ERROR' },
        err: { errorType: 'Error', code: '23505', stack: expect.stringMatching(/^at /) },
      });
      expect(out.lines.join('')).not.toMatch(/duplicate key|SELECT|Key \(phone\)/);
      expect(accessLine('req-500')).toMatchObject({ level: 'error', statusCode: 500 });

      const cause = { 'X-Request-Id': 'req-cause' };
      await fetch(`${baseUrl}/probe/customers/by-phone/${PHONE}`, { headers: cause });
      expect(linesOf('req-cause').find((l) => l.msg === 'request failed')).toMatchObject({
        err: { errorType: 'Error', causes: [{ errorType: 'Error' }] },
      });

      await fetch(`${baseUrl}/probe/s3`, { headers: { 'X-Request-Id': 'req-s3' } });
      const foreign = linesOf('req-s3').find((l) => l.msg === 'request failed');
      expect(foreign).toMatchObject({ level: 'error', code: 'INTERNAL_ERROR' });
      expect(out.lines.join('')).not.toContain('AccessDenied');

      // A DbAccessError keeps its stable code in the log only (the client sees INTERNAL_ERROR).
      await fetch(`${baseUrl}/probe/tx-aborted`, { headers: { 'X-Request-Id': 'req-tx' } });
      const tx = linesOf('req-tx').find((l) => l.msg === 'request failed');
      expect(tx).toMatchObject({ code: 'INTERNAL_ERROR', err: { code: 'TX_ABORTED' } });

      await fetch(`${baseUrl}/probe/plain-object`, { headers: { 'X-Request-Id': 'req-obj' } });
      const plain = linesOf('req-obj').find((l) => l.msg === 'request failed');
      expect(plain?.err).toEqual({ errorType: 'Object' });

      await fetch(`${baseUrl}/probe/forbidden`, { headers: { 'X-Request-Id': 'req-403' } });
      expect(linesOf('req-403').map((l) => l.msg)).not.toContain('request failed');
      expect(accessLine('req-403')).toMatchObject({ level: 'warn', statusCode: 403 });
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
