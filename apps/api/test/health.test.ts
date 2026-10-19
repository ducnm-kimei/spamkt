// Bootstrap (main() in app.module.ts) and entry (src/main.ts) tests are at the end of this file.
// HTTP test against a real Nest server listening on an ephemeral loopback port (no external calls).
// /healthz is a public, tenant-free liveness probe: it reads no tenant data and has no permission,
// so the four permission cases of definition-of-done §5 (in scope / 403 / 404 / other tenant) do not
// apply. They start with the first protected endpoint.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import 'reflect-metadata';
import {
  Controller,
  Get,
  Injectable,
  Module,
  Param,
  ParseIntPipe,
  type INestApplication,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { API_PORT, createApp, main, STARTUP_CLOSE_TIMEOUT_MS } from '../src/app.module.js';
import { type Env, loadApiConfig } from '../src/platform/config/config.module.js';
import { createLogger } from '../src/platform/logger/http-logging.js';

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
const runEntry = (env: Env) =>
  spawn(
    process.execPath,
    ['--conditions=@spamkt/source', '--import', '@swc-node/register/esm-register', 'src/main.ts'],
    { cwd: apiDir, env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] },
  );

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
});
