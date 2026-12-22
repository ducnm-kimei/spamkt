import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { DEV_HTTP, DEV_HTTP_ORIGINS, type Env } from './config.js';
import { isDirectRun } from './entry.js';
import { createGatewayLogger, GATEWAY_LOG } from './logger.js';
import * as mainModule from './main.js';
import type { Scheduler } from './session/lifecycle.js';
import type { SupervisorMessage } from './session/ipc.js';
import { createSupervisor } from './supervisor/runtime.js';
import type { SessionChild } from './supervisor/supervisor.js';
import type { GatewayDeps, GatewayProcess } from './main.js';

const { EXIT, main } = mainModule;

const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

// tmpdir() is itself a symlink on macOS (/var → /private/var), like the case the guard must handle.
const scratch = mkdtempSync(join(tmpdir(), 'zalo-gateway-'));
const realModule = join(scratch, 'main.js');
writeFileSync(realModule, '');
writeFileSync(join(scratch, 'other.js'), '');
symlinkSync(realModule, join(scratch, 'link.js'));
symlinkSync(scratch, `${scratch}-dir`);
symlinkSync(entry, join(scratch, 'gateway.ts'));

afterAll(() => {
  rmSync(`${scratch}-dir`, { force: true });
  rmSync(scratch, { recursive: true, force: true });
});

// The dev loader (runtime.test.ts): main.ts imports ./entry.js, a `.js` specifier that plain type
// stripping cannot map to entry.ts.
const LOADER = ['--conditions=@spamkt/source', '--import', '@swc-node/register/esm-register'];
/**
 * Every source file `file` reaches through relative imports: static (single or multi-line, either
 * quote), side-effect, `export … from` and dynamic `import()`, with or without the `.js` extension.
 */
