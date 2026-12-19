// The composed supervisor with the real development stores (a temp ZALO_DATA_DIR, a 0600 key file)
// and a fake fork: credentials reach the child only in `start`, are saved sealed and come back after
// a supervisor restart; quota is acknowledged once stored; a terminal account stays down.
import * as childProcess from 'node:child_process';
import type { Redis } from 'ioredis';
import {
  zaloQrKey,
  CHANNEL_ACCOUNT_COMMAND_PATTERN,
  CHANNEL_ACCOUNT_COMMAND_EVENT,
} from '@spamkt/shared';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventually } from '@spamkt/shared/testing/eventually';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { GatewayConfigError, loadGatewayConfig, MAX_ACCOUNTS } from '../config.js';
import { createGatewayLogger, GATEWAY_LOG } from '../logger.js';
import type { SupervisorMessage } from '../session/ipc.js';
import { CHILD_EXIT } from '../session/worker.js';
import {
  CHILD_MODULE,
  childEnv,
  createSupervisor,
  forkChild,
  RECONCILE_MS,
  SCRIPTED_CHILD_MODULE,
  scriptedTenants,
} from './runtime.js';
import type { GatewayDb, ListedAccount } from '../db/gateway-db.js';
import { type SessionChild, Supervisor } from './supervisor.js';
import { SendCommandServer } from './send-server.js';
import { ProfileServer } from './profile-server.js';
import { LookupServer } from './lookup-server.js';

