// The composed supervisor with the real development stores (a temp ZALO_DATA_DIR, a 0600 key file)
// and a fake fork: credentials reach the child only in `start`, are saved sealed and come back after
// a supervisor restart; quota is acknowledged once stored; a terminal account stays down.
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventually } from '@spamkt/shared/testing/eventually';
import { afterAll, describe, expect, it } from 'vitest';
import { GatewayConfigError, loadGatewayConfig } from '../config.js';
import { createGatewayLogger } from '../logger.js';
import type { SupervisorMessage } from '../session/ipc.js';
import { CHILD_EXIT } from '../session/worker.js';
import { CHILD_MODULE, childEnv, createSupervisor } from './runtime.js';
import type { SessionChild } from './supervisor.js';

const A = {
  tenantId: '0199d000-0000-7000-8000-000000000001',
  channelAccountId: '0199d000-0000-7000-8000-0000000000a1',
};
const COOKIE = 'zpw_sek_runtime_cookie';
const CREDS = { imei: 'imei-1', userAgent: 'UA/1', cookie: [{ key: 'zpw_sek', value: COOKIE }] };
const dir = mkdtempSync(join(tmpdir(), 'gateway-supervisor-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const keyFile = join(dir, 'key');
writeFileSync(keyFile, randomBytes(32).toString('base64'), { mode: 0o600 });
const env = {
  NODE_ENV: 'test',
  ZALO_ACCOUNTS: JSON.stringify([A]),
  ZALO_DATA_DIR: join(dir, 'data'),
  ZALO_CREDENTIALS_KEY_FILE: keyFile,
};

class FakeChild extends EventEmitter implements SessionChild {
  readonly sent: SupervisorMessage[] = [];
  connected = true;
  pid = 4242;
  send(message: SupervisorMessage, callback: (error: Error | null) => void): boolean {
    this.sent.push(message);
    queueMicrotask(() => callback(null));
    return true;
  }
  kill(): boolean {
    return true;
  }
  exit(code: number): void {
    this.connected = false;
    this.emit('disconnect');
    this.emit('exit', code, null);
  }
}

// Waits for a condition the supervisor reaches through real file IO (the first quota reservation
// creates quota/ and fsyncs the file and its directories): idle it takes milliseconds, under IO load
// seconds. The shared EVENTUALLY_MS bound (10 s), not a fixed ~1 s polling budget (#211).
const until = (check: () => boolean) => eventually(() => expect(check()).toBe(true));

function boot() {
  const children: FakeChild[] = [];
  const fork = () => {
    const child = new FakeChild();
    children.push(child);
    return child;
  };
  const supervisor = createSupervisor(env, { fork, log: createGatewayLogger('silent') });
  supervisor.start();
  return { supervisor, children };
}

describe('createSupervisor', () => {
  it('forks the session child module of this build', () => {
    expect(CHILD_MODULE).toMatch(/[/\\]session[/\\]child\.(ts|js)$/);
    expect(existsSync(CHILD_MODULE)).toBe(true);
  });

  it('refuses production (no development stores) and an invalid configuration', () => {
    expect(() => createSupervisor({ REDIS_HOST: 'redis' })).toThrow(GatewayConfigError);
    expect(() => createSupervisor({ NODE_ENV: 'test', ZALO_ACCOUNTS: '[1]' })).toThrow(
      'ZALO_ACCOUNTS',
    );
  });

  it('gives the child only what it reads: never the key file or the account list', () => {
    const parent = {
      ...env,
      REDIS_HOST: 'redis',
      REDIS_PASSWORD: 'pw',
      ZALO_DEV_HTTP: 'true',
      DATABASE_URL: 'postgres://secret',
    };
    expect(childEnv(parent)).toEqual({
      NODE_ENV: 'test',
      REDIS_HOST: 'redis',
      REDIS_PASSWORD: 'pw',
    });
  });

  it('passes the configured trim age to the child configuration', () => {
    const parent = { ...env, ZALO_STREAM_TRIM_AGE_HOURS: '720', ZALO_DEAD_PIN_MAX_HOURS: '2160' };
    const child = childEnv(parent);
    expect(child.ZALO_STREAM_TRIM_AGE_HOURS).toBe('720');
    expect(child.ZALO_DEAD_PIN_MAX_HOURS).toBe('2160');
    expect(loadGatewayConfig(child).deadPinMaxMs).toBe(2160 * 3_600_000);
    expect(loadGatewayConfig(child).streamTrimAgeMs).toBe(720 * 3_600_000);
  });

  it('passes the non-secret runtime (PATH, HOME, TMPDIR, extra CA), never a proxy URL', () => {
    const runtime = {
      PATH: '/usr/bin',
      HOME: '/home/node',
      TMPDIR: '/tmp',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/extra.pem',
    };
    const proxy = 'http://user:pass@proxy:3128'; // may carry credentials
    const child = childEnv({
      ...env,
      ...runtime,
      ...{ HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'redis', NODE_USE_ENV_PROXY: '1' },
      ...{ http_proxy: proxy, https_proxy: proxy, no_proxy: 'redis' },
      AWS_SECRET_ACCESS_KEY: 's',
      NODE_OPTIONS: '-r x',
    });
    expect(child).toEqual({ NODE_ENV: 'test', ...runtime });
    expect(child).not.toHaveProperty('ZALO_CREDENTIALS_KEY_FILE');
    expect(child).not.toHaveProperty('ZALO_ACCOUNTS');
  });

  it('builds no default that is overridden (no key file read)', () => {
    const badKey = { ...env, ZALO_CREDENTIALS_KEY_FILE: join(dir, 'missing-key') };
    const credentials = { load: async () => null, save: async () => undefined };
    const log = createGatewayLogger('silent');
    expect(() => createSupervisor(badKey, { credentials, log })).not.toThrow();
  });

  it('saves credentials sealed, restores them after a restart, records quota durably', async () => {
    const first = boot();
    await until(() => first.children[0]?.sent.length === 1);
    const child = first.children[0]!;
    expect(child.sent[0]).toMatchObject({ type: 'start', credentials: null, quota: null });

    const requestId = '0199d000-0000-7000-8000-00000000d001';
    const request = { type: 'quota_request', ...A, requestId, kind: 'send', at: Date.now() };
    child.emit('message', request);
    await until(() => child.sent.some((m) => m.type === 'quota_ack'));
    expect(child.sent.at(-1)).toMatchObject({ type: 'quota_ack', requestId, outcome: 'recorded' });

    const stopped = first.supervisor.stop();
    await until(() => child.sent.some((m) => m.type === 'stop'));
    child.emit('message', { type: 'credentials', ...A, credentials: CREDS }); // during its drain
    child.exit(CHILD_EXIT.stopped);
    await stopped; // no polling: stop() resolved once the sealed file was stored
    const sealed = join(dir, 'data', 'sessions', `${A.channelAccountId}.enc`);
    expect(statSync(sealed).mode & 0o777).toBe(0o600);
    expect(readFileSync(sealed).toString('latin1')).not.toContain(COOKIE);

    const second = boot();
    await until(() => second.children[0]?.sent.length === 1);
    const start = second.children[0]!.sent[0]!;
    expect(start).toMatchObject({ type: 'start', credentials: CREDS });
    expect(start.type === 'start' && start.quota?.sends).toHaveLength(1);

    second.children[0]!.exit(CHILD_EXIT.terminal); // no reason reported: unknown_terminal, stays down
    await second.supervisor.stop(); // no polling: the marker is stored once it resolves
    const state = join(dir, 'data', 'quota', `${A.channelAccountId}.json`);
    expect(readFileSync(state, 'utf8')).toContain('"reason":"unknown_terminal"');
    expect(second.supervisor.state(A.channelAccountId)).toBe('terminal');
    const third = boot();
    await until(() => third.supervisor.state(A.channelAccountId) === 'terminal');
    expect(third.children).toEqual([]);
  });
});
