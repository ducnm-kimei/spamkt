// Bootstrap (main.ts) tests are at the end of this file.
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
import { createApp } from '../src/app.module.js';
import { type Env, loadApiConfig } from '../src/platform/config/environment.js';

// Explicit configuration: tests never depend on the ambient DB_* of the container.
const SECRET = 'sentinel-Secret-9f3b';
const testEnv: Env = { NODE_ENV: 'test', DB_PASSWORD: SECRET };

const urlOf = (app: INestApplication) => {
  const { port } = app.getHttpServer().address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
};

describe('GET /healthz', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  const signals = ['SIGTERM', 'SIGINT'] as const;
  const listenersBefore = signals.map((s) => process.listenerCount(s));

  beforeAll(async () => {
    app = await createApp(loadApiConfig(testEnv));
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
    expect(signals.map((s) => process.listenerCount(s))).toEqual(listenersBefore);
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

/** A server on the unspecified address (as main() binds), so its port is taken for the app too. */
async function blocker() {
  const server = createServer().listen(0);
  await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port };
}

async function freePort(): Promise<number> {
  const { server, port } = await blocker();
  server.close();
  await once(server, 'close');
  return port;
}

const runSource = (env: Env) =>
  // The dev image's command without --watch; the env is the child's own (not process.env).
  spawn(
    process.execPath,
    ['--conditions=@spamkt/source', '--import', '@swc-node/register/esm-register', 'src/main.ts'],
    { cwd: apiDir, env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] },
  );

const envFor = (port: number): Env => ({ ...testEnv, PORT: String(port) });

describe('main.ts', () => {
  const signals = ['SIGTERM', 'SIGINT'] as const;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('neither listens, writes nor registers signal handlers on import', async () => {
    const before = signals.map((s) => process.listenerCount(s));
    const write = vi.spyOn(process.stdout, 'write');
    vi.resetModules();
    const mod = await import('../src/main.js');
    expect(typeof mod.main).toBe('function');
    expect(write).not.toHaveBeenCalled();
    expect(signals.map((s) => process.listenerCount(s))).toEqual(before);
  });

  it('starts from an injected environment and installs shutdown hooks', async () => {
    const { main } = await import('../src/main.js');
    const port = await freePort();
    const lines: [string, boolean][] = [];
    const before = signals.map((s) => process.listenerCount(s));
    const app = await main({
      env: envFor(port),
      write: (line, error) => lines.push([line, error]),
    });
    try {
      expect(app).toBeDefined();
      expect(signals.map((s) => process.listenerCount(s))).toEqual(before.map((n) => n + 1));
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
      expect(lines).toEqual([
        [`${JSON.stringify({ service: 'api', msg: 'listening', port })}\n`, false],
      ]);
    } finally {
      await app?.close();
    }
    // Nest removes its signal listeners on close.
    expect(signals.map((s) => process.listenerCount(s))).toEqual(before);
  });

  it('reports invalid configuration as one JSON line without values, then exits 1', async () => {
    const { main } = await import('../src/main.js');
    const lines: [string, boolean][] = [];
    const exit = vi.fn();
    const app = await main({
      env: { NODE_ENV: 'production', PORT: SECRET, DB_PASSWORD: SECRET },
      write: (line, error) => lines.push([line, error]),
      exit,
    });
    expect(app).toBeUndefined();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(lines).toHaveLength(1);
    const [line, error] = lines[0] ?? ['', false];
    expect(error).toBe(true);
    expect(JSON.parse(line)).toMatchObject({ service: 'api', msg: 'startup failed' });
    expect(line).toMatch(/invalid PORT/);
    expect(line).not.toContain(SECRET);
  });

  it('exits 1 within the close timeout when a built app fails to start and never closes', async () => {
    const { main, STARTUP_CLOSE_TIMEOUT_MS } = await import('../src/main.js');
    const { server, port } = await blocker();
    let built: NestExpressApplication | undefined;
    const exit = vi.fn();
    try {
      const started = Date.now();
      await main({
        env: envFor(port), // taken: listen() fails after the app (and its handles) exist
        write: () => undefined,
        exit,
        build: async (config) => {
          built = await createApp(config);
          vi.spyOn(built, 'close').mockReturnValue(new Promise(() => undefined)); // hangs
          return built;
        },
      });
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(Date.now() - started).toBeLessThan(STARTUP_CLOSE_TIMEOUT_MS + 1_000);
    } finally {
      vi.restoreAllMocks();
      await built?.close();
      server.close();
    }
  });

  it('a failed direct run exits 1 promptly', async () => {
    const { server, port } = await blocker();
    try {
      const child = runSource(envFor(port));
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      const started = Date.now();
      const [code] = (await once(child, 'exit')) as [number | null];
      expect(code).toBe(1);
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(stderr).toContain('"msg":"startup failed"');
      expect(stderr).toContain('EADDRINUSE');
    } finally {
      server.close();
    }
  }, 30_000);

  it('isDirectRun only matches the module itself', async () => {
    const { isDirectRun } = await import('../src/main.js');
    const self = new URL('../src/main.ts', import.meta.url);
    expect(isDirectRun(fileURLToPath(self), self.href)).toBe(true);
    expect(isDirectRun(fileURLToPath(self).replace(/\.ts$/, ''), self.href)).toBe(true);
    expect(isDirectRun(undefined, self.href)).toBe(false);
    expect(
      isDirectRun(fileURLToPath(new URL('../src/app.module.ts', import.meta.url)), self.href),
    ).toBe(false);
  });

  it.each(signals)(
    'direct source run serves /healthz and exits promptly on %s',
    async (signal) => {
      const port = await freePort();
      const child = runSource(envFor(port));
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
      const exited = once(child, 'exit');
      try {
        await vi.waitFor(() => expect(output).toContain('"msg":"listening"'), {
          timeout: 20_000,
          interval: 100,
        });
        expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
        const started = Date.now();
        child.kill(signal);
        const [code, by] = (await exited) as [number | null, NodeJS.Signals | null];
        // Nest closes the server, then re-raises the signal to terminate the process.
        expect({ code, by }).toEqual({ code: null, by: signal });
        expect(Date.now() - started).toBeLessThan(5_000);
        await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    },
    30_000,
  );
});
