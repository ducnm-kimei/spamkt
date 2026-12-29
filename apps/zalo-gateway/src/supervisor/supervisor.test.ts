// The supervisor with fake children (never a real process or Zalo): one child per account, restart
// only the account whose child failed (10 s doubling to 5 min, blocked past the rolling-hour
// budget, reset after a healthy run), a takeover always terminal, terminal/blocked ends persisted
// (retried) and never restarted, stop-requested children never restarted, idempotent start(), a
// stop() that waits for pending writes, generation-bound IPC, quota acknowledged only once
// recorded, and logs without secrets.
import { EventEmitter } from 'node:events';
import { ZALO_PROFILE_WAIT_MS, type SessionStatus } from '@spamkt/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createGatewayLogger, GATEWAY_LOG } from '../logger.js';
import { GatewayDbError } from '../db/gateway-db.js';
import { DbCredentialError } from '../session/db-credentials.js';
import { DEFAULT_SEND_LIMITS } from '../channel/send-limits.js';
import { CredentialStoreError } from '../session/credentials.js';
import { MAX_PENDING_REQUESTS, MAX_QUOTA_SKEW_MS, type SupervisorMessage } from '../session/ipc.js';
import { CHILD_EXIT } from '../session/worker.js';
import { QuotaStoreError } from './quota-store.js';
import {
  HEALTHY_RUN_MS,
  IPC_SETTLE_MS,
  MAX_RESTARTS_PER_HOUR,
  RESTART_BASE_MS,
  MAX_SEND_ATTEMPT,
  RESTART_MAX_MS,
  SEND_RESULT_MS,
  PROFILE_RESULT_MS,
  CONTACTS_RESULT_MS,
  type SessionChild,
  STOP_FLUSH_MS,
  STOP_KILL_MS,
  Supervisor,
  type SupervisorDeps,
} from './supervisor.js';

