// Bootstrap (main() in app.module.ts) and entry (src/main.ts) tests come next, then the HTTP
// platform (request id, logging, redaction, problem responses) at the end of this file.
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
import {
  createLogger,
  NestPinoLogger,
  REQUEST_ID_HEADER,
} from '../src/platform/logger/http-logging.js';
import { REDACTED, serializeError } from '../src/platform/logger/redact.js';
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
      const listening = { service: 'api', level: 'info', msg: 'listening', port, nodeEnv: 'test' };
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
    });
    expect(line).toMatch(/missing DB_NAME; invalid DB_PORT/);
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
    expect(out.lines.join('')).not.toContain(PHONE);
  });

  it('logs a failed NestFactory.create once, as fatal (no second ExceptionHandler error)', async () => {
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
      { level: 'fatal', msg: 'startup failed', err: { message: 'broken provider xxx567' } },
    ]);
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
    expect(stdout).toContain('missing DB_HOST, DB_NAME');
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
    // 1 MB of lines before it cannot leave through the async stdout pipe before the signal lands.
    const script = `
      import { createApp, main } from './src/app.module.js';
      const hook = (logger) => () => {
        for (let i = 0; i < 100; i++) logger.info({ pad: 'x'.repeat(10_000) }, 'filler');
        logger.info('hook ran');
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
      expect(stdout).toContain('"msg":"hook ran"');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// HTTP platform: request correlation, JSON logs with redaction, and RFC 9457 problem responses.
// createApp() with probe routes (test-only, no tenant data); logs captured from the pino stream.
const PHONE = '0901234567';
const TOKEN = 'bk7Qz2xLm9Pw4Rt8Yv3Nc6Hd'; // a booking-link-like token
const SQL =
  'duplicate key value violates unique constraint "customers_pkey" SELECT * FROM customers';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

class CustomerDto {
  constructor(
    readonly name: string,
    readonly phone: string,
    readonly allergies: string[],
  ) {}
}

@Controller('probe')
class ProbeController {
  private readonly log = new Logger('Probe');

  @Get('log')
  logged() {
    this.log.log('handler ran');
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
    // An SDK-style thrown non-Error: only the allowlisted fields may reach the log.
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

  /** The log lines of one request. */
  const linesOf = (requestId: string) => out.parsed().filter((l) => l.requestId === requestId);
  const accessLine = (requestId: string) => linesOf(requestId).find((l) => 'durationMs' in l);

  describe('request id', () => {
    it('generates a UUID, echoes it and binds it to every log line of the request', async () => {
      const res = await fetch(`${baseUrl}/probe/log`);
      const id = res.headers.get(REQUEST_ID_HEADER) ?? '';
      expect(id).toMatch(UUID);
      expect(linesOf(id).find((l) => l.msg === 'handler ran')).toMatchObject({ context: 'Probe' });
      expect(accessLine(id)).toMatchObject({
        level: 'info',
        service: 'api',
        req: { method: 'GET', route: '/probe/log' },
        res: { statusCode: 200 },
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

    it('replaces a phone-shaped incoming id (child bindings are not redacted)', async () => {
      for (const id of [PHONE, '84901234567', 'call-0901234567']) {
        const res = await fetch(`${baseUrl}/healthz`, { headers: { 'X-Request-Id': id } });
        expect(res.headers.get(REQUEST_ID_HEADER)).toMatch(UUID);
      }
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

  describe('logging', () => {
    it('writes JSON lines only, without headers, query values or bodies', async () => {
      const headers = { Authorization: `Bearer ${SECRET}`, Cookie: `sid=${SECRET}`, 'X-Body': 'x' };
      await fetch(`${baseUrl}/probe/int/1?phone=${PHONE}&token=${SECRET}`, { headers });
      const body = JSON.stringify({ password: SECRET, phone: PHONE });
      const json = { 'Content-Type': 'application/json' };
      await fetch(`${baseUrl}/healthz`, { method: 'POST', body, headers: json });
      expect(out.lines.length).toBe(2);
      const forbidden = `${SECRET}|${PHONE}|Bearer|sid=|x-body|"query"|"headers"`;
      expect(out.lines.join('')).not.toMatch(new RegExp(forbidden, 'i'));
    });

    it('redacts secrets, phones and header values that a handler logs', async () => {
      await fetch(`${baseUrl}/probe/log?phone=${PHONE}&token=${SECRET}`, {
        headers: { Authorization: `Bearer ${SECRET}`, Cookie: `sid=${SECRET}`, 'X-Body': 'x' },
      });
      await fetch(`${baseUrl}/probe/boom`, { headers: { 'X-Request-Id': 'req-boom' } });
      const body = JSON.stringify({ password: SECRET, phone: PHONE });
      const json = { 'Content-Type': 'application/json' };
      await fetch(`${baseUrl}/healthz`, { method: 'POST', body, headers: json });
      expect(out.lines.length).toBeGreaterThan(3);
      const output = out.lines.join('');
      expect(output).not.toContain(PHONE);
      expect(output).toContain(REDACTED);
      // Accepted exception (redact.ts header): a secret inside a real Error's message stays in
      // err.message/err.stack of the server-side 500 line. Every other line is free of it.
      const boom = linesOf('req-boom').find((l) => l.msg === 'request failed');
      expect(boom?.err).toMatchObject({ message: `boom ${SECRET}` });
      const others = out.lines.filter((l) => !l.includes('"msg":"request failed"'));
      expect(others.join('')).not.toContain(SECRET);
      // Header values never appear; header names only where a handler logged them (redacted).
      expect(output).not.toMatch(/Bearer|sid=|x-body|"query"|"headers":\{"(?!authorization)/i);
    });

    it('logs route patterns, never raw path params', async () => {
      const headers = { 'X-Request-Id': 'req-path' };
      await fetch(`${baseUrl}/probe/customers/by-phone/${PHONE}`, { headers });
      await fetch(`${baseUrl}/book/${TOKEN}?x=1`, { headers: { 'X-Request-Id': 'req-book' } });
      expect(accessLine('req-path')).toMatchObject({
        req: { route: '/probe/customers/by-phone/:phone' },
      });
      expect(accessLine('req-book')).toMatchObject({ req: { route: '/:param/:param' } });
      const failure = linesOf('req-path').find((l) => l.msg === 'request failed');
      expect(failure?.err).toMatchObject({
        message: 'lookup failed for xxx567',
        cause: { message: 'retry xxx567 later' },
      });
      expect(out.lines.join('')).not.toContain(TOKEN);
      expect(out.lines.join('')).not.toContain(PHONE);
    });

    it('logs failed /healthz requests, not successful ones', async () => {
      await fetch(`${baseUrl}/healthz`, { headers: { 'X-Request-Id': 'hz-ok' } });
      await fetch(`${baseUrl}/healthz`, { method: 'POST', headers: { 'X-Request-Id': 'hz-404' } });
      expect(accessLine('hz-ok')).toBeUndefined();
      expect(accessLine('hz-404')).toMatchObject({ level: 'warn', req: { route: '/healthz' } });
    });

    it('never serializes the database password of a logged config', () => {
      const own = capture();
      const logger = createLogger('info', own);
      logger.info({ config }, 'config');
      logger.info({ db: { ...config.database } });
      logger.info({ DB_PASSWORD: SECRET, nested: [{ secretKey: SECRET }] });
      expect(own.lines).toHaveLength(3);
      expect(own.lines.join('')).not.toContain(SECRET);
    });

    it('scrubs phones in values, nested arrays, messages, Nest objects and deep values', () => {
      const own = capture();
      const logger = createLogger('info', own);
      const deep = { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } };
      logger.info({
        remark: `khach goi ${PHONE}`,
        list: [[`a ${PHONE}`]],
        dto: new CustomerDto('Lan', PHONE, ['penicillin']),
        deep,
      });
      logger.info(`sent to ${PHONE}`);
      logger.info({ n: 1 }, `sent to ${PHONE} (%s)`, PHONE);
      new NestPinoLogger(logger).log({ remark: `goi ${PHONE}` }, 'Probe');
      new NestPinoLogger(logger).warn(`goi ${PHONE}`, 'Probe');
      expect(own.lines).toHaveLength(5);
      expect(own.lines.join('')).not.toContain(PHONE);
      expect(own.parsed()[0]).toMatchObject({
        remark: 'khach goi xxx567',
        list: [['a xxx567']],
        dto: { name: 'Lan', phone: REDACTED, allergies: REDACTED },
        deep: { a: { b: { c: { d: { e: { f: { g: '[Truncated]' } } } } } } },
      });
      expect(own.parsed()[1]?.msg).toBe('sent to xxx567');
    });

    it('scrubs msg taken from an Error logged without a message', () => {
      const own = capture();
      const logger = createLogger('info', own);
      const error = new Error(`Zalo user ${PHONE} not found`);
      new NestPinoLogger(logger).error(error);
      logger.error(error);
      logger.error({ err: new AggregateError([new Error(`call ${PHONE}`)]) });
      expect(own.lines).toHaveLength(3);
      expect(own.lines.join('')).not.toContain(PHONE);
      const [nest, direct, aggregate] = own.parsed();
      expect(nest).toMatchObject({ msg: 'Zalo user xxx567 not found', level: 'error' });
      expect(direct).toMatchObject({ msg: 'Zalo user xxx567 not found' });
      expect(direct?.err).toMatchObject({ type: 'Error', message: 'Zalo user xxx567 not found' });
      expect(aggregate?.err).toMatchObject({
        type: 'AggregateError',
        errors: [{ message: 'call xxx567' }],
      });
    });

    it.each(['%j', '%o', '%O'])('redacts objects interpolated with %s', (format) => {
      const own = capture();
      // A runtime format string: pino's typings only check literal ones.
      const logger = createLogger('info', own);
      const info = logger.info.bind(logger) as (...args: unknown[]) => void;
      info(`send ${format}`, { phone: PHONE, cookie: SECRET, to: `+84 ${PHONE.slice(1)}` });
      info({ n: 1 }, `send ${format}`, { vapidPrivateKey: SECRET });
      const output = own.lines.join('');
      expect(output).not.toContain(PHONE);
      expect(output).not.toContain(PHONE.slice(1));
      expect(output).not.toContain(SECRET);
      expect(own.parsed()[0]?.msg).toContain(REDACTED);
    });

    it('interpolates Errors and Maps (not as {}) and never throws from a hostile toJSON', () => {
      const own = capture();
      const logger = createLogger('info', own);
      const error = logger.error.bind(logger) as (...args: unknown[]) => void;
      error('send failed: %o', new Error(`no Zalo user ${PHONE}`));
      error('map %j', new Map([['token', SECRET]]));
      const hostile = {
        toJSON: () => {
          throw new Error('toJSON');
        },
      };
      expect(() => error('bad %j', hostile)).not.toThrow();
      const [err, map, bad] = own.parsed().map((l) => String(l.msg));
      expect(err).toContain('no Zalo user xxx567');
      expect(map).toContain(REDACTED);
      expect(bad).toContain('[Unserializable]');
      expect(own.lines.join('')).not.toContain(SECRET);
    });

    it('prints an Error given to %s as "Error: message", masked', () => {
      const own = capture();
      const logger = createLogger('info', own);
      logger.error('send failed: %s', new Error(`no Zalo user ${PHONE}`));
      expect(own.parsed()[0]?.msg).toBe('send failed: Error: no Zalo user xxx567');
    });

    it('never logs a pg error detail (an email) given as a param or under any key', () => {
      const own = capture();
      const logger = createLogger('info', own);
      const pgErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
        detail: 'Key (email)=(lan@spa.vn) already exists',
        where: `SQL function for ${PHONE}`,
      });
      new NestPinoLogger(logger).error('insert failed', pgErr);
      logger.warn({ error: pgErr, job: { cause: pgErr } }, 'retrying');
      logger.warn('insert failed %j', pgErr);
      expect(own.lines).toHaveLength(3);
      expect(own.lines.join('')).not.toMatch(/lan@spa|"detail"|"where"/);
      expect(own.lines.join('')).not.toContain(PHONE);
      expect(own.parsed()[0]).toMatchObject({ params: [{ type: 'Error', code: '23505' }] });
      expect(own.parsed()[1]).toMatchObject({ error: { code: '23505' }, job: { cause: {} } });
    });

    it.each([
      ['ULID', '01ARZ3NDEKTSV4RRFFQ69G5FAV'],
      ['W3C trace id', '4bf92f3577b34da6a3ce929d0e0e4736'],
      ['dashless UUIDv7', '0190f3e27a1b7c3d8e4f123456789abc'],
    ])('keeps an accepted %s request id intact in every line', async (_name, id) => {
      const res = await fetch(`${baseUrl}/probe/log`, { headers: { 'X-Request-Id': id } });
      expect(res.headers.get(REQUEST_ID_HEADER)).toBe(id);
      // The handler's line and the access line both carry the id unchanged.
      expect(linesOf(id).map((l) => l.msg)).toEqual(expect.arrayContaining(['handler ran']));
      expect(accessLine(id)).toBeDefined();
      expect(out.lines.join('')).not.toContain(`"requestId":"${REDACTED}"`);
    });

    it('logs a request the client aborted as warn with aborted: true', async () => {
      const controller = new AbortController();
      const pending = fetch(`${baseUrl}/probe/slow`, {
        signal: controller.signal,
        headers: { 'X-Request-Id': 'req-abort' },
      });
      setTimeout(() => controller.abort(), 50);
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(accessLine('req-abort')).toBeDefined(), { timeout: 2_000 });
      expect(accessLine('req-abort')).toMatchObject({ level: 'warn', aborted: true });
    });

    it('serializes any thrown value through the allowlist, causes included', () => {
      const cause = { password: SECRET, message: 'inner', code: 'E1' };
      const error = new Error('outer', { cause });
      expect(serializeError(error)).toMatchObject({
        type: 'Error',
        message: 'outer',
        cause: { type: 'Object', message: REDACTED, code: 'E1' }, // not a real Error
      });
      expect(JSON.stringify(serializeError(error))).not.toContain(SECRET);
      expect(serializeError(`thrown ${PHONE}`)).toEqual({
        type: 'string',
        message: 'thrown xxx567',
      });
      expect(serializeError(42)).toEqual({ type: 'number' });
      const hostile = new Proxy(
        {},
        {
          get: () => {
            throw new Error('getter');
          },
        },
      );
      expect(serializeError(hostile)).toEqual({ type: 'Unserializable' });
      const { proxy: revoked, revoke } = Proxy.revocable({}, {});
      revoke(); // `instanceof` on it throws
      expect(serializeError(revoked)).toEqual({ type: 'Unserializable' });
      expect(serializeError(new Error('x', { cause: revoked })).cause).toEqual({
        type: 'Unserializable',
      });
      let deep: unknown = 'root';
      for (let i = 0; i < 10; i++) deep = new Error(`level ${i}`, { cause: deep });
      expect(JSON.stringify(serializeError(deep)).match(/"type"/g)).toHaveLength(5);
    });

    it('cuts the bound values out of a real DrizzleQueryError (message, stack)', async () => {
      const failed: unknown = await withTenant(randomUUID(), (tx) =>
        tx.execute(sql`SELECT ${'lan@spa.vn'}::text, ${PHONE}::text, 1 / 0`),
      ).catch((error: unknown) => error);
      expect(String((failed as Error).message)).toContain('params: lan@spa.vn'); // as Drizzle 0.45 does
      const serialized = serializeError(failed);
      expect(serialized).toMatchObject({
        message: expect.stringMatching(/^Failed query: SELECT \$1::text, \$2::text, 1 \/ 0$/),
        stack: expect.stringMatching(/^Error: Failed query: SELECT .*\n\s+at /s),
        cause: { message: 'division by zero', code: '22012' },
      });
      const json = JSON.stringify(serialized);
      expect(json).not.toMatch(/lan@spa\.vn|params:|"params"|"query"/);
      expect(json).not.toContain(PHONE);
      // The same through a logger: no `query`/`params` field, no bound value.
      const own = capture();
      createLogger('info', own).error({ err: failed }, 'request failed');
      expect(own.lines.join('')).not.toMatch(new RegExp(`lan@spa|${PHONE}|"params"|"query"`));
    });

    it('never throws on a hostile object message (revoked Proxy)', () => {
      const own = capture();
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      expect(() => new NestPinoLogger(createLogger('info', own)).error(proxy)).not.toThrow();
      expect(own.parsed()).toMatchObject([{ level: 'error', data: '[Unserializable]' }]);
    });

    it.each([
      ['log', ['a'], { msg: 'a' }],
      ['log', ['a', 'Ctx'], { msg: 'a', context: 'Ctx' }],
      ['log', ['a', 'b-1'], { msg: 'a', context: 'b-1' }], // as ConsoleLogger: trailing string
      ['log', ['a', 42, 'Ctx'], { msg: 'a', params: [42], context: 'Ctx' }],
      ['log', ['a', { id: 7, phone: PHONE }], { msg: 'a', params: [{ id: 7, phone: REDACTED }] }],
      ['error', ['upload failed', new Error('x')], { params: [{ type: 'Error', message: 'x' }] }],
      ['error', [new Error('boom')], { msg: 'boom', err: { type: 'Error', message: 'boom' } }],
      [
        'warn',
        [{ message: 'sdk', config: { headers: { authorization: SECRET } } }],
        { data: { message: REDACTED, config: { headers: { authorization: REDACTED } } } },
      ],
      ['warn', ['a', 'b', 'Ctx'], { msg: 'a', params: ['b'], context: 'Ctx' }],
      ['log', ['a', undefined, 'Ctx'], { msg: 'a', context: 'Ctx' }],
      ['error', ['a', 'Error: x\n    at f (f.js:1:1)'], { stack: 'Error: x\n    at f (f.js:1:1)' }],
      ['error', ['a', 'st', 'Ctx'], { msg: 'a', stack: 'st', context: 'Ctx' }],
      ['error', ['a', undefined, 'Ctx'], { msg: 'a', context: 'Ctx' }],
      ['error', ['a', 'Ctx'], { msg: 'a', context: 'Ctx' }],
    ] as const)('NestPinoLogger.%s(%j) keeps ConsoleLogger semantics', (level, args, expected) => {
      const own = capture();
      const [message, ...rest] = args as readonly unknown[];
      new NestPinoLogger(createLogger('info', own))[level](message, ...rest);
      const line = own.parsed()[0] ?? {};
      expect(line).toMatchObject(expected);
      expect(own.lines.join('')).not.toContain(SECRET);
      for (const key of ['context', 'params', 'stack'] as const) {
        if (!(key in expected)) expect(line).not.toHaveProperty(key);
      }
    });

    it('logs an idle database client error through the shared logger, SQLSTATE only', async () => {
      vi.resetModules();
      const db = await import('../src/platform/db/index.js');
      const own = capture();
      db.openDatabase(createLogger('info', own));
      try {
        const pid = await db.withTenant(randomUUID(), async (tx) => {
          const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          return rows[0]?.pid;
        });
        // The connection is idle in the pool now; ending its backend makes pg emit 'error'.
        await onFreshConnection((query) => query('SELECT pg_terminate_backend($1)', [pid]));
        await vi.waitFor(() => expect(own.parsed()).toHaveLength(1), { timeout: 5_000 });
        expect(own.parsed()[0]).toMatchObject({
          level: 'error',
          service: 'api',
          msg: 'idle database client error',
          code: '57P01',
        });
        expect(Object.keys(own.parsed()[0] ?? {}).sort()).toEqual(
          ['code', 'level', 'msg', 'service', 'time'].sort(),
        );
      } finally {
        await db.closeDatabase();
      }
    });

    it('forgets the app logger on closeDatabase: a later pool without one writes to stderr', async () => {
      vi.resetModules();
      const db = await import('../src/platform/db/index.js');
      const own = capture();
      db.openDatabase(createLogger('info', own));
      await db.closeDatabase();
      db.openDatabase();
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const pid = await db.withTenant(randomUUID(), async (tx) => {
          const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          return rows[0]?.pid;
        });
        await onFreshConnection((query) => query('SELECT pg_terminate_backend($1)', [pid]));
        const written = () => stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
        await vi.waitFor(() => expect(written()).toContain('idle database client error'), {
          timeout: 5_000,
        });
        expect(own.lines).toEqual([]);
      } finally {
        stderr.mockRestore();
        await db.closeDatabase();
      }
    });

    it("keeps Nest's bootstrap chatter out of info, but not its warnings", () => {
      const own = capture();
      const nest = new NestPinoLogger(createLogger('info', own));
      nest.log('Mapped {/healthz, GET} route', 'RouterExplorer');
      nest.warn('something odd', 'RouterExplorer');
      nest.error('bootstrap failed', undefined, 'ExceptionHandler'); // main() logs it as fatal
      nest.log('Nest application successfully started', 'NestApplication');
      expect(own.parsed().map((l) => [l.level, l.msg])).toEqual([
        ['warn', 'something odd'],
        ['info', 'Nest application successfully started'],
      ]);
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
      // Unmatched: only a first segment that starts a registered route survives.
      ['/api/nope?x=1', 404, 'NOT_FOUND', 'Not Found', '/:param/:param'],
      [`/${PHONE}`, 404, 'NOT_FOUND', 'Not Found', '/:param'],
      ['/0912345678', 404, 'NOT_FOUND', 'Not Found', '/:param'],
      ['/lan@spa.vn', 404, 'NOT_FOUND', 'Not Found', '/:param'],
      ['/nguyen-van-a', 404, 'NOT_FOUND', 'Not Found', '/:param'],
      [`/customers/by-phone/${PHONE}`, 404, 'NOT_FOUND', 'Not Found', '/:param/:param/:param'],
      ['/customers/lan@spa.vn', 404, 'NOT_FOUND', 'Not Found', '/:param/:param'],
      ['/khach/nguyen-van-a/', 404, 'NOT_FOUND', 'Not Found', '/:param/:param/'],
      ['/probe/lan@spa.vn', 404, 'NOT_FOUND', 'Not Found', '/probe/:param'],
      [`/healthz/${PHONE}`, 404, 'NOT_FOUND', 'Not Found', '/healthz/:param'],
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

    it('logs 5xx with stack and requestId server side; 4xx without an error entry', async () => {
      await fetch(`${baseUrl}/probe/sql`, { headers: { 'X-Request-Id': 'req-500' } });
      const failure = linesOf('req-500').find((l) => l.msg === 'request failed');
      expect(failure).toMatchObject({ level: 'error', code: 'INTERNAL_ERROR' });
      expect(failure?.err).toMatchObject({ type: 'Error', code: '23505' });
      expect((failure?.err as { stack?: string }).stack).toContain(SQL);
      expect(out.lines.join('')).not.toContain(PHONE); // the driver's `detail` is not logged
      expect(accessLine('req-500')).toMatchObject({ level: 'error', res: { statusCode: 500 } });

      await fetch(`${baseUrl}/probe/s3`, { headers: { 'X-Request-Id': 'req-s3' } });
      const foreign = linesOf('req-s3').find((l) => l.msg === 'request failed');
      expect(foreign).toMatchObject({ level: 'error', code: 'INTERNAL_ERROR' });
      expect((foreign?.err as { stack?: string }).stack).toContain('AccessDenied for xxx567');

      // A DbAccessError keeps its stable code in the log only (the client sees INTERNAL_ERROR).
      await fetch(`${baseUrl}/probe/tx-aborted`, { headers: { 'X-Request-Id': 'req-tx' } });
      const tx = linesOf('req-tx').find((l) => l.msg === 'request failed');
      expect(tx).toMatchObject({ code: 'INTERNAL_ERROR', err: { code: 'TX_ABORTED' } });

      await fetch(`${baseUrl}/probe/plain-object`, { headers: { 'X-Request-Id': 'req-obj' } });
      const plain = linesOf('req-obj').find((l) => l.msg === 'request failed');
      expect(plain?.err).toEqual({ type: 'Object', message: REDACTED }); // not a real Error
      expect(out.lines.join('')).not.toContain(SECRET);

      await fetch(`${baseUrl}/probe/forbidden`, { headers: { 'X-Request-Id': 'req-403' } });
      expect(linesOf('req-403').map((l) => l.msg)).not.toContain('request failed');
      expect(accessLine('req-403')).toMatchObject({ level: 'warn', res: { statusCode: 403 } });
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