function sourceGraph(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  const specifier = /\b(?:from|import)\s*\(?\s*(['"])(\.{1,2}\/[^'"]+)\1/g;
  for (const [, , spec] of readFileSync(file, 'utf8').matchAll(specifier)) {
    const base = join(dirname(file), spec!.replace(/\.js$/, ''));
    const found = [`${base}.ts`, join(base, 'index.ts'), base].find((f) => existsSync(f));
    if (found?.endsWith('.ts')) sourceGraph(found, seen);
  }
  return seen;
}

const A = {
  tenantId: '0199e000-0000-7000-8000-000000000001',
  channelAccountId: '0199e000-0000-7000-8000-0000000000a1',
};
const devEnv = (extra: Env = {}): Env => ({
  NODE_ENV: 'development',
  ZALO_ACCOUNTS: JSON.stringify([A]),
  ZALO_DATA_DIR: join(scratch, 'data'),
  ZALO_DEV_HTTP: 'true',
  ...extra,
});

/** A fake process (signals only), supervisor and dev server; the log lines as parsed JSON. */
function harness(
  o: {
    stop?: () => Promise<{ timedOut: boolean }>;
    start?: () => void;
    dev?: () => Promise<{ close(): Promise<void> }>;
  } = {},
) {
  const proc = new EventEmitter();
  const calls: string[] = [];
  const lines: Record<string, unknown>[] = [];
  const supervisor = vi.fn(() => ({
    start: o.start ?? (() => void calls.push('start')),
    stop:
      o.stop ??
      (async () => {
        calls.push('stop');
        return { timedOut: false };
      }),
    view: () => undefined,
    send: () => Promise.reject(new Error('unused')),
  }));
  const devServer = vi.fn(async () => {
    calls.push('dev');
    return (o.dev ?? (async () => ({ close: async () => void calls.push('close') })))();
  });
  const deps: Partial<GatewayDeps> = {
    supervisor: supervisor as unknown as GatewayDeps['supervisor'],
    devServer,
    log: (level) =>
      createGatewayLogger(level, { write: (l: string) => void lines.push(JSON.parse(l)) }),
  };
  const run = (env: Env, extra: Partial<GatewayDeps> = {}) =>
    main(env, proc as unknown as GatewayProcess, { ...deps, ...extra });
  const signal = (s: NodeJS.Signals = 'SIGTERM') => proc.emit(s);
  const msgs = () => lines.map((l) => l.msg);
  return { proc, calls, lines, msgs, supervisor, devServer, run, signal };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await tick();
  expect(check()).toBe(true);
};

describe('gateway entry (main.ts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('has no side effects on import: no output, no signal handler, no timer', async () => {
    const write = vi.spyOn(process.stdout, 'write');
    const before = ['SIGTERM', 'SIGINT'].map((s) => process.listenerCount(s));
    vi.resetModules();
    const mod = await import('./main.js');
    expect(typeof mod.main).toBe('function');
    expect(write).not.toHaveBeenCalled();
    expect(['SIGTERM', 'SIGINT'].map((s) => process.listenerCount(s))).toEqual(before);
  });

  it('starts the supervisor and the dev server, then on SIGTERM stops them in order and exits 0', async () => {
    const h = harness();
    const done = h.run(devEnv());
    await until(() => h.msgs().includes(GATEWAY_LOG.started));
    expect(h.calls).toEqual(['dev', 'start']); // the page's state and port checked before any login
    expect(h.devServer).toHaveBeenCalledOnce();
    const [devDeps] = h.devServer.mock.calls[0] as unknown as Parameters<GatewayDeps['devServer']>;
    expect(devDeps.config.devHttp?.port).toBe(DEV_HTTP.port);
    expect(h.proc.listenerCount('SIGTERM')).toBe(1);
    h.signal();
    expect(await done).toBe(EXIT.ok);
    expect(h.calls).toEqual(['dev', 'start', 'stop', 'close']); // children drained, then the page
    expect(h.lines.at(-1)).toMatchObject({ msg: GATEWAY_LOG.stopped, code: 'STOPPED' });
    expect(h.lines.find((l) => l.msg === GATEWAY_LOG.started)).toMatchObject({ count: 1 });
    expect(h.proc.listenerCount('SIGTERM') + h.proc.listenerCount('SIGINT')).toBe(0);
  });

  it.each([
    ['NODE_ENV=test', devEnv({ NODE_ENV: 'test', ZALO_DEV_HTTP: undefined })],
    ['ZALO_DEV_HTTP=false', devEnv({ ZALO_DEV_HTTP: 'false' })],
    ['ZALO_DEV_HTTP unset', devEnv({ ZALO_DEV_HTTP: undefined })],
  ])('never starts the dev server with %s (SIGINT stops too)', async (_, env) => {
    const h = harness();
    const done = h.run(env);
    await until(() => h.msgs().includes(GATEWAY_LOG.started));
    h.signal('SIGINT');
    expect(await done).toBe(EXIT.ok);
    expect(h.devServer).not.toHaveBeenCalled();
    expect(h.calls).toEqual(['start', 'stop']);
  });

  it('exits 78 on an invalid configuration, naming variables only, without starting anything', async () => {
    const h = harness();
    const secret = 'zpw_sek_should_never_be_logged';
    const code = await h.run(devEnv({ ZALO_COOKIE: secret, ZALO_DATA_DIR: 'relative' }));
    expect(code).toBe(EXIT.config);
    expect(h.supervisor).not.toHaveBeenCalled();
    const invalid = h.lines.find((l) => l.msg === GATEWAY_LOG.configInvalid);
    expect(invalid?.variables).toEqual(['ZALO_COOKIE', 'ZALO_DATA_DIR']);
    expect(JSON.stringify(h.lines)).not.toContain(secret);
    expect(h.proc.listenerCount('SIGTERM')).toBe(0);
  });

  it('exits 78 in production without the database account source', async () => {
    const h = harness();
    // The real composition requires the production database account source.
    const code = await h.run(
      { NODE_ENV: 'production', REDIS_HOST: 'redis' },
      { supervisor: undefined },
    );
    expect(code).toBe(EXIT.config);
    expect(h.lines.find((l) => l.msg === GATEWAY_LOG.configInvalid)?.variables).toEqual([
      'DB_GATEWAY_PASSWORD',
    ]);
  });

  it('starts valid production DB configuration with injected dependencies and stops cleanly', async () => {
    const keyFile = join(scratch, 'production-master');
    writeFileSync(keyFile, Buffer.alloc(32, 85).toString('base64'), { mode: 0o600 });
    const h = harness();
    const done = h.run({
      NODE_ENV: 'production',
      REDIS_HOST: 'redis',
      DB_HOST: 'postgres',
      DB_NAME: 'spamkt_test',
      DB_GATEWAY_PASSWORD: 'secret',
      CRYPTO_MASTER_KEY_FILE: keyFile,
      CRYPTO_MASTER_KEY_VERSION: '1',
      ZALO_DATA_DIR: '/quota',
    });
    await until(() => h.calls.includes('start'));
    h.signal();
    expect(await done).toBe(EXIT.ok);
    expect(h.calls).toEqual(['start', 'stop']);
    expect(h.devServer).not.toHaveBeenCalled();
  });

  it('exits 1 when the dev server cannot start, before any account starts', async () => {
    const h = harness({
      dev: () => Promise.reject(Object.assign(new Error('x'), { code: 'EADDRINUSE' })),
    });
    expect(await h.run(devEnv())).toBe(EXIT.failed);
    expect(h.calls).toEqual(['dev', 'stop']); // no supervisor.start(): no Zalo login
    expect(h.lines.find((l) => l.msg === GATEWAY_LOG.startFailed)).toMatchObject({
      code: 'EADDRINUSE',
    });
  });

  it('closes the dev server when the supervisor fails to start', async () => {
    const h = harness({
      start: () => {
        throw new Error('fork');
      },
    });
    expect(await h.run(devEnv())).toBe(EXIT.failed);
    expect(h.calls).toEqual(['dev', 'stop', 'close']);
    expect(h.lines.find((l) => l.msg === GATEWAY_LOG.startFailed)).toMatchObject({
      code: 'START_FAILED',
    });
  });

  it('never starts the accounts when the signal comes during the start', async () => {
    const dev = Promise.withResolvers<{ close(): Promise<void> }>();
    const h = harness({ dev: () => dev.promise });
    const done = h.run(devEnv());
    await until(() => h.devServer.mock.calls.length === 1);
    h.signal();
    dev.resolve({ close: async () => void h.calls.push('close') });
    expect(await done).toBe(EXIT.ok);
    expect(h.calls).toEqual(['dev', 'stop', 'close']);
  });

  it('reports a real supervisor stop past its own bounds: STOP_TIMEOUT and exit 1', async () => {
    // The real composition, a child that never exits and a scheduler whose timers fire at once, so
    // the supervisor's kill and flush bounds (STOP_KILL_MS + STOP_FLUSH_MS) run out immediately.
    const children: SessionChild[] = [];
    const fork = () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4242,
        connected: true,
        send: (_m: SupervisorMessage, cb: (e: Error | null) => void) => (
          setImmediate(() => cb(null)),
          true
        ),
        kill: () => true, // ignored: the child outlives every bound
      });
      children.push(child);
      return child;
    };
    const scheduler = {
      setTimeout: (fn: () => void) => setImmediate(fn),
      clearTimeout: clearImmediate,
    };
    const h = harness();
    const env = devEnv({
      NODE_ENV: 'test',
      ZALO_DEV_HTTP: undefined,
      ZALO_DATA_DIR: join(scratch, 'real'),
    });
    const done = h.run(env, {
      supervisor: (e, o, config) =>
        createSupervisor(e, { ...o, fork, scheduler: scheduler as Scheduler }, config),
    });
    await until(() => children.length > 0 && h.msgs().includes(GATEWAY_LOG.started));
    h.signal();
    expect(await done).toBe(EXIT.failed);
    expect(h.lines).toContainEqual(
      expect.objectContaining({ msg: GATEWAY_LOG.sessionError, code: 'STOP_TIMEOUT' }),
    );
    expect(h.lines.at(-1)).toMatchObject({ msg: GATEWAY_LOG.stopped, code: 'STOP_TIMEOUT' });
  });

  it('bounds the stop: a hung supervisor gives 1 past SHUTDOWN_MS; a second signal gives up at once', async () => {
    const hung = harness({ stop: () => new Promise(() => undefined) });
    const done = hung.run(devEnv(), { shutdownMs: 20 });
    await until(() => hung.msgs().includes(GATEWAY_LOG.started));
    hung.signal();
    expect(await done).toBe(EXIT.failed);
    expect(hung.lines.at(-1)).toMatchObject({ msg: GATEWAY_LOG.stopped, code: 'STOP_TIMEOUT' });

    const forced = harness({ stop: () => new Promise(() => undefined) });
    const next = forced.run(devEnv());
    await until(() => forced.msgs().includes(GATEWAY_LOG.started));
    forced.signal();
    forced.signal('SIGINT');
    expect(await next).toBe(EXIT.failed);
    expect(forced.lines.at(-1)).toMatchObject({ code: 'STOP_FORCED' });
  });

  it('exits 1 when the stop itself fails', async () => {
    const h = harness({ stop: () => Promise.reject(new Error('boom')) });
    const done = h.run(devEnv());
    await until(() => h.msgs().includes(GATEWAY_LOG.started));
    h.signal();
    expect(await done).toBe(EXIT.failed);
    expect(h.lines.at(-1)).toMatchObject({ code: 'STOP_FAILED' });
  });

  it.each([
    ['the exact path', join(scratch, 'main.js'), true],
    ['the path without extension (node dist/main)', join(scratch, 'main'), true],
    ['a symlinked file', join(scratch, 'link.js'), true],
    ['a path through a symlinked directory', join(`${scratch}-dir`, 'main'), true],
    ['another file', join(scratch, 'other.js'), false],
    ['a missing file', join(scratch, 'missing.js'), false],
    ['no argv[1] (REPL, -e)', undefined, false],
  ])('isDirectRun: %s → %s', (_, argv1, expected) => {
    expect(isDirectRun(argv1, pathToFileURL(realModule).href)).toBe(expected);
  });

  it('keeps the entry guard out of main.ts: the session child never imports main', () => {
    const graph = sourceGraph(fileURLToPath(new URL('./session/child.ts', import.meta.url)));
    expect(graph).toContain(fileURLToPath(new URL('./entry.ts', import.meta.url)));
    expect(graph).toContain(fileURLToPath(new URL('./session/worker.ts', import.meta.url))); // walked
    expect(graph).not.toContain(entry); // not directly, not through any other module
    expect(Object.keys(mainModule)).not.toContain('isDirectRun');
  });

  /** A gateway process compiling its sources with SWC on start: seconds under load. The child is
   * killed past ENTRY_MS; the test is bounded just above it, not by the project default (30 s). */
  const ENTRY_MS = 60_000;
  const ENTRY_TEST_MS = ENTRY_MS + 5_000;
  /** Runs `path` with the dev loader; SIGTERM once it logs `gateway.started` (if `stop`). */
  const runEntry = (path: string, env: Env, stop: boolean) =>
    new Promise<{ code: number | null; msgs: unknown[] }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--no-warnings', ...LOADER, path], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, ...env },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let killed = false;
      const timer = setTimeout(() => {
        killed = true;
        child.kill('SIGKILL');
      }, ENTRY_MS);
      let out = '';
      let signalled = !stop;
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (signalled || !out.includes(`"${GATEWAY_LOG.started}"`)) return;
        signalled = true; // once: a second one would mean "stop waiting"
        child.kill('SIGTERM');
      });
      child.on('error', reject);
      // 'close', not 'exit': stdout is fully read by then, so a line is never cut by the race.
      child.on('close', (code) => {
        clearTimeout(timer);
        if (killed) {
          reject(new Error(`the gateway was killed after ${ENTRY_MS} ms; its output: ${out}`));
          return;
        }
        try {
          const lines = out.trim().split('\n');
          resolve({ code, msgs: lines.map((l) => (JSON.parse(l) as { msg: unknown }).msg) });
        } catch {
          reject(
            new Error(`the gateway (exit code ${code}) printed a line that is not JSON: ${out}`),
          );
        }
      });
    });

  it.each([
    ['its own path', entry],
    ['a symlinked entry', join(scratch, 'gateway.ts')],
    ['a symlinked directory', join(`${scratch}-dir`, 'gateway.ts')],
  ])(
    'runs as an executable via %s until SIGTERM, then exits 0',
    async (_, path) => {
      const env = {
        NODE_ENV: 'test',
        ZALO_DATA_DIR: join(scratch, 'run'),
        REDIS_HOST: '127.0.0.1',
      };
      const { code, msgs } = await runEntry(path, env, true);
      expect(msgs).toEqual([GATEWAY_LOG.started, GATEWAY_LOG.stopped]);
      expect(code).toBe(EXIT.ok);
    },
    ENTRY_TEST_MS,
  );

  it(
    'as an executable, exits 78 on its own in production',
    async () => {
      const { code, msgs } = await runEntry(entry, { NODE_ENV: 'production' }, false);
      expect(msgs).toEqual([GATEWAY_LOG.configInvalid, GATEWAY_LOG.stopped]);
      expect(code).toBe(EXIT.config);
    },
    ENTRY_TEST_MS,
  );
});