vi.mock('node:child_process', () => ({ fork: vi.fn() }));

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
      DB_PASSWORD: 'app-secret',
      DB_GATEWAY_PASSWORD: 'gateway-secret',
      CRYPTO_MASTER_KEY: 'master-secret',
      CRYPTO_MASTER_KEY_FILE: '/master',
    };
    expect(childEnv(parent)).toEqual({
      NODE_ENV: 'test',
      REDIS_HOST: 'redis',
      REDIS_PASSWORD: 'pw',
    });
  });

  it('passes the configured trim age to the child configuration', () => {
    const parent = { ...env, ZALO_STREAM_TRIM_AGE_HOURS: '720', ZALO_DEAD_PIN_MAX_HOURS: '720' };
    const child = childEnv(parent);
    expect(child.ZALO_STREAM_TRIM_AGE_HOURS).toBe('720');
    expect(child.ZALO_DEAD_PIN_MAX_HOURS).toBe('720');
    expect(loadGatewayConfig(child).deadPinMaxMs).toBe(720 * 3_600_000);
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

  it('env-account mode builds no command servers', () => {
    const start = vi.spyOn(SendCommandServer.prototype, 'start');
    const profile = vi.spyOn(ProfileServer.prototype, 'start');
    const lookup = vi.spyOn(LookupServer.prototype, 'start');
    const log = createGatewayLogger('silent');
    expect(createSupervisor(env, { fork: () => new FakeChild(), log })).toBeInstanceOf(Supervisor);
    expect(start).not.toHaveBeenCalled();
    expect(profile).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    start.mockRestore();
    profile.mockRestore();
    lookup.mockRestore();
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
    child.emit('message', {
      type: 'credentials',
      ...A,
      credentials: CREDS,
      selfUid: '3000000000000000003',
      displayName: null,
    }); // during its drain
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

describe('DB runtime reconciliation', () => {
  const dbEnv = {
    NODE_ENV: 'test',
    DB_HOST: 'postgres',
    DB_NAME: 'spamkt_test',
    DB_GATEWAY_PASSWORD: 'secret',
    ZALO_DATA_DIR: join(dir, 'db-quota'),
  };
  function setupDb(
    connect: () => Promise<Redis> = async () => {
      throw new Error('Redis not provided in unit tests');
    },
    extraEnv: Record<string, string> = {},
  ) {
    const children: FakeChild[] = [];
    const lines: string[] = [];
    const tasks = new Map<unknown, () => void>();
    const scheduler = {
      setTimeout: (fn: () => void, ms: number) => {
        const handle = { ms };
        tasks.set(handle, fn);
        return handle;
      },
      clearTimeout: (handle: unknown) => {
        tasks.delete(handle);
      },
    };
    const listAccounts = vi
      .fn<() => Promise<ListedAccount[]>>()
      .mockResolvedValue([{ ...A, desiredState: 'running' }]);
    const close = vi.fn(async () => undefined);
    const db: GatewayDb = {
      listAccounts,
      close,
      withTenant: async () => {
        throw new Error('unused');
      },
    };
    const sup = createSupervisor(
      { ...dbEnv, ...extraEnv },
      {
        db,
        connect,
        scheduler,
        credentials: { load: async () => null, save: async () => undefined },
        quota: {
          load: async () => ({ ok: true, snapshot: null, terminal: null }),
          reserve: async () => ({ outcome: 'recorded', overCeiling: false }),
          markTerminal: async () => undefined,
        },
        log: createGatewayLogger('trace', { write: (line: string) => void lines.push(line) }),
        fork: () => {
          const child = new FakeChild();
          children.push(child);
          return child;
        },
      },
    );
    const tickReconcile = () => {
      const entry = [...tasks].find(([handle]) => (handle as { ms: number }).ms === RECONCILE_MS);
      expect(entry).toBeDefined();
      tasks.delete(entry![0]);
      entry![1]();
    };
    return { sup, db, listAccounts, close, children, tasks, lines, tickReconcile };
  }
  it('subscribes on a dedicated socket, stores QR and closes pub/sub before stopping children', async () => {
    const socket = Object.assign(new EventEmitter(), {
      status: 'wait',
      connect: vi.fn(async (): Promise<void> => {
        socket.status = 'ready';
        socket.emit('ready');
      }),
      psubscribe: vi.fn(async () => 1),
      punsubscribe: vi.fn(async () => 0),
      quit: vi.fn(async () => 'OK'),
      disconnect: vi.fn(() => {
        socket.status = 'end';
      }),
    });
    // The send server's blocking socket: BRPOP stays pending until the socket is disconnected.
    const order: string[] = [];
    const blocking = Object.assign(new EventEmitter(), {
      options: {},
      connect: vi.fn(async () => void order.push('send-server')),
      brpop: vi.fn(
        () =>
          new Promise<null>((_resolve, reject) =>
            blocking.once('closed', () => reject(new Error('Connection is closed.'))),
          ),
      ),
      disconnect: vi.fn(() => {
        order.push(s.children[0]!.sent.some((m) => m.type === 'stop') ? 'late' : 'closed');
        blocking.emit('closed');
      }),
    });
    const setAccounts = vi.spyOn(SendCommandServer.prototype, 'setAccounts');
    const profileAccounts = vi.spyOn(ProfileServer.prototype, 'setAccounts');
    const profileBlocking = Object.assign(new EventEmitter(), {
      options: {},
      connect: vi.fn(async () => void order.push('profile-server')),
      brpop: vi.fn(
        () =>
          new Promise<null>((_resolve, reject) =>
            profileBlocking.once('closed', () => reject(new Error('Connection is closed.'))),
          ),
      ),
      disconnect: vi.fn(() => {
        order.push(s.children[0]!.sent.some((m) => m.type === 'stop') ? 'late' : 'closed');
        profileBlocking.emit('closed');
      }),
    });
    const lookupAccounts = vi.spyOn(LookupServer.prototype, 'setAccounts');
    const lookupBlocking = Object.assign(new EventEmitter(), {
      options: {},
      connect: vi.fn(async () => void order.push('lookup-server')),
      brpop: vi.fn(
        () =>
          new Promise<null>((_resolve, reject) =>
            lookupBlocking.once('closed', () => reject(new Error('Connection is closed.'))),
          ),
      ),
      disconnect: vi.fn(() => {
        order.push(s.children[0]!.sent.some((m) => m.type === 'stop') ? 'late' : 'closed');
        lookupBlocking.emit('closed');
      }),
    });
    socket.psubscribe.mockImplementation(async () => {
      order.push('psubscribe');
      return 1;
    });
    const redis = {
      duplicate: vi
        .fn()
        .mockReturnValueOnce(socket)
        .mockReturnValueOnce(blocking)
        .mockReturnValueOnce(profileBlocking)
        .mockReturnValueOnce(lookupBlocking),
      set: vi.fn(async () => 'OK'),
      del: vi.fn(async () => 1),
      disconnect: vi.fn(),
    };
    // Only the Redis operations used by the runtime, QR store and subscriber are exercised.
    const s = setupDb(async () => redis as unknown as Redis);
    s.sup.start();
    await until(() => s.children[0]?.sent[0]?.type === 'start');
    expect(redis.duplicate).toHaveBeenCalledTimes(4);
    expect(redis.duplicate).toHaveBeenNthCalledWith(1, { lazyConnect: true });
    expect(redis.duplicate).toHaveBeenNthCalledWith(2, { lazyConnect: true });
    expect(redis.duplicate).toHaveBeenNthCalledWith(3, { lazyConnect: true });
    expect(redis.duplicate).toHaveBeenNthCalledWith(4, { lazyConnect: true });
    expect(socket.psubscribe).toHaveBeenCalledWith(CHANNEL_ACCOUNT_COMMAND_PATTERN);
    expect(order).toEqual(['psubscribe', 'send-server', 'profile-server', 'lookup-server']);
    await until(() => setAccounts.mock.calls.at(-1)?.[0]?.[0] === A.channelAccountId);
    expect(profileAccounts).toHaveBeenLastCalledWith([A.channelAccountId]);
    expect(lookupAccounts).toHaveBeenLastCalledWith([A.channelAccountId]);
    // The first listing wakes the idle send server at once (no wait for its block time).
    const woke = Date.now();
    await until(() => blocking.brpop.mock.calls.length > 0);
    expect(Date.now() - woke).toBeLessThan(1_000);
    const image = 'iVBORw0KGgoAAAANSUhEUg==';
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    s.children[0]!.emit('message', { type: 'qr', ...A, image, expiresAt });
    await until(() => redis.set.mock.calls.length === 1);
    expect(redis.set).toHaveBeenCalledWith(
      zaloQrKey(A.channelAccountId),
      JSON.stringify({ tenantId: A.tenantId, image, expiresAt }),
      'PX',
      expect.any(Number),
    );
    socket.emit(
      'pmessage',
      CHANNEL_ACCOUNT_COMMAND_PATTERN,
      `t:${A.tenantId}:${CHANNEL_ACCOUNT_COMMAND_EVENT}`,
      JSON.stringify({
        eventId: '0199d000-0000-7000-8000-000000000099',
        tenantId: A.tenantId,
        type: CHANNEL_ACCOUNT_COMMAND_EVENT,
        version: 1,
        data: { channelAccountId: A.channelAccountId, command: 'start' },
      }),
    );
    await until(() => s.listAccounts.mock.calls.length === 2);
    const stop = s.sup.stop();
    await until(() => s.children[0]!.sent.some((m) => m.type === 'stop'));
    expect(order.at(-1)).toBe('closed'); // before the supervisor stops any child
    expect(socket.punsubscribe).toHaveBeenCalledWith(CHANNEL_ACCOUNT_COMMAND_PATTERN);
    expect(socket.quit).toHaveBeenCalledOnce();
    expect(profileBlocking.disconnect).toHaveBeenCalledOnce();
    expect(lookupBlocking.disconnect).toHaveBeenCalledOnce();
    s.children[0]!.exit(CHILD_EXIT.stopped);
    await stop;
    expect(redis.del).toHaveBeenCalledWith(zaloQrKey(A.channelAccountId));
    expect(redis.disconnect).toHaveBeenCalledOnce();
    setAccounts.mockRestore();
    profileAccounts.mockRestore();
    lookupAccounts.mockRestore();
  });
  it('serves only the running accounts of each listing through the send server', async () => {
    const B = { ...A, channelAccountId: '0199d000-0000-7000-8000-0000000000b2' };
    const setAccounts = vi.spyOn(SendCommandServer.prototype, 'setAccounts');
    const start = vi.spyOn(SendCommandServer.prototype, 'start').mockResolvedValue();
    const close = vi.spyOn(SendCommandServer.prototype, 'close').mockResolvedValue();
    const profileAccounts = vi.spyOn(ProfileServer.prototype, 'setAccounts');
    const profileStart = vi.spyOn(ProfileServer.prototype, 'start').mockResolvedValue();
    const profileClose = vi.spyOn(ProfileServer.prototype, 'close').mockResolvedValue();
    const lookupAccounts = vi.spyOn(LookupServer.prototype, 'setAccounts');
    const lookupStart = vi.spyOn(LookupServer.prototype, 'start').mockResolvedValue();
    const lookupClose = vi.spyOn(LookupServer.prototype, 'close').mockResolvedValue();
    const socket = Object.assign(new EventEmitter(), {
      status: 'wait',
      options: {},
      connect: vi.fn(async () => undefined),
      psubscribe: vi.fn(async () => 1),
      disconnect: vi.fn(),
    });
    const redis = { duplicate: vi.fn(() => socket), disconnect: vi.fn() };
    const s = setupDb(async () => redis as unknown as Redis);
    s.listAccounts.mockResolvedValue([
      { ...A, desiredState: 'running' },
      { ...B, desiredState: 'stopped' },
    ]);
    s.sup.start();
    await until(() => setAccounts.mock.calls.at(-1)?.[0]?.[0] === A.channelAccountId);
    expect(start).toHaveBeenCalledOnce();
    expect(profileStart).toHaveBeenCalledOnce();
    expect(profileAccounts).toHaveBeenLastCalledWith([A.channelAccountId]);
    expect(setAccounts).toHaveBeenLastCalledWith([A.channelAccountId]); // B is stopped
    s.listAccounts.mockResolvedValue([
      { ...A, desiredState: 'running' },
      { ...B, desiredState: 'running' },
    ]);
    s.tickReconcile();
    await until(() => setAccounts.mock.calls.at(-1)?.[0]?.length === 2);
    expect(setAccounts).toHaveBeenLastCalledWith([A.channelAccountId, B.channelAccountId]);
    expect(profileAccounts).toHaveBeenLastCalledWith([A.channelAccountId, B.channelAccountId]);
    expect(lookupStart).toHaveBeenCalledOnce();
    expect(lookupAccounts).toHaveBeenLastCalledWith([A.channelAccountId, B.channelAccountId]);
    const stop = s.sup.stop();
    for (const child of s.children) child.exit(CHILD_EXIT.stopped);
    await stop;
    expect(close).toHaveBeenCalledOnce();
    expect(profileClose).toHaveBeenCalledOnce();
    expect(lookupClose).toHaveBeenCalledOnce();
    for (const spy of [start, setAccounts, close, profileAccounts, profileStart, profileClose])
      spy.mockRestore();
    for (const spy of [lookupAccounts, lookupStart, lookupClose]) spy.mockRestore();
  });
  it('wires connected contacts to tenant writes and clears timers before closing the DB', async () => {
    const s = setupDb();
    const writes: unknown[] = [];
    const marked: string[] = [];
    s.db.withTenant = async (tenantId, fn) => {
      expect(tenantId).toBe(A.tenantId);
      return fn({
        readSession: async () => null,
        readIdentity: async () => null,
        writeSession: async () => 0,
        latestDek: async () => null,
        dekVersion: async () => null,
        lastContactSync: async () => null,
        upsertContacts: async (id, at, rows) => {
          writes.push({ id, at, rows });
          return rows.length;
        },
        markContactsGone: async () => 0,
        syncAvatars: async () => 0,
        groupsToPull: async () =>
          marked.length ? [] : [{ id: 'row-g1', externalId: '4000000000000000004' }],
        markHistoryPulled: async (id) => (marked.push(id), 1),
      });
    };
    s.sup.start();
    await until(() => s.children[0]?.sent[0]?.type === 'start');
    const child = s.children[0]!;
    child.emit('message', {
      type: 'status',
      ...A,
      status: {
        ...A,
        state: 'connected',
        reason: null,
        closeCode: null,
        lastProbeAt: null,
        at: new Date().toISOString(),
      },
    });
    await until(() => child.sent.some((m) => m.type === 'contacts_sync'));
    const request = child.sent.find((m) => m.type === 'contacts_sync')!;
    child.emit('message', {
      type: 'contacts_result',
      ...A,
      requestId: request.requestId,
      result: {
        ok: true,
        snapshot: {
          users: [
            {
              kind: 'user',
              externalId: 'u1',
              displayName: null,
              globalId: null,
              isFriend: true,
              avatarUrl: null,
            },
          ],
          groups: [],
          usersComplete: true,
          groupsComplete: true,
          dropped: 0,
        },
      },
    });
    await until(() => writes.length === 1);
    // S15-15d: the group never pulled goes to the child, and is marked once it answers ok.
    await until(() => child.sent.some((m) => m.type === 'group_history'));
    const pull = child.sent.find((m) => m.type === 'group_history')!;
    expect(pull).toMatchObject({ ...A, groupId: '4000000000000000004' });
    child.emit('message', {
      type: 'group_history_result',
      ...A,
      requestId: pull.requestId,
      result: { ok: true, count: 3 },
    });
    await until(() => marked.length === 1);
    expect(marked).toEqual(['row-g1']);
    const stopping = s.sup.stop();
    await until(() => child.sent.some((m) => m.type === 'stop'));
    child.exit(CHILD_EXIT.stopped);
    await stopping;
    expect(s.tasks.size).toBe(0);
    expect(s.close).toHaveBeenCalledOnce();
    expect(writes[0]).toMatchObject({ id: A.channelAccountId, rows: [{ externalId: 'u1' }] });
  });
  it('lists initially and every 60 s; listing failure preserves running children; stop cancels polling and closes DB', async () => {
    const s = setupDb();
    s.sup.start();
    s.sup.start();
    await until(() => s.children[0]?.sent[0]?.type === 'start');
    expect(s.listAccounts).toHaveBeenCalledTimes(1);
    s.listAccounts.mockRejectedValueOnce(new Error('driver text must not be logged'));
    s.tickReconcile();
    await until(() => s.lines.some((l) => l.includes('ACCOUNTS_LIST_FAILED')));
    expect(s.children).toHaveLength(1);
    expect(s.children[0]!.sent.some((m) => m.type === 'stop')).toBe(false);
    expect(s.sup.state(A.channelAccountId)).toBe('running');
    expect(s.lines.join('')).not.toContain('driver text');
    const stop = s.sup.stop();
    s.children[0]!.exit(CHILD_EXIT.stopped);
    await stop;
    expect(s.close).toHaveBeenCalledTimes(1);
    expect([...s.tasks.keys()].some((h) => (h as { ms: number }).ms === RECONCILE_MS)).toBe(false);
    s.sup.start();
    expect(s.listAccounts).toHaveBeenCalledTimes(2);
  });
  it('fake-SDK mode (S2-21d) starts only allowlisted tenants, never a real account', async () => {
    const scripted = join(dir, 'scripted-reconcile');
    const s = setupDb(undefined, { ZALO_SCRIPTED_SDK_DIR: scripted });
    const real = {
      tenantId: '0199d000-0000-7000-8000-0000000000e1',
      channelAccountId: '0199d000-0000-7000-8000-0000000000e2',
      desiredState: 'running' as const,
    };
    s.listAccounts.mockResolvedValue([{ ...A, desiredState: 'running' }, real]);
    writeFileSync(join(scripted, 'allow', A.tenantId), '');
    s.sup.start();
    await until(() => s.children.length === 1);
    expect(s.sup.state(A.channelAccountId)).toBe('running');
    expect(s.sup.state(real.channelAccountId)).toBeUndefined();
    const stop = s.sup.stop();
    for (const child of s.children) child.exit(CHILD_EXIT.stopped);
    await stop;
  });

  it('reconciles only the first MAX_ACCOUNTS in listing order and logs count', async () => {
    const s = setupDb();
    const rows = Array.from({ length: MAX_ACCOUNTS + 1 }, (_, i) => ({
      ...A,
      channelAccountId: `0199d000-0000-7000-8000-${String(i).padStart(12, '0')}`,
      desiredState: 'running' as const,
    }));
    s.listAccounts.mockResolvedValue(rows);
    s.sup.start();
    await until(() => s.children.length === MAX_ACCOUNTS);
    expect(s.sup.state(rows[MAX_ACCOUNTS]!.channelAccountId)).toBeUndefined();
    for (const row of rows.slice(0, MAX_ACCOUNTS))
      expect(s.sup.state(row.channelAccountId)).toBe('running');
    expect(s.lines.map((l) => JSON.parse(l))).toContainEqual(
      expect.objectContaining({
        msg: 'supervisor.reconcile',
        code: 'ACCOUNTS_OVER_CAPACITY',
        count: MAX_ACCOUNTS + 1,
      }),
    );
    const stop = s.sup.stop();
    for (const child of s.children) child.exit(CHILD_EXIT.stopped);
    await stop;
  });
});

it('forkChild argv contains exactly the two scope UUIDs', () => {
  forkChild(env)({ ...A, kind: 'zalo_personal' });
  expect(vi.mocked(childProcess.fork)).toHaveBeenLastCalledWith(
    CHILD_MODULE,
    [A.tenantId, A.channelAccountId],
    { serialization: 'json', env: childEnv(env) },
  );
});

it('forkChild forks the fake-SDK child (S2-21d) only with a scripted directory, and passes only it', () => {
  expect(SCRIPTED_CHILD_MODULE).toMatch(/[/\\]testing[/\\]smoke-child\.(ts|js)$/);
  expect(existsSync(SCRIPTED_CHILD_MODULE)).toBe(true); // source tree; dist/ never has it
  forkChild(env, '/data/scripted-zca')({ ...A, kind: 'zalo_personal' });
  expect(vi.mocked(childProcess.fork)).toHaveBeenLastCalledWith(
    SCRIPTED_CHILD_MODULE,
    [A.tenantId, A.channelAccountId],
    {
      serialization: 'json',
      env: { ...childEnv(env), ZALO_SCRIPTED_SDK_DIR: '/data/scripted-zca' },
    },
  );
  expect(childEnv({ ...env, ZALO_SCRIPTED_SDK_DIR: '/x' })).not.toHaveProperty(
    'ZALO_SCRIPTED_SDK_DIR',
  );
});

it('allowlists reconciliation code/count and still drops unknown fields', () => {
  const lines: string[] = [];
  const log = createGatewayLogger('trace', { write: (line: string) => void lines.push(line) });
  log.warn(GATEWAY_LOG.reconcile, {
    code: 'ACCOUNTS_OVER_CAPACITY',
    count: 51,
    unknown: 'SECRET',
  } as Record<string, unknown>);
  expect(JSON.parse(lines[0]!)).toMatchObject({
    msg: 'supervisor.reconcile',
    code: 'ACCOUNTS_OVER_CAPACITY',
    count: 51,
    droppedFields: 1,
  });
  expect(lines.join('')).not.toContain('SECRET');
});

it('fake-SDK mode runs only allowlisted tenants (S2-21d): the gateway owns the allow directory', () => {
  const scripted = join(dir, 'scripted-zca');
  const allow = scriptedTenants(scripted);
  expect(existsSync(join(scripted, 'allow'))).toBe(true);
  expect(allow.has(A.tenantId)).toBe(false);
  writeFileSync(join(scripted, 'allow', A.tenantId), '');
  expect(allow.has(A.tenantId)).toBe(true); // read at each reconcile, not cached
  expect(allow.has('../allow')).toBe(false);
  expect(allow.has('0199d000-0000-7000-8000-0000000000ff')).toBe(false);
});
