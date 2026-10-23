// The supervisor with fake children (never a real process or Zalo): one child per account, restart
// only the account whose child failed (10 s doubling to 5 min, blocked past the rolling-hour
// budget), never restart terminal/blocked/stop-requested children, generation-bound IPC, quota
// acknowledgements only once recorded, and logs without secrets.
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createGatewayLogger } from '../logger.js';
import { CredentialStoreError } from '../session/credentials.js';
import { MAX_QUOTA_SKEW_MS, type SupervisorMessage } from '../session/ipc.js';
import { CHILD_EXIT } from '../session/worker.js';
import {
  MAX_RESTARTS_PER_HOUR,
  RESTART_BASE_MS,
  RESTART_MAX_MS,
  type SessionChild,
  STOP_KILL_MS,
  Supervisor,
  type SupervisorDeps,
} from './supervisor.js';

const TENANT = '0199c000-0000-7000-8000-000000000001';
const A = { tenantId: TENANT, channelAccountId: '0199c000-0000-7000-8000-0000000000a1' };
const B = { tenantId: TENANT, channelAccountId: '0199c000-0000-7000-8000-0000000000b2' };
const ACCOUNTS = [A, B].map((s) => ({ ...s, kind: 'zalo_personal' as const }));
const COOKIE = 'zpw_sek_secret_cookie';
const CREDS = { imei: 'imei-1', userAgent: 'UA/1', cookie: [{ key: 'zpw_sek', value: COOKIE }] };
const QR_IMAGE = 'iVBORw0KGgoAAAANSUhEUg==';
const REQ_1 = '0199c000-0000-7000-8000-00000000d001';
const REQ_2 = '0199c000-0000-7000-8000-00000000d002';
const START = Date.UTC(2026, 9, 23, 3, 0, 0);

class FakeChild extends EventEmitter implements SessionChild {
  readonly sent: SupervisorMessage[] = [];
  readonly signals: string[] = [];
  connected = true;
  pid: number | undefined = 4242;
  failSend = false;

  send(message: SupervisorMessage, callback: (error: Error | null) => void): boolean {
    if (!this.failSend) this.sent.push(structuredClone(message));
    queueMicrotask(() => callback(this.failSend ? new Error('EPIPE') : null));
    return true;
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal);
    return true;
  }

  exit(code: number | null): void {
    this.connected = false;
    this.emit('exit', code, null);
  }

  of<T extends SupervisorMessage['type']>(type: T) {
    return this.sent.filter((m): m is Extract<SupervisorMessage, { type: T }> => m.type === type);
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
};

function setup(overrides: Partial<SupervisorDeps> = {}) {
  let now = 0;
  let wall = START;
  type Due = { at: number; fire: () => void };
  const due: Due[] = [];
  const scheduler = {
    setTimeout: (fire: () => void, ms: number) => {
      const d = { at: now + ms, fire };
      due.push(d);
      return d;
    },
    clearTimeout: (d: unknown) =>
      void (due.includes(d as Due) && due.splice(due.indexOf(d as Due), 1)),
  };
  const advance = async (ms: number) => {
    const target = now + ms;
    await flush();
    for (;;) {
      due.sort((a, b) => a.at - b.at);
      const first = due[0];
      if (!first || first.at > target) break;
      due.shift();
      wall += first.at - now;
      now = first.at;
      first.fire();
      await flush();
    }
    wall += target - now;
    now = target;
    await flush();
  };
  const lines: string[] = [];
  const log = createGatewayLogger('trace', { write: (line: string) => void lines.push(line) });
  const children: FakeChild[] = [];
  const forks: string[] = [];
  const fork = vi.fn((account: { channelAccountId: string }) => {
    const child = new FakeChild();
    children.push(child);
    forks.push(account.channelAccountId);
    return child;
  });
  const credentials = {
    load: vi.fn(async () => CREDS),
    save: vi.fn<(account: unknown, credentials: typeof CREDS) => Promise<void>>(
      async () => undefined,
    ),
  };
  const quota = {
    load: vi.fn(async () => ({ ok: true, snapshot: null, terminal: null }) as const),
    reserve: vi.fn(async () => ({ outcome: 'recorded', overCeiling: false }) as const),
    markTerminal: vi.fn(async () => undefined),
  };
  const deps = {
    ...{ accounts: ACCOUNTS, fork, credentials, quota, log, scheduler },
    ...{ now: () => now, wallNow: () => wall },
    ...overrides,
  } as unknown as SupervisorDeps;
  const supervisor = new Supervisor(deps);
  const logs = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  const childOf = (id: string) => children.filter((_, i) => forks[i] === id);
  return {
    ...{ supervisor, children, forks, fork, credentials, quota, advance, lines, logs, childOf },
    wall: () => wall,
  };
}