// The local Docker profile (compose.yaml, Makefile, .env.example): text checks, no Docker needed.
describe('local Docker profile', () => {
  const read = (file: string) => readFileSync(join(repoRoot, file), 'utf8');
  const compose = read('compose.yaml');
  /** A top-level service's block: its indented lines up to the next service or section. */
  const service = (name: string) => {
    const match = new RegExp(`\\n  ${name}:\\n((?:    .*\\n|\\s*\\n)+)`).exec(compose);
    expect(match, name).not.toBeNull();
    return match![1]!;
  };
  const zalo = service('zalo-gateway');
  const makefile = read('Makefile');
  const recipe = (target: string) =>
    new RegExp(`\\n${target}:[^\\n]*\\n((?:\\t.*\\n)+)`).exec(makefile)?.[1] ?? '';

  it('is opt-in: only the `zalo` profile starts the gateway; `make up` never names a profile', () => {
    expect(zalo).toMatch(/^ {4}profiles: \[zalo\]$/m);
    expect(recipe('up')).not.toContain('--profile');
    expect(recipe('zalo-spike')).toContain('--profile zalo up');
    expect(compose.match(/^ {2}zalo-gateway:$/gm)).toHaveLength(1);
  });

  it('runs as non-root on the dev image, depending on Redis only, with its own volume', () => {
    expect(zalo).toMatch(/^ {4}user: node$/m);
    expect(zalo).toContain('target: dev');
    const dependencies = /^ {4}depends_on:\n((?: {6}.+\n)+)/m.exec(zalo)?.[1];
    expect(dependencies).toBe('      redis: { condition: service_healthy }\n');
    expect(zalo).toMatch(/^ {4}volumes: \[zalodata:\/data\]$/m);
    // S2-07a supplies the gateway role; S2-07c adds the master key when DB sessions are used.
    expect(zalo).toMatch(/^ {6}<<: \[\*redis-env, \*db-location, \*db-gateway-env\]$/m);
    const gatewayEnv = /\nx-db-gateway-env: &db-gateway-env\n((?: {2}.+\n)+)/.exec(compose)?.[1];
    expect(gatewayEnv).toBe(
      '  DB_GATEWAY_USER: spa_gateway\n  DB_GATEWAY_PASSWORD: ${SPA_GATEWAY_PASSWORD:-spa-gateway-dev-only}\n',
    );
    expect(zalo).not.toMatch(
      /\*db-(?:app|relay|platform)-env|DB_(?:USER|PASSWORD|MIGRATOR_|PLATFORM_|RELAY_)|POSTGRES|CRYPTO_|\*crypto-env|\.\/apps|\.:\//,
    );
    const dockerfile = read('deploy/docker/zalo-gateway.Dockerfile');
    expect(dockerfile).toContain('install -d -o node -g node -m 0700 /data');
  });

  it('the dev image itself runs as node without --watch; Compose does not override its command', () => {
    const dockerfile = read('deploy/docker/zalo-gateway.Dockerfile');
    const dev = /\nFROM deps AS dev\n([\s\S]*?)\nFROM /.exec(dockerfile)?.[1] ?? '';
    expect(dev).toMatch(/^USER node\nCMD \["node", /m);
    expect(
      dev
        .split('\n')
        .filter((l) => !l.startsWith('#'))
        .join('\n'),
    ).not.toContain('--watch');
    expect(zalo).not.toMatch(/^ {4}(command|entrypoint):/m);
  });

  it('is never restarted by Docker and has a healthcheck for `up --wait`', () => {
    expect(zalo).toMatch(/^ {4}restart: 'no'$/m);
    expect(zalo).toMatch(/^ {4}healthcheck:\n {6}test:/m);
    expect(zalo).toContain("fetch('http://127.0.0.1:58080/')");
    expect(recipe('zalo-spike')).toContain('up -d --build --wait zalo-gateway');
  });

  it('falls back to an empty committed placeholder secret, never a host device file', () => {
    expect(compose).toContain(
      'file: ${ZALO_CREDENTIALS_KEY_HOST_FILE:-./deploy/dev/zalo-key.placeholder}',
    );
    expect(compose).not.toMatch(/file: (\$\{[^}]*:-)?\/dev\//); // no host device file
    expect(readFileSync(join(repoRoot, 'deploy/dev/zalo-key.placeholder'), 'utf8')).toBe('');
  });

  it('publishes the dev page on 127.0.0.1 only, at the container port the gateway listens on', () => {
    const ports = /^ {4}ports: (.*)$/m.exec(zalo)?.[1];
    expect(ports).toBe(`['127.0.0.1:\${ZALO_HOST_PORT:-58080}:${DEV_HTTP.port}']`);
    expect(read('deploy/docker/Caddyfile')).not.toMatch(/zalo|58080/i);
  });

  it('accepts the Host/Origin of the published port: the defaults agree everywhere', () => {
    const host = /^ZALO_HOST_PORT=(\d+)$/m.exec(read('.env.example'))?.[1];
    expect(host).toBe(String(DEV_HTTP.port));
    expect(DEV_HTTP_ORIGINS).toEqual([`http://127.0.0.1:${host}`, `http://localhost:${host}`]);
    const p = '${ZALO_HOST_PORT:-58080}';
    expect(zalo).toContain(
      `ZALO_DEV_HTTP_ORIGIN: \${ZALO_DEV_HTTP_ORIGIN:-http://127.0.0.1:${p},http://localhost:${p}}`,
    );
  });

  it('passes only the ZALO_* variables the gateway knows, the key only as a read-only secret', () => {
    const names = [...zalo.matchAll(/^ {6}(ZALO_\w+):/gm)].map((m) => m[1]).sort();
    expect(names).toEqual([
      'ZALO_ACCOUNTS',
      'ZALO_CREDENTIALS_KEY_FILE',
      'ZALO_DATA_DIR',
      'ZALO_DEAD_PIN_MAX_HOURS',
      'ZALO_DEV_HTTP',
      'ZALO_DEV_HTTP_ORIGIN',
      'ZALO_SCRIPTED_SDK_DIR',
      'ZALO_STREAM_TRIM_AGE_HOURS',
    ]);
    // Empty unless `make smoke-zalo` sets it (S2-21d): real zca-js by default.
    expect(zalo).toContain('ZALO_SCRIPTED_SDK_DIR: ${ZALO_SCRIPTED_SDK_DIR:-}');
    expect(zalo).toContain(
      'ZALO_CREDENTIALS_KEY_FILE: ${ZALO_CREDENTIALS_KEY_HOST_FILE:+/run/secrets/zalo_credentials_key}',
    );
    expect(zalo).toContain('ZALO_DEAD_PIN_MAX_HOURS: ${ZALO_DEAD_PIN_MAX_HOURS:-}');
    expect(zalo).toMatch(/^ {4}secrets: \[zalo_credentials_key\]$/m);
    expect(zalo).toContain('NODE_ENV: development');
    expect(zalo).not.toContain('--watch');
  });

  it("zalo-reset deletes only this project's gateway volume, never PostgreSQL or Redis", () => {
    const reset = recipe('zalo-reset');
    expect(reset).toContain('docker volume rm -f $(PROJECT)_zalodata');
    expect([...reset.matchAll(/volume rm[^\n]*/g)].map((m) => m[0])).toEqual([
      'volume rm -f $(PROJECT)_zalodata',
    ]);
    expect(reset).not.toMatch(/pgdata|redisdata|miniodata|down|-v\b|--volumes/);
  });

  it('zalo-token prints the token from the running gateway, never through the logs', () => {
    const token = recipe('zalo-token');
    expect(token).toContain('exec -T zalo-gateway cat /data/dev-http-token');
    expect(token).not.toContain('logs');
  });
});

// CLAUDE.md invariant 5 / ADR 0001: only this workspace may depend on zca-js, pinned to exactly
// 2.4.0 (no range; 2.2.0 until Zalo removed group history, 15/12/2026). S0-10 added it.
describe('zca-js dependency pin', () => {
  const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
  const manifests = [
    'package.json',
    ...globSync('{packages,apps}/*/package.json', { cwd: repoRoot }),
  ];
  const cases = manifests.flatMap((manifest) => FIELDS.map((field) => [manifest, field] as const));

  it.each(cases)('%s %s', (manifest, field) => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, manifest), 'utf8')) as Record<
      string,
      Record<string, string> | undefined
    >;
    const version = pkg[field]?.['zca-js'];
    if (manifest === 'apps/zalo-gateway/package.json') {
      expect([undefined, '2.4.0']).toContain(version);
    } else {
      expect(version).toBeUndefined();
    }
  });

  it('finds this workspace among the manifests', () => {
    expect(manifests).toContain('apps/zalo-gateway/package.json');
  });
});