const TENANT = '0199c000-0000-7000-8000-000000000001';
const A = { tenantId: TENANT, channelAccountId: '0199c000-0000-7000-8000-0000000000a1' };
const B = { tenantId: TENANT, channelAccountId: '0199c000-0000-7000-8000-0000000000b2' };
const ACCOUNTS = [A, B].map((s) => ({ ...s, kind: 'zalo_personal' as const }));
const COOKIE = 'zpw_sek_secret_cookie';
const IDENTITY = { selfUid: 'login-self', displayName: 'Login Name' };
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
  throwSend = false; // never queued (the channel refused it synchronously)

  send(message: SupervisorMessage, callback: (error: Error | null) => void): boolean {
    if (this.throwSend) throw new Error('ERR_IPC_CHANNEL_CLOSED');
    if (!this.failSend) this.sent.push(structuredClone(message));
    queueMicrotask(() => callback(this.failSend ? new Error('EPIPE') : null));
    return true;
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal);
    return true;
  }

  /** As node usually does: `disconnect` (IPC drained), then `exit`; `ipcOpen`: exit first. */
  exit(code: number | null, ipcOpen = false): void {
    if (!ipcOpen) this.closeIpc();
    this.emit('exit', code, null);
  }

  closeIpc(): void {
    this.connected = false;
    this.emit('disconnect');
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
const status = (child: FakeChild, scope: typeof A, state: string, reason: string) => {
  const at = new Date(START).toISOString();
  const s = { ...scope, state, reason, closeCode: null, lastProbeAt: null, at };
  child.emit('message', { type: 'status', ...scope, status: s });
};
const quotaRequest = (requestId: string, at: number, scope = A) => ({
  type: 'quota_request',
  ...scope,
  requestId,
  kind: 'send',
  at,
});

describe('Supervisor lookup()', () => {
  const PHONE = '+84912345678';
  const request = { ...A, phone: PHONE };
  const found = (uid = 'PRIVATE-UID') => ({ ...request, status: 'found', uid, globalId: null });
  const connected = (child: FakeChild, scope = A) => status(child, scope, 'connected', 'probe');
  const reply = (
    child: FakeChild,
    sent: { requestId: string; generation: number },
    result: object = found(),
    over: object = {},
  ) =>
    child.emit('message', {
      type: 'lookup_result',
      ...A,
      requestId: sent.requestId,
      generation: sent.generation,
      result,
      ...over,
    });
  const live = async () => {
    const onInvalidated = vi.fn();
    const s = setup({ onInvalidated });
    const { a, b } = await started(s);
    connected(a);
    connected(b, B);
    const session = s.supervisor.session(A.channelAccountId)!;
    const ask = (notAfter = s.wall() + 10_000, generation = session.generation) =>
      s.supervisor.lookup(request, generation, notAfter);
    return { ...s, a, b, session, ask, onInvalidated };
  };

  it('has a session only while the account is connected, per account and tenant', async () => {
    const s = setup();
    const { a } = await started(s);
    expect(s.supervisor.session(A.channelAccountId)).toBeNull();
    await expect(s.supervisor.lookup(request, 1, s.wall() + 10_000)).resolves.toEqual({
      ...request,
      status: 'not_connected',
    });
    connected(a);
    const first = s.supervisor.session(A.channelAccountId.toUpperCase())!;
    expect(first.tenantId).toBe(TENANT);
    connected(a); // a probe heartbeat keeps the session
    expect(s.supervisor.session(A.channelAccountId)).toEqual(first);
    expect(s.supervisor.session(B.channelAccountId)).toBeNull();
    expect(a.of('lookup_request')).toEqual([]);
  });

  it('binds the request to the account child and takes its reply', async () => {
    const s = await live();
    const pending = s.ask();
    const [sent] = s.a.of('lookup_request');
    expect(sent).toMatchObject({ ...A, phone: PHONE, generation: s.session.generation });
    expect(s.b.of('lookup_request')).toEqual([]);
    reply(s.a, sent!);
    await expect(pending).resolves.toEqual(found());
    for (const secret of ['PRIVATE-UID', '+84']) expect(s.lines.join('')).not.toContain(secret);
  });

  it('ignores forged, mismatched, duplicate and late replies', async () => {
    const s = await live();
    let answered = 0;
    const pending = s.ask().then((result) => (answered++, result));
    const [sent] = s.a.of('lookup_request');
    reply(s.a, { ...sent!, requestId: REQ_1 });
    reply(s.a, { ...sent!, generation: sent!.generation + 1 });
    reply(s.a, sent!, { ...found(), phone: '+84912345679' });
    reply(s.a, sent!, { ...found(), status: 'found', uid: '' });
    reply(s.b, sent!); // another account's child sends this otherwise valid reply
    await flush();
    expect(answered).toBe(0);
    reply(s.a, sent!);
    reply(s.a, sent!, found('second')); // duplicate
    await expect(pending).resolves.toEqual(found());
    expect(answered).toBe(1);
    expect(s.logs().filter((l) => l.msg === GATEWAY_LOG.ipcRejected).length).toBeGreaterThan(3);
  });

  it('refuses an expired request and times out at notAfter, at most 10 s', async () => {
    const s = await live();
    await expect(s.ask(s.wall())).resolves.toMatchObject({ status: 'failed', reason: 'timeout' });
    expect(s.a.of('lookup_request')).toEqual([]);
    let done = false;
    const pending = s.ask(s.wall() + 60_000).then((result) => ((done = true), result));
    await s.advance(9_999);
    expect(done).toBe(false);
    await s.advance(1);
    await expect(pending).resolves.toEqual({ ...request, status: 'failed', reason: 'timeout' });
    reply(s.a, s.a.of('lookup_request')[0]!); // late: nothing left to settle
  });

  it('a post that never left answers not_connected', async () => {
    const s = await live();
    s.a.throwSend = true;
    await expect(s.ask()).resolves.toEqual({ ...request, status: 'not_connected' });
  });

  it.each([
    ['a disconnect', (s: Awaited<ReturnType<typeof live>>) => s.a.closeIpc()],
    ['an exit', (s: Awaited<ReturnType<typeof live>>) => s.a.exit(1)],
    [
      'a session drop',
      (s: Awaited<ReturnType<typeof live>>) => status(s.a, A, 'disconnected', 'closed'),
    ],
    [
      'an identity change',
      (s: Awaited<ReturnType<typeof live>>) => {
        s.a.emit('message', { type: 'credentials', ...A, credentials: CREDS, ...IDENTITY });
        const next = { ...IDENTITY, selfUid: 'another-self' };
        s.a.emit('message', { type: 'credentials', ...A, credentials: CREDS, ...next });
      },
    ],
    ['account removal', (s: Awaited<ReturnType<typeof live>>) => void s.supervisor.reconcile([])],
    ['shutdown', (s: Awaited<ReturnType<typeof live>>) => void s.supervisor.stop()],
  ])('retires the session and its pending lookup on %s', async (name, event) => {
    const s = await live();
    const other = s.supervisor.session(B.channelAccountId)!;
    const otherPending = s.supervisor.lookup(
      { ...B, phone: PHONE },
      other.generation,
      s.wall() + 10_000,
    );
    s.onInvalidated.mockClear();
    const pending = s.ask();
    const [sent] = s.a.of('lookup_request');
    event(s);
    await expect(pending).resolves.toEqual({ ...request, status: 'not_connected' });
    expect(s.onInvalidated).toHaveBeenCalledWith(A);
    expect(s.supervisor.session(A.channelAccountId)?.generation).not.toBe(s.session.generation);
    await expect(s.ask()).resolves.toMatchObject({ status: 'not_connected' });
    reply(s.a, sent!); // the retired child's answer goes nowhere
    if (name !== 'account removal' && name !== 'shutdown') {
      expect(s.supervisor.session(B.channelAccountId)).toEqual(other);
      const [b] = s.b.of('lookup_request');
      const result = { ...B, phone: PHONE, status: 'not_found' };
      s.b.emit('message', {
        type: 'lookup_result',
        ...B,
        requestId: b!.requestId,
        generation: b!.generation,
        result,
      });
      await expect(otherPending).resolves.toEqual(result);
    }
  });

  it('a replacement child gets a new generation and never takes the old one', async () => {
    const s = await live();
    s.a.exit(1);
    await s.advance(RESTART_BASE_MS);
    const next = s.childOf(A.channelAccountId)[1]!;
    connected(next);
    const session = s.supervisor.session(A.channelAccountId)!;
    expect(session.generation).toBeGreaterThan(s.session.generation);
    await expect(s.ask()).resolves.toEqual({ ...request, status: 'not_connected' });
    expect(next.of('lookup_request')).toEqual([]);
  });

  it('pending lookups leave the staff send capacity of the pending table', async () => {
    const s = await live();
    const pending = Array.from({ length: 4 }, () => s.ask());
    void s.supervisor.send({
      ...A,
      externalMessageId: REQ_2,
      origin: 'staff',
      priority: 'manual',
      threadType: 'user',
      threadId: '123',
      content: { type: 'text', text: 'Chào chị' },
      quoteMsgId: null,
    });
    expect(s.a.of('send')).toHaveLength(1);
    s.a.exit(1);
    await Promise.all(pending);
  });
});

describe('Supervisor profile()', () => {
  it('routes a profile to the current account child and clears its wait on reply', async () => {
    const s = setup(),
      { a, b } = await started(s);
    const pending = s.supervisor.profile(A.channelAccountId.toUpperCase(), 'PRIVATE-UID');
    const [request] = a.of('profile_request');
    expect(request).toMatchObject({ ...A, type: 'profile_request', uid: 'PRIVATE-UID' });
    expect(b.of('profile_request')).toEqual([]);
    const reply = {
      status: 'found',
      phone: '+84912345678',
      globalId: 'PRIVATE-GLOBAL',
      avatarUrl: null,
      displayName: null,
    };
    a.emit('message', { type: 'profile_result', ...A, requestId: request!.requestId, reply });
    await expect(pending).resolves.toEqual(reply);
    await s.advance(ZALO_PROFILE_WAIT_MS);
    expect(s.logs().filter((l) => l.msg === 'ipc.rejected')).toEqual([]);
    for (const secret of ['PRIVATE-UID', '+84', 'PRIVATE-GLOBAL'])
      expect(s.lines.join('')).not.toContain(secret);
  });
  it('waits for the queue, quota and provider budgets, then times out; exit remains unavailable', async () => {
    const s = setup();
    await expect(s.supervisor.profile(A.channelAccountId, 'u1')).resolves.toEqual({
      status: 'error',
      code: 'not_connected',
    });
    const { a } = await started(s);
    let answered = false;
    const pending = s.supervisor
      .profile(A.channelAccountId, 'u1')
      .then((reply) => ((answered = true), reply));
    expect(PROFILE_RESULT_MS).toBeGreaterThan(
      DEFAULT_SEND_LIMITS.maxWaitMs + DEFAULT_SEND_LIMITS.sendTimeoutMs + ZALO_PROFILE_WAIT_MS,
    );
    await s.advance(PROFILE_RESULT_MS - 1);
    expect(answered).toBe(false);
    await s.advance(1);
    await expect(pending).resolves.toEqual({ status: 'error', code: 'timeout' });
    const exited = s.supervisor.profile(A.channelAccountId, 'u1');
    a.exit(CHILD_EXIT.restart, true); // no need to wait for the IPC drain timer
    await expect(exited).resolves.toEqual({ status: 'error', code: 'unavailable' });
  });
  it('ignores an uncorrelated result and releases waits when a post fails', async () => {
    const s = setup(),
      { a } = await started(s);
    a.throwSend = true;
    await expect(s.supervisor.profile(A.channelAccountId, 'u1')).resolves.toEqual({
      status: 'error',
      code: 'unavailable',
    });
    a.throwSend = false;
    const pending = s.supervisor.profile(A.channelAccountId, 'u1');
    a.emit('message', {
      type: 'profile_result',
      ...A,
      requestId: REQ_1,
      reply: { status: 'missing' },
    });
    expect(s.logs().map((l) => l.code)).toContain('IPC_UNCORRELATED');
    a.emit('message', {
      type: 'profile_result',
      ...A,
      requestId: a.of('profile_request').at(-1)!.requestId,
      reply: { status: 'missing' },
    });
    await expect(pending).resolves.toEqual({ status: 'missing' });
  });
});

describe('Supervisor contacts()', () => {
  it('routes the request to its tenant/account, correlates the reply and never logs contacts', async () => {
    const s = setup(),
      { a, b } = await started(s);
    const pending = s.supervisor.contacts(A);
    const [request] = a.of('contacts_sync');
    expect(request).toMatchObject({ type: 'contacts_sync', ...A });
    expect(b.of('contacts_sync')).toEqual([]);
    const result = {
      ok: true,
      snapshot: {
        users: [
          {
            kind: 'user',
            externalId: 'PRIVATE-UID',
            displayName: 'Private Name',
            globalId: 'PRIVATE-GLOBAL',
            isFriend: true,
            avatarUrl: null,
          },
        ],
        groups: [],
        usersComplete: true,
        groupsComplete: true,
        dropped: 0,
      },
    };
    a.emit('message', { type: 'contacts_result', ...A, requestId: REQ_1, result });
    expect(s.logs().map((l) => l.code)).toContain('IPC_UNCORRELATED');
    a.emit('message', { type: 'contacts_result', ...A, requestId: request!.requestId, result });
    await expect(pending).resolves.toEqual(result);
    await expect(s.supervisor.contacts({ ...A, tenantId: B.channelAccountId })).resolves.toEqual({
      ok: false,
      code: 'not_connected',
    });
    for (const secret of ['PRIVATE-UID', 'PRIVATE-GLOBAL', 'Private Name'])
      expect(s.lines.join('')).not.toContain(secret);
  });

  it('releases contact waits after delivery failure, timeout and child exit', async () => {
    const s = setup();
    await expect(s.supervisor.contacts(A)).resolves.toEqual({ ok: false, code: 'not_connected' });
    const { a } = await started(s);
    a.throwSend = true;
    await expect(s.supervisor.contacts(A)).resolves.toEqual({ ok: false, code: 'contacts_failed' });
    a.throwSend = false;
    const timed = s.supervisor.contacts(A);
    await s.advance(CONTACTS_RESULT_MS);
    await expect(timed).resolves.toEqual({ ok: false, code: 'contacts_failed' });
    const exited = s.supervisor.contacts(A);
    a.exit(CHILD_EXIT.restart, true);
    await expect(exited).resolves.toEqual({ ok: false, code: 'contacts_failed' });
  });

  it('calls connection hooks on reconnect transitions and stop hooks when the child ends', async () => {
    const onConnected = vi.fn(),
      onStopped = vi.fn();
    const s = setup({ onConnected, onStopped }),
      { a } = await started(s);
    status(a, A, 'connected', 'login');
    status(a, A, 'connected', 'probe');
    status(a, A, 'disconnected', 'network');
    status(a, A, 'connected', 'reconnected');
    await flush();
    expect(onConnected.mock.calls).toEqual([[A], [A]]);
    a.exit(CHILD_EXIT.restart);
    status(a, A, 'connected', 'late');
    await flush();
    expect(onStopped.mock.calls).toEqual([[A]]);
    expect(onConnected).toHaveBeenCalledTimes(2);
  });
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

  it('exit 64 and 78 by the reason the child reported; unknown ones stay conservative', async () => {
    const { a, b } = await started(s);
    a.exit(CHILD_EXIT.terminal); // no reason seen
    b.exit(CHILD_EXIT.blocked); // a configuration fault (no scope reason)
    await s.advance(60 * 60_000);
    expect(s.children).toEqual([a, b]);
    expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'unknown_terminal');
    expect(s.quota.markTerminal).toHaveBeenCalledTimes(1); // 78 without a scope reason: memory only
    expect(s.supervisor.state(B.channelAccountId)).toBe('blocked');

    const t = setup();
    const { a: ta, b: tb } = await started(t);
    status(ta, A, 'disconnected', 'qr_declined');
    ta.exit(CHILD_EXIT.terminal);
    status(tb, B, 'blocked', 'scope_mismatch');
    tb.exit(CHILD_EXIT.blocked);
    await t.advance(60 * 60_000);
    expect(t.children).toEqual([ta, tb]);
    expect(t.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'qr_declined');
    expect(t.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[1], 'blocked');
  });

  it('a config exit 78 blocks in memory only; a reboot starts it again', async () => {
    const { b } = await started(s);
    status(b, B, 'blocked', 'config_invalid');
    b.exit(CHILD_EXIT.blocked);
    await s.advance(60 * 60_000);
    expect(s.supervisor.state(B.channelAccountId)).toBe('blocked');
    expect(s.quota.markTerminal).not.toHaveBeenCalled();
  });

  it('transient prepare and fork failures retry without using the crash budget', async () => {
    s.quota.load.mockResolvedValue({ ok: false, code: 'QUOTA_STATE_IO', retryable: true } as never);
    s.supervisor.start();
    await s.advance(3 * 60 * 60_000); // dozens of attempts, many within an hour
    expect(s.quota.load.mock.calls.length).toBeGreaterThan(2 * MAX_RESTARTS_PER_HOUR);
    expect(s.supervisor.state(A.channelAccountId)).toBe('waiting');
    expect(s.quota.markTerminal).not.toHaveBeenCalled();
    s.quota.load.mockResolvedValue({ ok: true, snapshot: null, terminal: null } as never);
    s.fork.mockImplementation(() => {
      throw new Error('EAGAIN');
    });
    await s.advance(3 * 60 * 60_000);
    expect(s.supervisor.state(A.channelAccountId)).toBe('waiting');
    expect(s.quota.markTerminal).not.toHaveBeenCalled();
  });

  it('a write that fails never blocks the queue; stop() still resolves', async () => {
    const { a, b } = await started(s);
    s.quota.reserve.mockRejectedValueOnce(new Error('boom'));
    a.emit('message', quotaRequest(REQ_1, s.wall()));
    a.emit('message', { type: 'credentials', ...IDENTITY, ...A, credentials: CREDS });
    await flush();
    expect(s.credentials.save).toHaveBeenCalledWith(ACCOUNTS[0], CREDS, IDENTITY);
    const stopped = s.supervisor.stop();
    a.exit(CHILD_EXIT.stopped);
    b.exit(CHILD_EXIT.stopped);
    await expect(stopped).resolves.toEqual({ timedOut: false });
  });

  it('a cross-account message after the end still blocks: restart cancelled, persisted', async () => {
    const { a } = await started(s);
    a.exit(CHILD_EXIT.restart);
    await flush();
    expect(s.supervisor.state(A.channelAccountId)).toBe('waiting');
    a.emit('message', quotaRequest(REQ_1, s.wall(), B)); // late, before the next child
    await s.advance(60 * 60_000);
    expect(s.childOf(A.channelAccountId)).toEqual([a]);
    expect(s.supervisor.state(A.channelAccountId)).toBe('blocked');
    expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'blocked');
  });

  it('starts nothing for a stored terminal marker or a bad state; retries transient IO', async () => {
    s.quota.load
      .mockResolvedValueOnce({
        ok: true,
        snapshot: null,
        terminal: { reason: 'taken_over', at: 1 },
      } as never)
      .mockResolvedValueOnce({ ok: false, code: 'QUOTA_STATE_IO', retryable: true } as never)
      .mockResolvedValueOnce({
        ok: true,
        snapshot: null,
        terminal: { reason: 'blocked', at: 1 },
      } as never);
    s.supervisor.start();
    await flush();
    expect(s.children).toEqual([]);
    expect(s.supervisor.state(A.channelAccountId)).toBe('terminal');
    expect(s.supervisor.state(B.channelAccountId)).toBe('waiting');
    expect(s.quota.markTerminal).not.toHaveBeenCalled(); // a loaded marker is kept as it is
    await s.advance(RESTART_BASE_MS);
    expect(s.forks).toEqual([]);
    expect(s.supervisor.state(B.channelAccountId)).toBe('blocked'); // the stored reason is kept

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
    a.emit('message', { type: 'credentials', ...IDENTITY, ...A, credentials: CREDS });
    await flush();
    expect(s.quota.reserve).not.toHaveBeenCalled();
    expect(s.credentials.save).not.toHaveBeenCalled();
    expect(next.of('quota_ack')).toEqual([]);
    expect(s.logs().map((l) => l.code)).toContain('IPC_STALE_CHILD');
  });

  it('acknowledges quota as recorded only once stored, at max(at, now)', async () => {
    const { a } = await started(s);
    let store = () => undefined as void;
    s.quota.reserve.mockImplementationOnce(
      () => new Promise((r) => (store = () => r({ outcome: 'recorded', overCeiling: false }))),
    );
    a.emit('message', quotaRequest(REQ_1, s.wall() + 5_000));
    await flush();
    expect(s.quota.reserve).toHaveBeenCalledWith(ACCOUNTS[0], 'send', s.wall() + 5_000);
    expect(a.of('quota_ack')).toEqual([]); // not stored yet
    store();
    await flush();
    a.emit('message', quotaRequest(REQ_2, s.wall() - 5_000));
    await flush();
    expect(s.quota.reserve).toHaveBeenLastCalledWith(ACCOUNTS[0], 'send', s.wall());
    expect(a.of('quota_ack')).toEqual([
      { type: 'quota_ack', ...A, requestId: REQ_1, kind: 'send', outcome: 'recorded' },
      { type: 'quota_ack', ...A, requestId: REQ_2, kind: 'send', outcome: 'recorded' },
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

    a.emit('message', {
      type: 'qr',
      ...A,
      image: QR_IMAGE,
      expiresAt: new Date(START + 60_000).toISOString(),
    });
    a.emit('message', { type: 'qr_cleared', ...A, reason: 'scanned' });

    s.credentials.save.mockRejectedValueOnce(new CredentialStoreError('CREDENTIALS_KEY_MISSING'));
    a.emit('message', { type: 'credentials', ...IDENTITY, ...A, credentials: CREDS });
    a.emit('message', {
      type: 'credentials',
      ...IDENTITY,
      ...A,
      credentials: { ...CREDS, imei: 'imei-2' },
    });
    await flush();
    expect(s.credentials.save.mock.calls.map(([, c]) => c.imei)).toEqual(['imei-1', 'imei-2']);
    expect(
      s.logs().map((l) => [l.msg, l.code ?? (l.err as { code?: string } | undefined)?.code]),
    ).toEqual(
      expect.arrayContaining([
        ['session.credentials_rejected', 'CREDENTIALS_KEY_MISSING'],
        ['session.credentials_saved', undefined],
      ]),
    );
    for (const text of s.lines) {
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
    expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'blocked'); // after a reboot too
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

  it('a disconnect right before the exit is normal: no warning, no kill timer', async () => {
    const { a } = await started(s);
    a.exit(CHILD_EXIT.restart); // disconnect, then exit
    await s.advance(STOP_KILL_MS + RESTART_BASE_MS);
    expect(a.signals).toEqual([]);
    expect(s.logs().map((l) => l.code)).not.toContain('CHILD_KILLED');
    expect(s.logs().map((l) => l.code)).not.toContain('IPC_DISCONNECTED');
  });

  it('a fork that never spawned restarts like a crash', async () => {
    const { a } = await started(s);
    a.pid = undefined;
    a.emit('error', new Error('spawn ENOENT'));
    await s.advance(RESTART_BASE_MS);
    expect(s.childOf(A.channelAccountId)).toHaveLength(2);
  });

  describe('takeover always wins', () => {
    const takenOver = (child: FakeChild) => {
      const status = { ...A, state: 'taken_over', reason: 'taken_over', closeCode: 3003 };
      const at = new Date(START).toISOString();
      child.emit('message', { type: 'status', ...A, status: { ...status, lastProbeAt: null, at } });
    };
    const expectTakenOver = async (child: FakeChild) => {
      await s.advance(24 * 60 * 60_000);
      expect(s.childOf(A.channelAccountId)).toEqual([child]);
      expect(s.supervisor.state(A.channelAccountId)).toBe('terminal');
      expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'taken_over');
    };

    it('over an exit 1 (a drain fault after the takeover)', async () => {
      const { a } = await started(s);
      takenOver(a);
      a.exit(CHILD_EXIT.restart);
      await expectTakenOver(a);
    });

    it('over a stop the supervisor asked for', async () => {
      const { a, b } = await started(s);
      const stopped = s.supervisor.stop();
      await flush();
      takenOver(a);
      a.exit(CHILD_EXIT.stopped);
      b.exit(CHILD_EXIT.stopped);
      await stopped;
      expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'taken_over');
      expect(s.supervisor.state(A.channelAccountId)).toBe('terminal');
    });

    it('when the taken_over status arrives after the exit, before the IPC is drained', async () => {
      const { a } = await started(s);
      a.exit(CHILD_EXIT.terminal, true);
      takenOver(a);
      a.closeIpc();
      await expectTakenOver(a);
      expect(s.quota.markTerminal).not.toHaveBeenCalledWith(ACCOUNTS[0], 'qr_declined');
    });

    it('an exit whose IPC never closes is decided after IPC_SETTLE_MS', async () => {
      const { a } = await started(s);
      a.exit(CHILD_EXIT.restart, true);
      await s.advance(IPC_SETTLE_MS - 1);
      expect(s.supervisor.state(A.channelAccountId)).toBe('running');
      await s.advance(1);
      expect(s.supervisor.state(A.channelAccountId)).toBe('waiting');
    });
  });

  it('retries a retryable marker failure; stop() wakes it for one final attempt', async () => {
    const io = () => new QuotaStoreError('QUOTA_STATE_IO');
    s.quota.markTerminal.mockRejectedValueOnce(io()).mockRejectedValueOnce(io());
    const { a, b } = await started(s);
    a.exit(CHILD_EXIT.terminal);
    await flush();
    expect(s.quota.markTerminal).toHaveBeenCalledTimes(1);
    expect(s.supervisor.state(A.channelAccountId)).toBe('terminal'); // in memory meanwhile
    s.supervisor.start();
    await flush();
    expect(s.childOf(A.channelAccountId)).toEqual([a]);
    await s.advance(RESTART_BASE_MS);
    expect(s.quota.markTerminal).toHaveBeenCalledTimes(2);
    let done = false;
    void s.supervisor.stop().then(() => (done = true));
    b.exit(CHILD_EXIT.stopped);
    await flush(); // no 20 s wait: stop() woke the retry
    expect(s.quota.markTerminal).toHaveBeenCalledTimes(3);
    expect(done).toBe(true);
  });

  it('gives up a non-retryable marker failure; the account rests, later writes still run', async () => {
    s.quota.markTerminal.mockRejectedValueOnce(new QuotaStoreError('QUOTA_STATE_CORRUPT'));
    const { a } = await started(s);
    a.exit(CHILD_EXIT.terminal);
    await s.advance(60 * 60_000);
    expect(s.quota.markTerminal).toHaveBeenCalledTimes(1);
    expect(s.logs().map((l) => (l.err as { code?: string } | undefined)?.code)).toContain(
      'QUOTA_STATE_CORRUPT',
    );
    s.supervisor.start();
    await flush();
    expect(s.childOf(A.channelAccountId)).toEqual([a]);
    expect(s.supervisor.state(A.channelAccountId)).toBe('terminal');
    a.emit('message', { type: 'credentials', ...IDENTITY, ...A, credentials: CREDS }); // its last message
    await flush();
    expect(s.credentials.save).toHaveBeenCalledWith(ACCOUNTS[0], CREDS, IDENTITY); // behind the failure
  });

  describe('a cross-account message blocks over any order of arrival', () => {
    it('after the exit, within the IPC settle window', async () => {
      const { a } = await started(s);
      a.exit(CHILD_EXIT.restart, true);
      a.emit('message', quotaRequest(REQ_1, s.wall(), B));
      a.closeIpc();
      await s.advance(60 * 60_000);
      expect(s.childOf(A.channelAccountId)).toEqual([a]);
      expect(s.supervisor.state(A.channelAccountId)).toBe('blocked');
      expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'blocked');
    });

    it('during a requested stop, and over a takeover', async () => {
      const { a, b } = await started(s);
      const stopped = s.supervisor.stop();
      await flush();
      a.emit('message', {
        type: 'status',
        ...A,
        status: {
          ...{ ...A, state: 'taken_over', reason: 'taken_over', closeCode: 3000 },
          ...{ lastProbeAt: null, at: new Date(START).toISOString() },
        },
      });
      a.emit('message', quotaRequest(REQ_1, s.wall(), B));
      a.exit(CHILD_EXIT.stopped);
      b.exit(CHILD_EXIT.stopped);
      await stopped;
      expect(s.supervisor.state(A.channelAccountId)).toBe('blocked');
      expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'blocked');
      expect(s.quota.markTerminal).toHaveBeenCalledTimes(1);
    });
  });

  it('stop() is bounded when a child never exits, and waits for a launch in progress', async () => {
    let release = () => undefined as void;
    s.quota.load.mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = () =>
            r({ ok: true, snapshot: null, terminal: { reason: 'blocked', at: 1 } } as never);
        }),
    );
    s.supervisor.start();
    await flush();
    const b = s.childOf(B.channelAccountId)[0]!;
    b.kill = () => true; // SIGKILL ignored: no exit ever comes
    let done: { timedOut: boolean } | null = null;
    void s.supervisor.stop().then((r) => (done = r));
    await s.advance(STOP_KILL_MS + STOP_FLUSH_MS - 1);
    expect(done).toBeNull();
    release();
    await s.advance(1);
    expect(done).toEqual({ timedOut: true }); // observable to main.ts (exit 1)
    expect(s.logs().map((l) => l.code)).toContain('STOP_TIMEOUT');
    expect(s.supervisor.state(A.channelAccountId)).toBe('blocked'); // stored, not 'stopped'
  });

  it('stop() waits for a quota reservation being stored', async () => {
    const { a, b } = await started(s);
    let store = () => undefined as void;
    s.quota.reserve.mockImplementationOnce(
      () => new Promise((r) => (store = () => r({ outcome: 'recorded', overCeiling: false }))),
    );
    a.emit('message', quotaRequest(REQ_1, s.wall()));
    await flush();
    let done = false;
    void s.supervisor.stop().then(() => (done = true));
    a.exit(CHILD_EXIT.stopped);
    b.exit(CHILD_EXIT.stopped);
    await flush();
    expect(done).toBe(false);
    store();
    await flush();
    expect(done).toBe(true);
  });
  it('stop() resolves only once queued credential saves are stored', async () => {
    const { a, b } = await started(s);
    let saved = () => undefined as void;
    s.credentials.save.mockImplementationOnce(() => new Promise<void>((r) => (saved = r)));
    a.emit('message', { type: 'credentials', ...IDENTITY, ...A, credentials: CREDS });
    let done = false;
    void s.supervisor.stop().then(() => (done = true));
    a.exit(CHILD_EXIT.stopped);
    b.exit(CHILD_EXIT.stopped);
    await flush();
    expect(done).toBe(false);
    saved();
    await flush();
    expect(done).toBe(true);
  });

  it('start() is idempotent: running, waiting and ended accounts are kept', async () => {
    const { a, b } = await started(s);
    s.supervisor.start();
    await flush();
    expect(s.forks).toHaveLength(2);
    a.exit(CHILD_EXIT.restart);
    b.exit(CHILD_EXIT.blocked);
    await flush();
    s.supervisor.start();
    await s.advance(RESTART_BASE_MS - 1);
    expect(s.forks).toHaveLength(2); // the backoff holds, blocked stays down
    await s.advance(1);
    expect(s.forks).toEqual([A.channelAccountId, B.channelAccountId, A.channelAccountId]);
  });

  it('waits 10 s again after a healthy run', async () => {
    await started(s);
    for (const wait of [10_000, 20_000, 40_000]) {
      s.childOf(A.channelAccountId).at(-1)!.exit(1);
      await s.advance(wait);
    }
    await s.advance(HEALTHY_RUN_MS);
    s.childOf(A.channelAccountId).at(-1)!.exit(1);
    await s.advance(RESTART_BASE_MS);
    expect(s.childOf(A.channelAccountId)).toHaveLength(5);
  });
});