type Setup = ReturnType<typeof setup>;
const started = async (s: Setup) => {
  s.supervisor.start();
  await flush();
  return { a: s.childOf(A.channelAccountId)[0]!, b: s.childOf(B.channelAccountId)[0]! };
};
const quotaRequest = (requestId: string, at: number, scope = A) => ({
  type: 'quota_request',
  ...scope,
  requestId,
  kind: 'send',
  at,
});

describe('Supervisor', () => {
  let s: Setup;
  beforeEach(() => {
    s = setup();
  });

  it('forks one child per account; credentials and quota go only in the IPC start', async () => {
    const { a, b } = await started(s);
    expect(s.forks).toEqual([A.channelAccountId, B.channelAccountId]);
    expect(JSON.stringify(s.fork.mock.calls)).not.toContain(COOKIE);
    expect(a.of('start')).toEqual([
      { type: 'start', ...A, account: ACCOUNTS[0], credentials: CREDS, quota: null },
    ]);
    expect(b.of('start')[0]!.channelAccountId).toBe(B.channelAccountId);
    expect(s.supervisor.state(A.channelAccountId)).toBe('running');
  });

  it('restarts only the failed account, 10 s doubling to the 5-minute cap', async () => {
    const { b } = await started(s);
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      s.childOf(A.channelAccountId).at(-1)!.exit(CHILD_EXIT.restart); // 1006, probe, crash
      await flush();
      expect(s.supervisor.state(A.channelAccountId)).toBe('waiting');
      const before = s.childOf(A.channelAccountId).length;
      let waited = 0;
      while (s.childOf(A.channelAccountId).length === before) {
        await s.advance(1_000);
        waited += 1_000;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([10, 20, 40, 80, 160, 300, 300].map((x) => x * 1_000));
    expect(RESTART_BASE_MS * 2 ** 5).toBeGreaterThan(RESTART_MAX_MS);
    expect(s.childOf(B.channelAccountId)).toEqual([b]); // the other account never restarted
    expect(b.of('stop')).toEqual([]);
    expect(s.logs().filter((l) => l.msg === 'supervisor.child_restart_scheduled')[0]).toMatchObject(
      { channelAccountId: A.channelAccountId, attempt: 1, durationMs: 10_000 },
    );
  });

  it('blocks an account past its rolling-hour restart budget and persists the marker', async () => {
    await started(s);
    for (let i = 0; i < MAX_RESTARTS_PER_HOUR; i++) {
      s.childOf(A.channelAccountId).at(-1)!.exit(null); // a signal counts as a crash
      await s.advance(RESTART_MAX_MS);
    }
    expect(s.childOf(A.channelAccountId)).toHaveLength(MAX_RESTARTS_PER_HOUR + 1);
    s.childOf(A.channelAccountId).at(-1)!.exit(CHILD_EXIT.restart);
    await s.advance(60 * 60_000);
    expect(s.childOf(A.channelAccountId)).toHaveLength(MAX_RESTARTS_PER_HOUR + 1);
    expect(s.supervisor.state(A.channelAccountId)).toBe('blocked');
    expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'blocked');
    expect(s.logs().map((l) => l.code)).toContain('RESTART_BUDGET_EXHAUSTED');
  });

  it('forgets restarts older than an hour', async () => {
    await started(s);
    for (let i = 0; i < MAX_RESTARTS_PER_HOUR; i++) {
      s.childOf(A.channelAccountId).at(-1)!.exit(1);
      await s.advance(10 * 60_000); // 10 restarts spread over 100 minutes
    }
    s.childOf(A.channelAccountId).at(-1)!.exit(1);
    await s.advance(RESTART_MAX_MS);
    expect(s.supervisor.state(A.channelAccountId)).toBe('running');
    expect(s.quota.markTerminal).not.toHaveBeenCalled();
  });

  it('never restarts a taken-over session (3000/3003) and marks it terminal', async () => {
    const { a } = await started(s);
    const status = {
      ...A,
      state: 'taken_over',
      reason: 'taken_over',
      closeCode: 3000,
      lastProbeAt: null,
    };
    a.emit('message', {
      type: 'status',
      ...A,
      status: { ...status, at: new Date(START).toISOString() },
    });
    a.exit(CHILD_EXIT.terminal);
    await s.advance(24 * 60 * 60_000);
    expect(s.childOf(A.channelAccountId)).toEqual([a]);
    expect(s.supervisor.state(A.channelAccountId)).toBe('terminal');
    expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'taken_over');
    expect(s.logs()).toContainEqual(
      expect.objectContaining({ msg: 'session.state', state: 'taken_over', closeCode: 3000 }),
    );
  });

  it('a terminal exit without a takeover is a declined or expired QR; blocked is not restarted', async () => {
    const { a, b } = await started(s);
    a.exit(CHILD_EXIT.terminal);
    b.exit(CHILD_EXIT.blocked);
    await s.advance(60 * 60_000);
    expect(s.children).toEqual([a, b]);
    expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'qr_declined');
    expect(s.quota.markTerminal).toHaveBeenCalledTimes(1); // a config fault recurs by itself
    expect(s.supervisor.state(B.channelAccountId)).toBe('blocked');
  });

  it('starts nothing for a stored terminal marker or a bad state; retries transient IO', async () => {
    s.quota.load
      .mockResolvedValueOnce({
        ok: true,
        snapshot: null,
        terminal: { reason: 'taken_over', at: 1 },
      } as never)
      .mockResolvedValueOnce({ ok: false, code: 'QUOTA_STATE_IO', retryable: true } as never);
    s.supervisor.start();
    await flush();
    expect(s.children).toEqual([]);
    expect(s.supervisor.state(A.channelAccountId)).toBe('terminal');
    expect(s.supervisor.state(B.channelAccountId)).toBe('waiting');
    expect(s.quota.markTerminal).not.toHaveBeenCalled(); // a loaded marker is kept as it is
    await s.advance(RESTART_BASE_MS);
    expect(s.forks).toEqual([B.channelAccountId]);

    const t = setup();
    t.quota.load.mockResolvedValue({
      ok: false,
      code: 'QUOTA_STATE_CORRUPT',
      retryable: false,
    } as never);
    t.supervisor.start();
    await t.advance(60 * 60_000);
    expect(t.children).toEqual([]);
    expect(t.supervisor.state(A.channelAccountId)).toBe('blocked');
  });

  it('blocks on an unusable credential key, retries credential IO', async () => {
    s.credentials.load
      .mockRejectedValueOnce(new CredentialStoreError('CREDENTIALS_DECRYPT_FAILED'))
      .mockRejectedValueOnce(new CredentialStoreError('CREDENTIALS_IO'));
    s.supervisor.start();
    await s.advance(RESTART_BASE_MS);
    expect(s.supervisor.state(A.channelAccountId)).toBe('blocked');
    expect(s.forks).toEqual([B.channelAccountId]);
  });

  it('ignores the exit code of a child it asked to stop and spawns nothing after stop()', async () => {
    const { a, b } = await started(s);
    const stopped = s.supervisor.stop();
    await flush();
    expect(a.of('stop')).toEqual([{ type: 'stop', ...A }]);
    a.exit(CHILD_EXIT.restart); // a drain fault during the requested stop
    b.exit(CHILD_EXIT.stopped);
    await stopped;
    await s.advance(60 * 60_000);
    expect(s.children).toEqual([a, b]);
    expect(s.supervisor.state(A.channelAccountId)).toBe('stopped');
    expect(s.supervisor.start()).toBeUndefined();
    await flush();
    expect(s.children).toHaveLength(2);
  });

  it('kills a child that does not exit after stop, and never forks during a pending launch', async () => {
    let release = () => undefined as void;
    s.quota.load.mockImplementationOnce(
      () => new Promise((r) => (release = () => r({ ok: true, snapshot: null, terminal: null }))),
    );
    s.supervisor.start();
    await flush();
    const b = s.childOf(B.channelAccountId)[0]!;
    void s.supervisor.stop();
    release();
    await s.advance(STOP_KILL_MS - 1);
    expect(b.signals).toEqual([]);
    await s.advance(1);
    expect(b.signals).toEqual(['SIGKILL']);
    expect(s.forks).toEqual([B.channelAccountId]); // A's launch resolved after stop: no child
  });

  it('ignores messages of an earlier child generation', async () => {
    const { a } = await started(s);
    a.exit(CHILD_EXIT.restart);
    await s.advance(RESTART_BASE_MS);
    const next = s.childOf(A.channelAccountId)[1]!;
    a.emit('message', quotaRequest(REQ_1, s.wall()));
    a.emit('message', { type: 'credentials', ...A, credentials: CREDS });
    await flush();
    expect(s.quota.reserve).not.toHaveBeenCalled();
    expect(s.credentials.save).not.toHaveBeenCalled();
    expect(next.of('quota_ack')).toEqual([]);
    expect(s.logs().map((l) => l.code)).toContain('IPC_STALE_CHILD');
  });

  it('acknowledges quota as recorded only once stored, at max(at, now), once per request', async () => {
    const { a } = await started(s);
    a.emit('message', quotaRequest(REQ_1, s.wall() + 5_000));
    await flush();
    expect(s.quota.reserve).toHaveBeenCalledWith(ACCOUNTS[0], 'send', s.wall() + 5_000);
    a.emit('message', quotaRequest(REQ_2, s.wall() - 5_000));
    a.emit('message', quotaRequest(REQ_2, s.wall() - 5_000)); // re-delivered while in flight
    await flush();
    expect(s.quota.reserve).toHaveBeenLastCalledWith(ACCOUNTS[0], 'send', s.wall());
    a.emit('message', quotaRequest(REQ_1, s.wall())); // re-delivered after its answer
    await flush();
    expect(s.quota.reserve).toHaveBeenCalledTimes(2);
    expect(a.of('quota_ack').map((m) => [m.requestId, m.outcome])).toEqual([
      [REQ_1, 'recorded'],
      [REQ_2, 'recorded'],
      [REQ_1, 'recorded'],
    ]);
  });

  it('answers unavailable for a skewed clock or an unstored reservation; logs over-ceiling', async () => {
    const { a } = await started(s);
    a.emit('message', quotaRequest(REQ_1, s.wall() + MAX_QUOTA_SKEW_MS + 1));
    s.quota.reserve.mockResolvedValueOnce({
      outcome: 'unavailable',
      code: 'QUOTA_STATE_IO',
    } as never);
    a.emit('message', quotaRequest(REQ_2, s.wall()));
    await flush();
    expect(s.quota.reserve).toHaveBeenCalledTimes(1);
    expect(a.of('quota_ack').map((m) => m.outcome)).toEqual(['unavailable', 'unavailable']);
    s.quota.reserve.mockResolvedValueOnce({ outcome: 'recorded', overCeiling: true } as never);
    a.emit('message', quotaRequest('0199c000-0000-7000-8000-00000000d003', s.wall()));
    await flush();
    expect(a.of('quota_ack').at(-1)!.outcome).toBe('recorded');
    expect(s.logs().map((l) => l.code)).toEqual(
      expect.arrayContaining(['QUOTA_CLOCK_SKEW', 'QUOTA_STATE_IO', 'QUOTA_OVER_CEILING']),
    );
  });

  it('keeps a reservation whose child exited before the answer (an over-count, no ack)', async () => {
    const { a } = await started(s);
    let finish = () => undefined as void;
    s.quota.reserve.mockImplementationOnce(
      () => new Promise((r) => (finish = () => r({ outcome: 'recorded', overCeiling: false }))),
    );
    a.emit('message', quotaRequest(REQ_1, s.wall()));
    await flush();
    a.exit(CHILD_EXIT.restart);
    finish();
    await s.advance(RESTART_BASE_MS);
    expect(a.of('quota_ack')).toEqual([]);
    expect(s.childOf(A.channelAccountId)[1]!.of('quota_ack')).toEqual([]);
  });

  it('saves reported credentials in order; never logs them or a QR', async () => {
    const { a } = await started(s);
    const notices: unknown[] = [];
    const t = setup({ onNotice: (_account, notice) => void notices.push(notice.type) });
    const { a: ta } = await started(t);
    ta.emit('message', {
      type: 'qr',
      ...A,
      image: QR_IMAGE,
      expiresAt: new Date(START + 60_000).toISOString(),
    });
    ta.emit('message', { type: 'qr_cleared', ...A, reason: 'scanned' });
    expect(notices).toEqual(['qr', 'qr_cleared']);

    s.credentials.save.mockRejectedValueOnce(new CredentialStoreError('CREDENTIALS_KEY_MISSING'));
    a.emit('message', { type: 'credentials', ...A, credentials: CREDS });
    a.emit('message', { type: 'credentials', ...A, credentials: { ...CREDS, imei: 'imei-2' } });
    await flush();
    expect(s.credentials.save.mock.calls.map(([, c]) => c.imei)).toEqual(['imei-1', 'imei-2']);
    expect(s.logs().map((l) => [l.msg, l.code])).toEqual(
      expect.arrayContaining([
        ['session.credentials_rejected', 'CREDENTIALS_KEY_MISSING'],
        ['session.credentials_saved', undefined],
      ]),
    );
    for (const text of [...s.lines, ...t.lines]) {
      expect(text).not.toContain(COOKIE);
      expect(text).not.toContain(QR_IMAGE);
      expect(text).not.toContain('0912345678');
    }
  });

  it('stops and blocks a child that sends another account’s data', async () => {
    const { a } = await started(s);
    a.emit('message', quotaRequest(REQ_1, s.wall(), B));
    await flush();
    expect(a.of('stop')).toHaveLength(1);
    a.exit(CHILD_EXIT.restart); // asked to stop: its exit code is ignored (#118)
    await s.advance(60 * 60_000);
    expect(s.childOf(A.channelAccountId)).toEqual([a]);
    expect(s.supervisor.state(A.channelAccountId)).toBe('blocked');
    expect(s.quota.reserve).not.toHaveBeenCalled();
  });

  it('on an IPC disconnect, kills a child that never exits, then restarts it', async () => {
    const { a } = await started(s);
    a.connected = false;
    a.emit('disconnect');
    await s.advance(STOP_KILL_MS);
    expect(a.signals).toEqual(['SIGKILL']);
    a.exit(null);
    await s.advance(RESTART_BASE_MS);
    expect(s.childOf(A.channelAccountId)).toHaveLength(2); // not asked to stop: restarted
  });
  it('a fork that never spawned restarts like a crash', async () => {
    const { a } = await started(s);
    a.pid = undefined;
    a.emit('error', new Error('spawn ENOENT'));
    await s.advance(RESTART_BASE_MS);
    expect(s.childOf(A.channelAccountId)).toHaveLength(2);
  });
});
