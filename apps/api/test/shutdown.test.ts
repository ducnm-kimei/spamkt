// Bootstrap: importing main.ts is side-effect free, main() takes injected configuration, and the
// directly executed entry (as the dev image runs it) serves /healthz and exits promptly on signals.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/platform/config/environment.js';

const apiDir = fileURLToPath(new URL('..', import.meta.url));
const SECRET = 'sentinel-Secret-9f3b';

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, 'close');
  return port;
}

const envFor = (port: number): Env => ({
  NODE_ENV: 'test',
  PORT: String(port),
  DB_PASSWORD: SECRET,
});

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

  it('reports invalid configuration as one JSON line without values', async () => {
    const { main } = await import('../src/main.js');
    const lines: [string, boolean][] = [];
    const app = await main({
      env: { NODE_ENV: 'production', PORT: SECRET, DB_PASSWORD: SECRET },
      write: (line, error) => lines.push([line, error]),
    });
    expect(app).toBeUndefined();
    expect(lines).toHaveLength(1);
    const [line, error] = lines[0] ?? ['', false];
    expect(error).toBe(true);
    expect(JSON.parse(line)).toMatchObject({ service: 'api', msg: 'startup failed' });
    expect(line).toMatch(/invalid PORT/);
    expect(line).not.toContain(SECRET);
  });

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
      // The dev image's command without --watch; the env is the child's own (not process.env).
      const child = spawn(
        process.execPath,
        [
          '--conditions=@spamkt/source',
          '--import',
          '@swc-node/register/esm-register',
          'src/main.ts',
        ],
        {
          cwd: apiDir,
          env: { PATH: process.env.PATH, ...envFor(port) },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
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