// S0-10i1: the dev server's hooks. The QR lives in memory only, while unexpired and while the child
// that showed it runs; a send reaches only the current child and an ambiguous end is `unknown`.
describe('Supervisor view() and send()', () => {
  let s: Setup;
  beforeEach(() => {
    s = setup();
  });
  const qr = (child: FakeChild, ttlMs = 60_000) =>
    child.emit('message', {
      type: 'qr',
      ...A,
      image: QR_IMAGE,
      expiresAt: new Date(s.wall() + ttlMs).toISOString(),
    });
  const command = (scope = A, id = '0199c000-0000-7000-8000-00000000e001') => ({
    ...scope,
    externalMessageId: id,
    origin: 'staff' as const,
    priority: 'manual' as const,
    threadType: 'user' as const,
    threadId: '123456789',
    content: { type: 'text' as const, text: 'Xin chao' },
    quoteMsgId: null,
  });
  const sentResult = (c: ReturnType<typeof command>, requestId: string) => ({
    type: 'send_result',
    ...A,
    requestId,
    result: {
      status: 'sent',
      ...A,
      externalMessageId: c.externalMessageId,
      externalEventId: '777',
      cliMsgId: '888',
      sentAt: START,
    },
  });

  it('shows the QR until cleared, expired, connected or the child ends', async () => {
    const { a } = await started(s);
    expect(s.supervisor.view(A.channelAccountId)).toEqual({
      state: 'running',
      session: null,
      qr: null,
    });
    qr(a);
    expect(s.supervisor.view(A.channelAccountId.toUpperCase())?.qr?.image).toBe(QR_IMAGE);
    expect(s.supervisor.view(B.channelAccountId)?.qr).toBeNull(); // per account
    a.emit('message', { type: 'qr_cleared', ...A, reason: 'declined' });
    expect(s.supervisor.view(A.channelAccountId)?.qr).toBeNull();

    qr(a, 30_000);
    await s.advance(30_000);
    expect(s.supervisor.view(A.channelAccountId)?.qr).toBeNull(); // expired by the wall clock

    qr(a);
    status(a, A, 'connected', 'login');
    expect(s.supervisor.view(A.channelAccountId)).toMatchObject({
      session: { state: 'connected', reason: 'login' },
      qr: null,
    });

    qr(a);
    a.exit(CHILD_EXIT.restart);
    await flush();
    expect(s.supervisor.view(A.channelAccountId)).toEqual({
      state: 'waiting',
      session: null, // the gone child's `connected` is not shown any more
      qr: null,
    });
    expect(s.supervisor.view('0199c000-0000-7000-8000-0000000000ff')).toBeUndefined();
    expect(s.lines.join('')).not.toContain(QR_IMAGE);
  });

  it('keeps no QR or status of an exited child (inside and after the IPC settle window)', async () => {
    const { a } = await started(s);
    a.exit(CHILD_EXIT.restart, true); // exit first, IPC still open: run.code set, not finished
    qr(a);
    status(a, A, 'connected', 'login');
    expect(s.supervisor.view(A.channelAccountId)).toMatchObject({ session: null, qr: null });
    await s.advance(2_000); // settle timer: the run is finished, its messages still accepted
    qr(a);
    status(a, A, 'connected', 'login');
    expect(s.supervisor.view(A.channelAccountId)).toMatchObject({ session: null, qr: null });
  });

  it('posts a validated send to the current child and resolves with its result', async () => {
    const { a, b } = await started(s);
    const c = command();
    const pending = s.supervisor.send(c);
    await flush();
    const [posted] = a.of('send');
    expect(posted).toMatchObject({
      type: 'send',
      ...A,
      requestId: c.externalMessageId,
      command: c,
    });
    expect(b.of('send')).toEqual([]);
    a.emit('message', sentResult(c, posted!.requestId));
    await expect(pending).resolves.toMatchObject({ status: 'sent', externalEventId: '777' });
    expect(s.lines.join('')).not.toContain('Xin chao');

    // Re-sent once answered: the same requestId again, which the child answers from AnsweredRequests.
    const again = s.supervisor.send(c);
    await flush();
    expect(a.of('send').map((m) => m.requestId)).toEqual([
      c.externalMessageId,
      c.externalMessageId,
    ]);
    a.emit('message', sentResult(c, c.externalMessageId));
    await expect(again).resolves.toMatchObject({ status: 'sent' });
  });

  it("refuses unsent when not running or for another account's command", async () => {
    await expect(s.supervisor.send(command())).resolves.toMatchObject({
      status: 'failed',
      error: 'not_connected',
      retryable: true,
    });
    const { a } = await started(s);
    const foreign = { ...command(), tenantId: '0199c000-0000-7000-8000-000000000002' };
    await expect(s.supervisor.send(foreign)).resolves.toMatchObject({ error: 'invalid_command' });
    expect(a.of('send')).toEqual([]);
  });

  it('reports `unknown` (never resent) on timeout, a failed post or the child ending', async () => {
    const { a } = await started(s);
    const timedOut = s.supervisor.send(command());
    await s.advance(SEND_RESULT_MS);
    await expect(timedOut).resolves.toMatchObject({ error: 'unknown', retryable: false });
    const [late] = a.of('send');
    a.emit('message', sentResult(command(), late!.requestId)); // late: taken, no warning
    expect(s.logs().filter((l) => l.msg === 'ipc.rejected')).toEqual([]);

    const id2 = '0199c000-0000-7000-8000-00000000e002';
    const ended = s.supervisor.send(command(A, id2));
    await flush();
    a.exit(CHILD_EXIT.restart);
    await expect(ended).resolves.toMatchObject({ error: 'unknown' });
    expect(a.of('send')).toHaveLength(2); // each posted once

    await s.advance(RESTART_BASE_MS);
    const next = s.childOf(A.channelAccountId).at(-1)!;
    expect(next).not.toBe(a);
    next.failSend = true;
    const lost = s.supervisor.send(command(A, '0199c000-0000-7000-8000-00000000e003'));
    await expect(lost).resolves.toMatchObject({ error: 'unknown' });
  });

  it('joins a repeat of an id in flight: one post, the same result for both callers', async () => {
    const { a } = await started(s);
    const c = command();
    const first = s.supervisor.send(c);
    const second = s.supervisor.send(c); // a double click or a job retry
    await flush();
    expect(a.of('send')).toHaveLength(1);
    a.emit('message', sentResult(c, c.externalMessageId));
    await expect(first).resolves.toMatchObject({ status: 'sent' });
    await expect(second).resolves.toMatchObject({ status: 'sent' });

    const timedOut = s.supervisor.send(command(A, '0199c000-0000-7000-8000-00000000e005'));
    await s.advance(SEND_RESULT_MS);
    await expect(timedOut).resolves.toMatchObject({ error: 'unknown' });
    const again = s.supervisor.send(command(A, '0199c000-0000-7000-8000-00000000e005'));
    await expect(again).resolves.toMatchObject({ error: 'unknown' }); // its late marker: unposted
    expect(a.of('send')).toHaveLength(2);
  });

  it('hands a late result to onLateResult (logged by code only)', async () => {
    const onLateResult = vi.fn();
    s = setup({ onLateResult });
    const { a } = await started(s);
    const c = command();
    const pending = s.supervisor.send(c);
    await s.advance(SEND_RESULT_MS);
    await expect(pending).resolves.toMatchObject({ error: 'unknown' });
    a.emit('message', sentResult(c, c.externalMessageId));
    expect(onLateResult).toHaveBeenCalledWith(
      ACCOUNTS[0],
      c.externalMessageId,
      expect.objectContaining({ status: 'sent', externalEventId: '777' }),
    );
    expect(s.logs().map((l) => l.code)).toContain('LATE_SEND_RESULT');
    expect(s.lines.join('')).not.toContain('Xin chao');
  });

  it('logs the numeric code of a late failed send under its own account only', async () => {
    const { a } = await started(s);
    const c = command();
    const pending = s.supervisor.send(c);
    await s.advance(SEND_RESULT_MS);
    await expect(pending).resolves.toMatchObject({ error: 'unknown' });
    a.emit('message', {
      ...sentResult(c, c.externalMessageId),
      result: {
        status: 'failed',
        ...A,
        externalMessageId: c.externalMessageId,
        error: 'unknown',
        retryable: false,
        sdkCode: 216,
      },
    });
    const late = s.logs().filter((l) => l.code === 'LATE_SEND_RESULT');
    expect(late).toEqual([expect.objectContaining({ ...A, sdkCode: 216 })]);
    expect(s.logs().filter((l) => l.sdkCode !== undefined)).toEqual(late);
    expect(s.lines.join('')).not.toContain('Xin chao');
  });

  it('keeps one pending table per account: a full account never blocks another', async () => {
    const { a, b } = await started(s);
    const id = (i: number) => `0199c000-0000-7000-8000-${i.toString(16).padStart(12, '0')}`;
    for (let i = 0; i < MAX_PENDING_REQUESTS; i++) void s.supervisor.send(command(A, id(i)));
    await flush();
    const full = s.supervisor.send(command(A, id(MAX_PENDING_REQUESTS)));
    await expect(full).resolves.toMatchObject({ error: 'temporary', retryable: true });
    const other = s.supervisor.send(command(B, id(1)));
    await flush();
    expect(b.of('send')).toHaveLength(1);
    const r = sentResult(command(B, id(1)), id(1));
    b.emit('message', { ...r, ...B, result: { ...r.result, ...B } });
    await expect(other).resolves.toMatchObject({ status: 'sent' });
    expect(a.of('send')).toHaveLength(MAX_PENDING_REQUESTS);
  });

  it('refuses an attempt outside 0..MAX_SEND_ATTEMPT, unposted', async () => {
    const { a } = await started(s);
    for (const attempt of [-1, 1.5, Number.NaN, MAX_SEND_ATTEMPT + 1]) {
      const r = s.supervisor.send(command(), attempt);
      await expect(r).resolves.toMatchObject({ error: 'invalid_command', retryable: false });
    }
    expect(a.of('send')).toEqual([]);
    void s.supervisor.send(command(), MAX_SEND_ATTEMPT);
    await flush();
    expect(a.of('send')).toHaveLength(1);
  });

  it('reports `not_connected` (retryable) only when the post provably never left', async () => {
    const { a } = await started(s);
    a.throwSend = true;
    const thrown = s.supervisor.send(command());
    await expect(thrown).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    a.throwSend = false;
    const retried = s.supervisor.send(command()); // the same id: no late marker, posted now
    await flush();
    expect(a.of('send')).toHaveLength(1);
    a.emit('message', sentResult(command(), command().externalMessageId));
    await expect(retried).resolves.toMatchObject({ status: 'sent' });
    a.failSend = true; // the callback's error: it may have been delivered
    const failedPost = s.supervisor.send(command(A, '0199c000-0000-7000-8000-00000000e004'));
    await expect(failedPost).resolves.toMatchObject({ error: 'unknown', retryable: false });
  });

  it('uses a distinct, deterministic requestId per attempt', async () => {
    const { a } = await started(s);
    const c = command();
    for (const attempt of [1, 2, 1]) void s.supervisor.send(c, attempt);
    await flush();
    const ids = a.of('send').map((m) => m.requestId);
    expect(ids).toHaveLength(2); // attempt 1 again: still open, not posted twice
    expect(new Set([...ids, c.externalMessageId]).size).toBe(3);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('account reconciliation', () => {
  const running = { ...A, desiredState: 'running' as const };
  it('adds, stops, resumes and removes accounts, serially and idempotently', async () => {
    const s = setup({ accounts: [] });
    await s.supervisor.reconcile([running]);
    expect(s.forks).toEqual([A.channelAccountId]);
    await s.supervisor.reconcile([running]);
    expect(s.forks).toHaveLength(1);
    const stopped = s.supervisor.reconcile([{ ...running, desiredState: 'stopped' }]);
    const resumed = s.supervisor.reconcile([running]); // waits for the stop/drain
    await flush();
    expect(s.children[0]!.of('stop')).toHaveLength(1);
    expect(s.forks).toHaveLength(1);
    s.children[0]!.exit(CHILD_EXIT.stopped);
    await stopped;
    await resumed;
    expect(s.supervisor.state(A.channelAccountId)).toBe('running');
    expect(s.forks).toHaveLength(2);
    const removed = s.supervisor.reconcile([]);
    await flush();
    expect(s.children[1]!.of('stop')).toHaveLength(1);
    s.children[1]!.exit(CHILD_EXIT.stopped);
    await removed;
    expect(s.supervisor.state(A.channelAccountId)).toBeUndefined();
    await s.supervisor.stop();
    await s.supervisor.reconcile([running]);
    expect(s.forks).toHaveLength(2);
  });
  it('rests in stopped until a later running listing', async () => {
    const s = setup({ accounts: [] });
    await s.supervisor.reconcile([{ ...running, desiredState: 'stopped' }]);
    expect(s.supervisor.state(A.channelAccountId)).toBe('stopped');
    expect(s.forks).toEqual([]);
    await s.supervisor.reconcile([running]);
    const stopped = s.supervisor.reconcile([{ ...running, desiredState: 'stopped' }]);
    await flush();
    s.children[0]!.exit(CHILD_EXIT.stopped);
    await stopped;
    expect(s.supervisor.state(A.channelAccountId)).toBe('stopped');
    await s.supervisor.stop();
  });
  it.each([CHILD_EXIT.blocked, CHILD_EXIT.terminal])(
    'never relaunches a resting verdict %s',
    async (code) => {
      const s = setup({ accounts: [] });
      await s.supervisor.reconcile([running]);
      s.children[0]!.exit(code);
      await flush();
      expect(['blocked', 'terminal']).toContain(s.supervisor.state(A.channelAccountId));
      await s.supervisor.reconcile([{ ...running, desiredState: 'stopped' }]);
      await s.supervisor.reconcile([running]);
      expect(s.forks).toHaveLength(1);
      await s.supervisor.stop();
    },
  );
  it('ignores a tenant conflict and logs a code without ids lists', async () => {
    const s = setup({ accounts: [] });
    await s.supervisor.reconcile([running]);
    await s.supervisor.reconcile([
      { ...running, tenantId: '0199c000-0000-7000-8000-000000000002', desiredState: 'stopped' },
    ]);
    expect(s.supervisor.state(A.channelAccountId)).toBe('running');
    expect(s.forks).toHaveLength(1);
    expect(s.logs()).toContainEqual(
      expect.objectContaining({ msg: 'supervisor.reconcile', code: 'ACCOUNT_SCOPE_CONFLICT' }),
    );
    const stopped = s.supervisor.stop();
    s.children[0]!.exit(CHILD_EXIT.stopped);
    await stopped;
  });
  it('does not fork after stop while a store read is pending', async () => {
    const loading = Promise.withResolvers<null>();
    const s = setup({
      accounts: [],
      credentials: { load: () => loading.promise, save: async () => undefined },
    });
    // Constructor/start launch is separate from the reconcile chain.
    const added = s.supervisor.reconcile([running]);
    await flush();
    const stopping = s.supervisor.stop();
    loading.resolve(null);
    await added;
    await stopping;
    expect(s.forks).toEqual([]);
  });
});

describe('reconciliation drain failures', () => {
  it.each(['stopped', 'removed'] as const)(
    'wakes a retrying terminal marker when %s without stopping the gateway',
    async (desired) => {
      const s = setup({ accounts: [ACCOUNTS[0]!] });
      s.quota.markTerminal.mockRejectedValue(new QuotaStoreError('QUOTA_STATE_IO'));
      const { a } = await started(s);
      a.exit(CHILD_EXIT.terminal);
      await flush();
      expect(s.quota.markTerminal).toHaveBeenCalledTimes(1);
      const listed: import('../db/gateway-db.js').ListedAccount[] = [
        { ...B, desiredState: 'running' },
      ];
      if (desired === 'stopped') listed.push({ ...A, desiredState: 'stopped' });
      await s.supervisor.reconcile(listed);
      expect(s.quota.markTerminal).toHaveBeenCalledTimes(2); // woken for one final attempt
      expect(s.supervisor.state(A.channelAccountId)).toBe(
        desired === 'removed' ? undefined : 'terminal',
      );
      expect(s.supervisor.state(B.channelAccountId)).toBe('running');
      await s.advance(RESTART_MAX_MS);
      expect(s.quota.markTerminal).toHaveBeenCalledTimes(2);
      const stopped = s.supervisor.stop();
      s.childOf(B.channelAccountId)[0]!.exit(CHILD_EXIT.stopped);
      await stopped;
    },
  );
  it('bounds a hung write, launches other accounts immediately and retains the old slot until drained', async () => {
    const s = setup({ accounts: [ACCOUNTS[0]!] });
    const saved = Promise.withResolvers<void>();
    s.credentials.save.mockImplementationOnce(() => saved.promise);
    const { a } = await started(s);
    a.emit('message', { type: 'credentials', ...IDENTITY, ...A, credentials: CREDS });
    await flush();
    a.exit(CHILD_EXIT.stopped);
    await flush();
    // Unrequested exit schedules a restart, which removal must cancel.
    let done = false;
    const reconcile = s.supervisor.reconcile([{ ...B, desiredState: 'running' }]).then(() => {
      done = true;
    });
    await flush();
    expect(s.supervisor.state(B.channelAccountId)).toBe('running');
    expect(done).toBe(false);
    await s.advance(STOP_FLUSH_MS);
    await reconcile;
    expect(done).toBe(true);
    expect(s.supervisor.state(A.channelAccountId)).toBe('stopped'); // retained, writes still in flight
    expect(s.logs()).toContainEqual(expect.objectContaining({ code: 'RECONCILE_DRAIN_TIMEOUT' }));
    saved.resolve();
    await flush();
    await s.supervisor.reconcile([{ ...B, desiredState: 'running' }]);
    expect(s.supervisor.state(A.channelAccountId)).toBeUndefined();
    const stopped = s.supervisor.stop();
    s.childOf(B.channelAccountId)[0]!.exit(CHILD_EXIT.stopped);
    await stopped;
  });
  it('retries DB_FAILED preparation without blocking or consuming the crash budget', async () => {
    const s = setup({ accounts: [ACCOUNTS[0]!] });
    s.credentials.load.mockRejectedValueOnce(new GatewayDbError('DB_FAILED'));
    s.supervisor.start();
    await flush();
    expect(s.supervisor.state(A.channelAccountId)).toBe('waiting');
    expect(s.forks).toEqual([]);
    expect(s.logs()).toContainEqual(expect.objectContaining({ code: 'DB_FAILED' }));
    await s.advance(RESTART_BASE_MS);
    expect(s.supervisor.state(A.channelAccountId)).toBe('running');
    expect(s.quota.markTerminal).not.toHaveBeenCalled();
    const stopped = s.supervisor.stop();
    s.children[0]!.exit(CHILD_EXIT.stopped);
    await stopped;
  });
});

it.each([
  ['CREDENTIALS_ACCOUNT_MISMATCH', 'ACCOUNT_MISMATCH'],
  ['CREDENTIALS_ACCOUNT_IN_USE', 'ACCOUNT_IN_USE'],
] as const)(
  'refuses %s, rests terminal and never logs its identity',
  async (errorCode, logCode) => {
    const s = setup();
    await started(s);
    const child = s.childOf(A.channelAccountId)[0]!;
    s.credentials.save.mockRejectedValueOnce(new DbCredentialError(errorCode));
    child.emit('message', {
      type: 'credentials',
      ...A,
      credentials: CREDS,
      selfUid: 'wrong-account-sentinel',
      displayName: 'Wrong Name Sentinel',
    });
    await flush();
    expect(child.of('credentials_refused')).toEqual([
      { type: 'credentials_refused', ...A, reason: 'account_mismatch' },
    ]);
    child.exit(CHILD_EXIT.terminal);
    await flush();
    expect(s.supervisor.state(A.channelAccountId)).toBe('terminal');
    expect(s.quota.markTerminal).not.toHaveBeenCalled(); // memory only, the store enum is unchanged
    expect(s.logs()).toContainEqual(
      expect.objectContaining({ msg: GATEWAY_LOG.credentialsRejected, code: logCode }),
    );
    expect(
      s
        .logs()
        .filter(
          (l) =>
            l.channelAccountId === A.channelAccountId &&
            l.msg === GATEWAY_LOG.childRestartScheduled,
        ),
    ).toEqual([]);
    await s.advance(RESTART_MAX_MS * 2);
    await s.supervisor.reconcile(ACCOUNTS.map((a) => ({ ...a, desiredState: 'running' })));
    expect(s.childOf(A.channelAccountId)).toHaveLength(1);
    expect(s.supervisor.state(A.channelAccountId)).toBe('terminal');
    for (const secret of [
      'wrong-account-sentinel',
      'Wrong Name Sentinel',
      CREDS.imei,
      CREDS.cookie[0]!.value,
    ])
      expect(s.lines.join('')).not.toContain(secret);
  },
);

it('acknowledges identity only after credentials are durably saved', async () => {
  const s = setup();
  const { a } = await started(s);
  const saved = Promise.withResolvers<void>();
  s.credentials.save.mockImplementationOnce(() => saved.promise);
  a.emit('message', { type: 'credentials', ...IDENTITY, ...A, credentials: CREDS });
  await flush();
  expect(a.of('credentials_saved')).toEqual([]);
  saved.resolve();
  await flush();
  expect(a.of('credentials_saved')).toEqual([{ type: 'credentials_saved', ...A }]);
});

describe('rescan and Redis QR lifecycle', () => {
  it('drains the old child and writes, wipes session and marker, restarts with null credentials, stores the new QR', async () => {
    const order: string[] = [];
    const clearSession = vi.fn(async () => {
      order.push('session');
    });
    const clearTerminal = vi.fn(async () => {
      order.push('terminal');
    });
    const qr = { put: vi.fn(async () => undefined), clear: vi.fn(async () => undefined) };
    const s = setup({ clearSession, qr });
    // Keep the existing quota fake and add the rescan capability explicitly.
    Object.assign(s.quota, { clearTerminal });
    const { a } = await started(s);
    status(a, A, 'taken_over', 'taken_over');
    const rescanning = s.supervisor.rescan(A.channelAccountId);
    expect(s.supervisor.rescan(A.channelAccountId)).toBe(rescanning);
    await flush();
    expect(a.of('stop')).toHaveLength(1);
    expect(clearSession).not.toHaveBeenCalled();
    a.emit('message', { type: 'credentials', ...A, credentials: CREDS, ...IDENTITY });
    a.exit(CHILD_EXIT.terminal);
    await rescanning;
    expect(s.credentials.save).toHaveBeenCalled();
    expect(s.quota.markTerminal).toHaveBeenCalledWith(ACCOUNTS[0], 'taken_over');
    expect(order).toEqual(['session', 'terminal']);
    const next = s.childOf(A.channelAccountId)[1]!;
    expect(next.of('start')[0]).toMatchObject({ credentials: null });
    expect(s.credentials.load).toHaveBeenCalledTimes(2); // the two initial accounts only
    const value = { image: QR_IMAGE, expiresAt: new Date(s.wall() + 60_000).toISOString() };
    next.emit('message', { type: 'qr', ...A, ...value });
    await flush();
    expect(qr.put).toHaveBeenCalledExactlyOnceWith(A, value);
    status(next, A, 'connected', 'logged_in');
    await flush();
    expect(qr.clear).toHaveBeenCalledWith(A);
  });
  it('clears QR on removal, ignores old child QR and exposes a copy of the last listing', async () => {
    const qr = { put: vi.fn(async () => undefined), clear: vi.fn(async () => undefined) };
    const s = setup({ qr });
    const { a } = await started(s);
    const removal = s.supervisor.reconcile([{ ...B, desiredState: 'running' }]);
    await flush();
    a.exit(CHILD_EXIT.stopped);
    await removal;
    expect(qr.clear).toHaveBeenCalledWith(A);
    expect(s.supervisor.listed(A.channelAccountId)).toBeUndefined();
    expect(s.supervisor.listed(B.channelAccountId)).toEqual({
      tenantId: TENANT,
      desiredState: 'running',
    });
    a.emit('message', {
      type: 'qr',
      ...A,
      image: QR_IMAGE,
      expiresAt: new Date(s.wall() + 60_000).toISOString(),
    });
    await flush();
    expect(qr.put).not.toHaveBeenCalled();
  });
  it('logs a QR failure by code, leaves the session running and keeps the dev page copy', async () => {
    const qr = {
      put: vi.fn(async () => {
        throw new Error(QR_IMAGE);
      }),
      clear: vi.fn(async () => undefined),
    };
    const s = setup({ qr });
    const { a } = await started(s);
    a.emit('message', {
      type: 'qr',
      ...A,
      image: QR_IMAGE,
      expiresAt: new Date(s.wall() + 60_000).toISOString(),
    });
    await flush();
    expect(s.supervisor.state(A.channelAccountId)).toBe('running');
    expect(s.supervisor.view(A.channelAccountId)?.qr?.image).toBe(QR_IMAGE);
    expect(a.of('stop')).toHaveLength(0);
    expect(s.lines.join('')).toContain('QR_STORE_FAILED');
    expect(s.lines.join('')).not.toContain(QR_IMAGE);
  });
  it('treats a dev credential identity mismatch as account_mismatch', async () => {
    const s = setup();
    s.credentials.save.mockRejectedValueOnce(
      new CredentialStoreError('CREDENTIALS_ACCOUNT_MISMATCH'),
    );
    const { a } = await started(s);
    a.emit('message', { type: 'credentials', ...A, credentials: CREDS, ...IDENTITY });
    await flush();
    expect(a.of('credentials_refused')).toEqual([
      { type: 'credentials_refused', ...A, reason: 'account_mismatch' },
    ]);
    a.exit(CHILD_EXIT.terminal);
    await s.advance(RESTART_MAX_MS);
    expect(s.supervisor.state(A.channelAccountId)).toBe('terminal');
    expect(s.childOf(A.channelAccountId)).toHaveLength(1);
    expect(s.lines.join('')).not.toContain(IDENTITY.selfUid);
  });
  it('does not relaunch when clearing a terminal marker fails', async () => {
    const s = setup({ clearSession: async () => undefined });
    Object.assign(s.quota, {
      clearTerminal: async () => {
        throw new QuotaStoreError('QUOTA_STATE_CORRUPT');
      },
    });
    const { a } = await started(s);
    const pending = s.supervisor.rescan(A.channelAccountId);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'QUOTA_STATE_CORRUPT' });
    await flush();
    a.exit(CHILD_EXIT.stopped);
    await rejected;
    expect(s.childOf(A.channelAccountId)).toHaveLength(1);
  });
});

it('does not expose a conflicting tenant listing as rescan authority', async () => {
  const s = setup();
  await started(s);
  await s.supervisor.reconcile([
    { ...A, tenantId: B.channelAccountId, desiredState: 'running' },
    { ...B, desiredState: 'running' },
  ]);
  expect(s.supervisor.listed(A.channelAccountId)).toBeUndefined();
});

it.each(['taken_over', 'qr_declined', 'unknown_terminal'] as const)(
  'rescan lifts stored %s and starts QR login',
  async (reason) => {
    let terminal: { reason: typeof reason; at: number } | null = { reason, at: START };
    const quota = {
      load: async () => ({ ok: true as const, snapshot: null, terminal }),
      reserve: async () => ({ outcome: 'recorded' as const, overCeiling: false }),
      markTerminal: async () => undefined,
      clearTerminal: vi.fn(async () => {
        terminal = null;
      }),
    };
    const clearSession = vi.fn(async () => undefined);
    const s = setup({ accounts: [ACCOUNTS[0]!], quota, clearSession });
    await started(s);
    expect(s.fork).not.toHaveBeenCalled();
    await s.supervisor.rescan(A.channelAccountId);
    expect(clearSession).toHaveBeenCalledOnce();
    expect(quota.clearTerminal).toHaveBeenCalledOnce();
    expect(s.childOf(A.channelAccountId)[0]!.of('start')[0]).toMatchObject({ credentials: null });
  },
);

it.each(['persisted', 'memory'] as const)(
  'refuses rescan of a %s blocked account without clearing or restarting',
  async (source) => {
    const clearSession = vi.fn(async () => undefined);
    const clearTerminal = vi.fn(async () => undefined);
    const qr = { put: vi.fn(async () => undefined), clear: vi.fn(async () => undefined) };
    const s = setup({ clearSession, qr });
    Object.assign(s.quota, { clearTerminal });
    const { a } = await started(s);
    if (source === 'persisted') {
      Object.assign(s.quota, {
        load: async () => ({
          ok: true,
          snapshot: null,
          terminal: { reason: 'blocked', at: START },
        }),
      });
    } else {
      a.emit('message', {
        type: 'qr',
        ...B,
        image: QR_IMAGE,
        expiresAt: new Date(s.wall() + 60_000).toISOString(),
      });
      a.exit(CHILD_EXIT.blocked);
      await flush();
      expect(s.supervisor.state(A.channelAccountId)).toBe('blocked');
    }
    const stops = a.of('stop').length;
    qr.clear.mockClear();
    await s.supervisor.rescan(A.channelAccountId);
    expect(clearSession).not.toHaveBeenCalled();
    expect(clearTerminal).not.toHaveBeenCalled();
    expect(qr.clear).not.toHaveBeenCalled();
    expect(a.of('stop')).toHaveLength(stops);
    expect(s.childOf(A.channelAccountId)).toHaveLength(1);
    expect(s.lines.join('')).toContain('RESCAN_BLOCKED');
  },
);

it('rechecks blocked after draining before clearing the session', async () => {
  const clearSession = vi.fn(async () => undefined),
    clearTerminal = vi.fn(async () => undefined);
  const s = setup({ clearSession });
  Object.assign(s.quota, { clearTerminal });
  const { a } = await started(s);
  const rescanning = s.supervisor.rescan(A.channelAccountId);
  await flush();
  a.emit('message', {
    type: 'qr',
    ...B,
    image: QR_IMAGE,
    expiresAt: new Date(s.wall() + 60_000).toISOString(),
  });
  a.exit(CHILD_EXIT.blocked);
  await rescanning;
  expect(clearSession).not.toHaveBeenCalled();
  expect(clearTerminal).not.toHaveBeenCalled();
  expect(s.childOf(A.channelAccountId)).toHaveLength(1);
  expect(s.lines.join('')).toContain('RESCAN_BLOCKED');
});

// S2-21a: the core reads session state only from the account stream; an end the child could not
// put there (killed, never opened Redis) or the supervisor's own verdict is written by `status`.
describe('Supervisor status stream', () => {
  type Written = { id: string; state: string; reason: string | null; at: number };
  function streamed(overrides: Partial<SupervisorDeps> = {}) {
    const written: Written[] = [];
    const write = vi.fn(async (account: { channelAccountId: string }, st: SessionStatus) => {
      written.push({
        id: account.channelAccountId,
        state: st.state,
        reason: st.reason,
        at: Date.parse(st.at),
      });
    });
    const t = setup({ status: write, ...overrides });
    const of = (id = A.channelAccountId) =>
      written.filter((w) => w.id === id).map((w) => `${w.state}:${w.reason ?? ''}`);
    return { ...t, written, write, of };
  }
  const iso = (ms: number) => new Date(ms).toISOString();
  /** A child status as the worker posts it; `on`: the child's writer took it (`streamed`). */
  const report = (
    child: FakeChild,
    scope: typeof A,
    state: string,
    reason: string | null,
    at: number,
    on = true,
  ) =>
    child.emit('message', {
      type: 'status',
      ...scope,
      status: { ...scope, state, reason, closeCode: null, lastProbeAt: null, at: iso(at) },
      streamed: on,
    });

  it('a killed child (no final status) is disconnected on the stream, after its last status', async () => {
    const t = streamed();
    const { a } = await started(t);
    const last = t.wall() + 5_000; // the child's clock ahead of ours: ours still comes later
    report(a, A, 'connected', null, last);
    a.exit(null); // SIGKILL / OOM: nothing more from the child
    await t.advance(IPC_SETTLE_MS);
    expect(t.of()).toEqual(['disconnected:child_exited']);
    expect(t.written[0]!.at).toBeGreaterThan(last);
    expect(t.of(B.channelAccountId)).toEqual([]); // the other account is untouched
    // The next child streams its own statuses; its own final one is not repeated.
    await t.advance(RESTART_BASE_MS);
    const next = t.childOf(A.channelAccountId)[1]!;
    report(next, A, 'connected', null, t.wall() + 10_000);
    report(next, A, 'disconnected', 'probe_timeout', t.wall() + 10_001);
    next.exit(CHILD_EXIT.restart);
    await t.advance(IPC_SETTLE_MS);
    expect(t.of()).toEqual(['disconnected:child_exited']);
  });

  it('statuses not streamed yet reset what the stream is known to show', async () => {
    const t = streamed();
    const { a } = await started(t);
    report(a, A, 'disconnected', 'probe_timeout', t.wall()); // A's final, streamed
    a.exit(CHILD_EXIT.restart);
    await t.advance(IPC_SETTLE_MS + RESTART_BASE_MS);
    const b = t.childOf(A.channelAccountId)[1]!;
    report(b, A, 'connecting', null, t.wall(), false); // backpressure: lands in the stream later
    report(b, A, 'connected', null, t.wall() + 1, false);
    b.exit(null); // SIGKILL: no final status from B
    await t.advance(IPC_SETTLE_MS);
    expect(t.of()).toEqual(['disconnected:child_exited']);
  });

  it('a final status the child could not stream is written by the supervisor', async () => {
    const t = streamed();
    const { a } = await started(t);
    report(a, A, 'blocked', 'config_invalid', t.wall(), false); // its Redis never opened
    a.exit(CHILD_EXIT.blocked);
    await t.advance(IPC_SETTLE_MS);
    expect(t.of()).toEqual(['blocked:config']);
  });

  it('streamed taken_over and account_mismatch ends are not written again', async () => {
    const t = streamed();
    const { a, b } = await started(t);
    report(a, A, 'taken_over', 'taken_over', t.wall());
    a.exit(CHILD_EXIT.terminal);
    report(b, B, 'qr_required', 'account_mismatch', t.wall());
    b.exit(CHILD_EXIT.terminal);
    await t.advance(IPC_SETTLE_MS);
    expect(t.supervisor.state(A.channelAccountId)).toBe('terminal');
    expect(t.written).toEqual([]);
  });

  it('an exhausted restart budget is blocked on the stream', async () => {
    const t = streamed();
    await started(t);
    for (let i = 0; i <= MAX_RESTARTS_PER_HOUR; i++) {
      t.childOf(A.channelAccountId).at(-1)!.exit(null);
      await t.advance(RESTART_MAX_MS);
    }
    expect(t.supervisor.state(A.channelAccountId)).toBe('blocked');
    expect(t.of()).toEqual(['disconnected:child_exited', 'blocked:restart_budget_exhausted']);
    const ats = t.written.map((w) => w.at);
    expect([...ats].sort((x, y) => x - y)).toEqual(ats);
  });

  it('prepare verdicts: a stored marker, a failed prepare, transient IO', async () => {
    const t = streamed();
    t.quota.load
      .mockResolvedValueOnce({
        ok: true,
        snapshot: null,
        terminal: { reason: 'taken_over', at: 1 },
      } as never)
      .mockRejectedValueOnce(new Error('boom'));
    t.supervisor.start();
    await flush();
    expect(t.of()).toEqual(['taken_over:taken_over']);
    expect(t.of(B.channelAccountId)).toEqual(['blocked:supervisor_prepare_failed']);

    const u = streamed();
    u.quota.load.mockResolvedValue({ ok: false, code: 'QUOTA_STATE_IO', retryable: true } as never);
    u.supervisor.start();
    await u.advance(3 * RESTART_MAX_MS);
    expect(u.of()).toEqual(['disconnected:quota_state_io']); // once, not on every retry
  });

  it('a failed stream write logs a code only and is tried again at the next end', async () => {
    const t = streamed();
    t.write.mockRejectedValueOnce(new Error(`redis ${COOKIE}`));
    const { a } = await started(t);
    a.exit(null);
    await t.advance(IPC_SETTLE_MS);
    expect(t.logs().map((l) => l.code)).toContain('STATUS_STREAM_FAILED');
    expect(t.lines.join('')).not.toContain(COOKIE);
    await t.advance(RESTART_BASE_MS);
    t.childOf(A.channelAccountId)[1]!.exit(null);
    await t.advance(IPC_SETTLE_MS);
    expect(t.of()).toEqual(['disconnected:child_exited']);
  });
});

describe('Supervisor sendVerification() (S11-04b)', () => {
  let s: Setup;
  beforeEach(() => {
    s = setup();
  });
  const verification = (requestId = REQ_1) => ({
    ...A,
    requestId,
    uid: '555000111',
    code: '123456',
  });
  const reply = (requestId = REQ_1, over: Record<string, unknown> = {}) => ({
    type: 'send_result',
    ...A,
    requestId,
    result: {
      status: 'sent',
      ...A,
      externalMessageId: requestId,
      externalEventId: '777',
      cliMsgId: null,
      sentAt: START,
      ...over,
    },
  });

  it('posts verify_send to the account child and returns the child result', async () => {
    const { a, b } = await started(s);
    const pending = s.supervisor.sendVerification(verification());
    await flush();
    expect(a.of('verify_send')).toEqual([
      { type: 'verify_send', ...A, requestId: REQ_1, uid: '555000111', code: '123456' },
    ]);
    expect(b.of('verify_send')).toEqual([]);
    expect(a.of('send')).toEqual([]);
    a.emit('message', reply());
    await expect(pending).resolves.toMatchObject({
      status: 'sent',
      externalMessageId: REQ_1,
      externalEventId: '777',
    });
  });

  it('reports `unknown` (never resent) on timeout and when the child ends', async () => {
    const { a } = await started(s);
    const timedOut = s.supervisor.sendVerification(verification());
    await s.advance(SEND_RESULT_MS);
    await expect(timedOut).resolves.toMatchObject({
      status: 'failed',
      error: 'unknown',
      retryable: false,
      externalMessageId: REQ_1,
    });
    const ended = s.supervisor.sendVerification(verification(REQ_2));
    await flush();
    a.exit(CHILD_EXIT.restart);
    await expect(ended).resolves.toMatchObject({ error: 'unknown', externalMessageId: REQ_2 });
    expect(a.of('verify_send')).toHaveLength(2); // each posted once
  });

  it('refuses unsent as not_connected (retryable) while the account has no running child', async () => {
    await expect(s.supervisor.sendVerification(verification())).resolves.toMatchObject({
      status: 'failed',
      error: 'not_connected',
      retryable: true,
      externalMessageId: REQ_1,
    });
    const { a } = await started(s);
    const unknownAccount = {
      ...verification(),
      channelAccountId: '0199c000-0000-7000-8000-0000000000ff',
    };
    await expect(s.supervisor.sendVerification(unknownAccount)).resolves.toMatchObject({
      error: 'not_connected',
    });
    expect(a.of('verify_send')).toEqual([]);
  });

  it('never posts the same requestId twice', async () => {
    const { a } = await started(s);
    const first = s.supervisor.sendVerification(verification());
    const second = s.supervisor.sendVerification(verification());
    await flush();
    expect(a.of('verify_send')).toHaveLength(1);
    await expect(second).resolves.toMatchObject({ error: 'unknown', retryable: false });
    a.emit('message', reply());
    await expect(first).resolves.toMatchObject({ status: 'sent' });
    expect(a.of('verify_send')).toHaveLength(1);
  });

  it('keeps the code out of the logs', async () => {
    const { a } = await started(s);
    const pending = s.supervisor.sendVerification(verification());
    await flush();
    a.emit('message', reply());
    await pending;
    expect(s.lines.join('')).not.toContain('123456');
    expect(s.lines.join('')).not.toContain('555000111');
  });
});
