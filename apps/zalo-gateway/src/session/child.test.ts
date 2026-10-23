// The session child entrypoint: inert on import, wired to a (fake) process, and forked for real under
// the development loader (runtime.test.ts) on paths that never reach Zalo (invariant 10).
import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createGatewayLogger } from '../logger.js';
import { openStore, runChild, throttled, type ChildProcess } from './child.js';
import { CHILD_EXIT } from './worker.js';

const TENANT = '0199c000-0000-7000-8000-000000000001';
const ACCOUNT = '0199c000-0000-7000-8000-0000000000a1';
const SCOPE = { tenantId: TENANT, channelAccountId: ACCOUNT };
const start = {
  type: 'start',
  ...SCOPE,
  account: { ...SCOPE, kind: 'zalo_personal' },
  credentials: null,
  quota: null,
};
const quiet = createGatewayLogger('fatal');
const PRODUCTION_WITHOUT_REDIS = { NODE_ENV: 'production', LOG_LEVEL: 'fatal' };

const gateway = join(dirname(fileURLToPath(import.meta.url)), '../..');
const childPath = join(gateway, 'src/session/child.ts');
const manifest = JSON.parse(readFileSync(join(gateway, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};
const LOADER = manifest.scripts
  .dev!.replace(/^node /, '')
  .split(' --watch')[0]!
  .split(' ');

function fakeProcess(args: string[], withSend = true) {
  const handlers = new Map<string, ((m?: unknown) => void)[]>();
  const sent: unknown[] = [];
  const exit = vi.fn();
  type Send = (message: unknown, callback: (err: Error | null) => void) => boolean;
  const send: Send = (message, callback) => {
    sent.push(message);
    callback(null);
    return true;
  };
  const on = (event: string, listener: (m?: unknown) => void) =>
    handlers.set(event, [...(handlers.get(event) ?? []), listener]);
  const argv = ['node', 'child.ts', ...args];
  // Only what runChild uses of `process`.
  const proc = { argv, send: withSend ? send : undefined, on, exit } as unknown as ChildProcess;
  const emit = (event: string, m?: unknown) => handlers.get(event)?.forEach((h) => h(m));
  return { proc, sent, exit, emit, handlers };
}

describe('session child entrypoint', () => {
  it('importing it activates nothing (no IPC or signal listener)', async () => {
    const events = ['message', 'disconnect', 'SIGTERM', 'SIGINT'];
    const before = events.map((e) => process.listenerCount(e));
    vi.resetModules();
    await import('./child.js');
    expect(events.map((e) => process.listenerCount(e))).toEqual(before);
  });

  it('refuses a missing or malformed scope, or no IPC channel: blocked, nothing wired', () => {
    for (const [argv, withSend] of [
      [[], true],
      [[TENANT, 'not-a-uuid'], true],
      [[TENANT, ACCOUNT], false],
    ] as const) {
      const p = fakeProcess([...argv], withSend);
      expect(runChild(p.proc, {}, {}, quiet)).toBeNull();
      expect(p.exit).toHaveBeenCalledWith(CHILD_EXIT.blocked);
      expect(p.handlers.size).toBe(0);
    }
  });

  it('reads the configuration only at start; a config fault blocks (status, then exit)', async () => {
    const open = vi.fn(() => Promise.reject(new Error('unreachable')));
    const idle = fakeProcess([TENANT, ACCOUNT]);
    runChild(idle.proc, PRODUCTION_WITHOUT_REDIS, { open }, quiet);
    idle.emit('disconnect'); // the supervisor is gone: drain and exit
    await vi.waitFor(() => expect(idle.exit).toHaveBeenCalledWith(CHILD_EXIT.stopped));
    expect(open).not.toHaveBeenCalled();

    const p = fakeProcess([TENANT, ACCOUNT]);
    runChild(p.proc, PRODUCTION_WITHOUT_REDIS, {}, quiet);
    p.emit('message', start);
    await vi.waitFor(() => expect(p.exit).toHaveBeenCalledWith(CHILD_EXIT.blocked));
    expect(p.sent).toEqual([
      expect.objectContaining({
        type: 'status',
        status: expect.objectContaining({ state: 'blocked', reason: 'config_invalid' }),
      }),
    ]);
  });

  it('opens Redis from the gateway config options (no URL), on the compose Redis', async () => {
    const store = await openStore(process.env, createGatewayLogger('fatal'));
    const key = `test:zalo:child:${randomUUID()}`;
    try {
      await expect(store.stream.xadd(key, ['k', 'v'])).resolves.toMatch(/^\d+-\d+$/);
      expect(store.stream.isReady?.()).toBe(true);
      await expect(store.raw.createGroup(key, 'gateway:test', '$')).resolves.toMatch(/-/);
    } finally {
      await store.close();
    }
  });
});

/** Forks the real child under the dev loader; resolves with its exit code and IPC messages. */
function forkChild(
  argv: string[],
  env: Record<string, string>,
  act: (c: ReturnType<typeof fork>) => void,
) {
  const child = fork(childPath, argv, {
    cwd: gateway,
    execArgv: LOADER,
    env: { PATH: process.env.PATH ?? '', ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const messages: unknown[] = [];
  let output = '';
  child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
  child.on('message', (m) => messages.push(m));
  child.on('spawn', () => act(child));
  return new Promise<{ code: number | null; messages: unknown[]; output: string }>((resolve) =>
    child.on('exit', (code) => resolve({ code, messages, output })),
  );
}

describe('throttled Redis error logs', () => {
  it('logs a code once at once, then one summary per window, then nothing when quiet', () => {
    vi.useFakeTimers();
    try {
      const lines: [string, number][] = [];
      const warn = throttled((code, count) => void lines.push([code, count]), 60_000);
      for (let i = 0; i < 30; i++) warn('ECONNREFUSED'); // one reconnect attempt each ≤2 s
      warn('ETIMEDOUT');
      expect(lines).toEqual([
        ['ECONNREFUSED', 1],
        ['ETIMEDOUT', 1],
      ]);
      vi.advanceTimersByTime(60_000);
      expect(lines.slice(2)).toEqual([['ECONNREFUSED', 29]]);
      vi.advanceTimersByTime(60_000); // quiet window: the code is forgotten
      warn('ECONNREFUSED');
      expect(lines.slice(3)).toEqual([['ECONNREFUSED', 1]]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('forked session child (development loader)', () => {
  it('exits 0 on stop and on supervisor disconnect, without starting anything', async () => {
    const stopped = await forkChild([TENANT, ACCOUNT], {}, (c) =>
      c.send({ type: 'stop', ...SCOPE }),
    );
    expect(stopped).toMatchObject({ code: CHILD_EXIT.stopped, messages: [] });
    const orphan = await forkChild([TENANT, ACCOUNT], {}, (c) => c.disconnect());
    expect(orphan.code).toBe(CHILD_EXIT.stopped);
  }, 60_000);

  it('blocks on a bad scope or a config fault at start, never reaching Zalo', async () => {
    const bad = await forkChild(['nope'], {}, () => undefined);
    expect(bad.code).toBe(CHILD_EXIT.blocked);
    const config = await forkChild([TENANT, ACCOUNT], PRODUCTION_WITHOUT_REDIS, (c) =>
      c.send(start),
    );
    expect(config.code).toBe(CHILD_EXIT.blocked);
    expect(config.messages).toEqual([
      expect.objectContaining({
        type: 'status',
        ...SCOPE,
        status: expect.objectContaining({ state: 'blocked' }),
      }),
    ]);
    expect(config.output).not.toMatch(/redis:\/\//);
  }, 60_000);
});
