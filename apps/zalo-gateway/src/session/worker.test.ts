// The session child worker over a fake zca-js SDK, an in-memory Redis stream (writer + gateway group)
// and one fake clock: no network, no real Zalo (invariant 10).
import { EventEmitter } from 'node:events';
import {
  renderPortalCodeMessage,
  zaloEventsStreamKey,
  type SendCommand,
  ZALO_PROFILE_WAIT_MS,
} from '@spamkt/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import type { RawStreamClient, RawStreamEntry } from '../channel/raw-consumer.js';
import type { TrimClient, TrimResult } from '../channel/stream-trim.js';
import { DEFAULT_SEND_LIMITS } from '../channel/send-limits.js';
import { AccountScopeError } from '../channel/send-queue.js';
import { QR_EVENT, type QrEvent, type ZcaApi, type ZcaClient } from '../channel/zca-port.js';
import { GatewayConfigError } from '../config.js';
import { createGatewayLogger } from '../logger.js';
import { Supervisor } from '../supervisor/supervisor.js';
import { EventStreamWriter, type StreamClient } from '../stream.js';
import type { ChildMessage } from './ipc.js';
import {
  CHILD_EXIT,
  EXIT_GRACE_MS,
  QUOTA_TIMEOUT_MS,
  SessionWorker,
  SHUTDOWN_TIMEOUT_MS,
  type WorkerStore,
} from './worker.js';

const TENANT = '0199b000-0000-7000-8000-000000000001';
const ACCOUNT = '0199b000-0000-7000-8000-0000000000a1';
const OTHER = '0199b000-0000-7000-8000-0000000000a2';
const SCOPE = { tenantId: TENANT, channelAccountId: ACCOUNT };
const SEND_1 = '0199b000-0000-7000-8000-00000000c001';
const SEND_2 = '0199b000-0000-7000-8000-00000000c002';
const REQ_1 = '0199b000-0000-7000-8000-00000000d001';
const REQ_2 = '0199b000-0000-7000-8000-00000000d002';
const CUSTOMER = '1000000000000000001';
const SPA = '2000000000000000002';
const LOGIN_UID = '3000000000000000003';
const START = Date.UTC(2026, 9, 23, 3, 0, 0);
const SECRET_TEXT = 'Chị Lan 0912345678 dị ứng';
const COOKIE = 'zpw_sek_secret_cookie';
const CREDS = { imei: 'imei-1', userAgent: 'UA/1', cookie: [{ key: 'zpw_sek', value: COOKIE }] };
const QR_IMAGE = 'iVBORw0KGgoAAAANSUhEUg==';
const TIMEOUT = DEFAULT_SEND_LIMITS.sendTimeoutMs;
const GROUP = `gateway:${ACCOUNT}`;

const command = (externalMessageId = SEND_1): SendCommand => ({
  ...SCOPE,
  externalMessageId,
  origin: 'staff',
  priority: 'manual',
  threadType: 'user',
  threadId: CUSTOMER,
  content: { type: 'text', text: SECRET_TEXT },
  quoteMsgId: null,
});
const message = (msgId: string) => ({
  type: 0,
  threadId: CUSTOMER,
  isSelf: false,
  data: { msgId, cliMsgId: `c${msgId}`, uidFrom: CUSTOMER, msgType: 'webchat', ts: String(START) },
});

const flush = async (rounds = 30) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 50 && !cond(); i++) await flush();
  expect(cond()).toBe(true);
};

/** The account stream and gateway group in memory; `gate` holds XADDs back (Redis slow). */
class FakeStore implements WorkerStore {
  readonly trimAgeMs = 259_200_000;
  readonly deadPinMaxMs = 604_800_000;
  readonly media = new Map<string, Uint8Array>();
  readMedia = async (key: string) => this.media.get(key) ?? null;
  deleteMedia = async (key: string) => void this.media.delete(key);
  readonly trim = {
    trim: vi.fn<TrimClient['trim']>(async () => ({ trimmed: 0, reason: 'ok', minId: null })),
  };
  readonly entries: (RawStreamEntry & { key: string })[] = [];
  readonly pel = new Set<string>();
  readonly acked = new Set<string>();
  readonly attempts = new Map<string, number>();
  group: number | null = null; // index of the next entry `>` reads
  gate: Promise<void> | null = null;
  closed = false;
  readonly stream: StreamClient = {
    xadd: async (key, fields) => {
      await this.gate;
      const map: Record<string, string> = {};
      for (let i = 0; i < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!;
      const id = `${START}-${this.entries.length + 1}`;
      this.entries.push({ id, fields: map, key });
      return id;
    },
  };
  readonly raw: RawStreamClient = {
    register: async () => undefined,
    createGroup: async () => {
      this.group ??= this.own().length;
      return this.group > 0 ? this.own()[this.group - 1]!.id : '0-0';
    },
    pending: async (_k, _g, after) => {
      const ids = [...this.pel];
      return after === '-' ? ids : ids.slice(ids.indexOf(after) + 1);
    },
    claim: async (_k, _g, _c, ids) => this.own().filter((e) => ids.includes(e.id)),
    read: async (_k, _g, _c, count) => {
      const next = this.own().slice(this.group!, this.group! + count);
      this.group! += next.length;
      for (const e of next) this.pel.add(e.id);
      return next;
    },
    attempt: async (_k, id) => {
      this.attempts.set(id, (this.attempts.get(id) ?? 0) + 1);
      return this.attempts.get(id)!;
    },
    ack: async (_k, _g, _a, ids) => {
      for (const id of ids) if (this.pel.delete(id)) this.acked.add(id);
    },
  };
  close = vi.fn(async () => void (this.closed = true));
  own = () => this.entries.filter((e) => e.key === zaloEventsStreamKey(ACCOUNT));
  of = (kind: string) => this.own().filter((e) => e.fields.kind === kind);
  /** Event entries other than session statuses (messages, recalls). */
  input = () => this.of('event').filter((e) => e.fields.event_type !== 'status');
  /** The `event_type=status` entries' `state:reason`, in stream order (what the core reads). */
  statuses = () =>
    this.of('event')
      .filter((e) => e.fields.event_type === 'status')
      .map((e) => JSON.parse(e.fields.payload!) as { state: string; reason: string | null })
      .map((p) => `${p.state}:${p.reason ?? ''}`);
}

class FakeListener extends EventEmitter {
  start = vi.fn();
  stop = vi.fn();
  requestOldMessages = vi.fn();
}

/** One clock for queue sleeps, lifecycle and worker timers; `advance` fires them in order. */
function fakeTime() {
  let now = START;
  type Due = { at: number; fire: () => void };
  const due: Due[] = [];
  const remove = (d: Due) => due.includes(d) && due.splice(due.indexOf(d), 1);
  const deps = {
    now: () => now,
    wall: () => now,
    random: () => 0,
    sleep: (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        const d = { at: now + ms, fire: resolve };
        due.push(d);
        signal?.addEventListener('abort', () => {
          remove(d);
          reject(new Error('aborted'));
        });
      }),
  };
  const scheduler = {
    setTimeout: (fn: () => void, ms: number) => {
      const d = { at: now + ms, fire: fn };
      due.push(d);
      return d;
    },
    clearTimeout: (d: unknown) => void remove(d as Due),
  };
  const advance = async (ms: number) => {
    const target = now + ms;
    await flush();
    for (;;) {
      due.sort((a, b) => a.at - b.at);
      const first = due[0];
      if (!first || first.at > target) break;
      due.shift();
      now = Math.max(now, first.at);
      first.fire();
      await flush();
    }
    now = target;
    await flush();
  };
  return { deps, scheduler, advance };
}

type Options = {
  store?: FakeStore;
  open?: () => Promise<WorkerStore>;
  shutdownTimeoutMs?: number;
  stickers?: NonNullable<ZcaApi['getStickersDetail']>;
  onPost?: (message: ChildMessage) => void;
};
function setup(o: Options = {}) {
  const time = fakeTime();
  /** `stuck`: the supervisor stops reading IPC; `breakWall`: the next wall-clock read throws. */
  const io = { stuck: false, breakWall: false };
  const wall = () => {
    if (!io.breakWall) return time.deps.wall();
    io.breakWall = false;
    throw new Error('clock');
  };
  const store = o.store ?? new FakeStore();
  const listener = new FakeListener();
  const api = {
    listener,
    getOwnId: vi.fn<ZcaApi['getOwnId']>(() => LOGIN_UID),
    sendMessage: vi.fn<ZcaApi['sendMessage']>(async () => ({ message: { msgId: 9001 } })),
    getUserInfo: vi.fn<ZcaApi['getUserInfo']>(async () => ({ changed_profiles: {} })),
    findUser: vi.fn<ZcaApi['findUser']>(async () => ({ uid: 'lookup-user', globalId: null })),
    getAllFriends: vi.fn<ZcaApi['getAllFriends']>(async () => []),
    getAllGroups: vi.fn<ZcaApi['getAllGroups']>(async () => ({ gridVerMap: {} })),
    getGroupInfo: vi.fn<ZcaApi['getGroupInfo']>(async () => ({ gridInfoMap: {} })),
    getCloudMessage: vi.fn<ZcaApi['getCloudMessage']>(async () => ({
      groupMsgs: [],
      hasMore: 0,
    })),
    getStickersDetail:
      o.stickers ?? vi.fn<NonNullable<ZcaApi['getStickersDetail']>>(async () => []),
  };
  let qr: ((e: QrEvent) => unknown) | undefined;
  const client: ZcaClient = {
    login: vi.fn(async () => api),
    loginQR: vi.fn((_o, cb) => {
      qr = cb;
      return new Promise<ZcaApi>(() => undefined);
    }),
  };
  const posted: ChildMessage[] = [];
  const exits: number[] = [];
  const codes: string[] = [];
  const trims: [TrimResult['reason'], number][] = [];
  const open = vi.fn(o.open ?? (async () => store));
  const sdk = vi.fn(() => client);
  const worker = new SessionWorker({
    scope: SCOPE,
    post: (m) => (
      posted.push(m),
      o.onPost?.(m),
      io.stuck ? new Promise(() => undefined) : Promise.resolve()
    ),
    exit: (code) => void exits.push(code),
    open,
    onError: (code) => void codes.push(code),
    onTrimmed: (reason, count) => void trims.push([reason, count]),
    time: { ...time.deps, wall },
    scheduler: time.scheduler,
    sdk,
    shutdownTimeoutMs: o.shutdownTimeoutMs,
  });
  const start = (credentials: typeof CREDS | null = CREDS, selfUid: string | null = SPA) =>
    worker.handle({
      type: 'start',
      ...SCOPE,
      account: { ...SCOPE, kind: 'zalo_personal', selfUid },
      credentials,
      quota: null,
    });
  const of = <T extends ChildMessage['type']>(type: T) =>
    posted.filter((m): m is Extract<ChildMessage, { type: T }> => m.type === type);
  const states = () => of('status').map((m) => `${m.status.state}:${m.status.reason ?? ''}`);
  /** Logged in, socket up, catch-up requested and its (empty) batch durable. */
  const connect = async (begin = true) => {
    if (begin) start();
    await until(() => vi.mocked(client.login).mock.calls.length > 0);
    await flush();
    listener.emit('connected');
    await time.advance(2_000);
    listener.emit('old_messages', [], 0);
    await until(() => states().includes('connected:'));
  };
  const send = (requestId: string, c = command()) =>
    worker.handle({ type: 'send', ...SCOPE, requestId, command: c });
  const ack = (outcome: 'recorded' | 'unavailable' = 'recorded') => {
    const request = of('quota_request').at(-1)!;
    worker.handle({
      type: 'quota_ack',
      ...SCOPE,
      requestId: request.requestId,
      kind: request.kind,
      outcome,
    });
  };
  const results = () => of('send_result').map((m) => [m.requestId, m.result]);
  const qrEvent = (type: QrEvent['type'], data: unknown = null) =>
    qr!({ type, data, actions: null });
  const s = {
    ...time,
    io,
    store,
    listener,
    api,
    client,
    sdk,
    open,
    worker,
    posted,
    exits,
    codes,
    trims,
  };
  const all = { ...s, start, of, states, connect, send, ack, results, qrEvent };
  running.push(all);
  return all;
}

let running: { worker: SessionWorker; advance: (ms: number) => Promise<void> }[] = [];
let unhandled: unknown[] = [];
const onUnhandled = (err: unknown) => unhandled.push(err);
beforeEach(() => {
  running = [];
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
});
afterEach(async () => {
  // No session (raw tail, timers) outlives its test.
  for (const s of running) {
    void s.worker.stop();
    await s.advance(TIMEOUT);
  }
  await flush();
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

describe('session worker start', () => {
  it('activates nothing before `start`: a send is refused unsent, a stop exits 0', async () => {
    const s = setup();
    s.send(REQ_1);
    await flush();
    expect(s.results()).toEqual([
      [
        REQ_1,
        expect.objectContaining({ status: 'failed', error: 'not_connected', retryable: true }),
      ],
    ]);
    s.worker.handle({ type: 'stop', ...SCOPE });
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.stopped]);
    expect(s.open).not.toHaveBeenCalled();
    expect(s.sdk).not.toHaveBeenCalled();
    s.start(); // after a stop: never opens a session
    await flush();
    expect(s.open).not.toHaveBeenCalled();
    expect(s.codes).toContain('start_refused');
  });

  it('replays what a dead child left (no new raw, acked) before the session opens', async () => {
    const store = new FakeStore();
    await store.raw.createGroup(zaloEventsStreamKey(ACCOUNT), GROUP, '$');
    const dead = new EventStreamWriter(store.stream, { ...SCOPE, kind: 'zalo_personal' });
    const raw = await dead.appendRaw({ listener: 'message', payload: message('5001') });
    await store.raw.read(zaloEventsStreamKey(ACCOUNT), GROUP, 'gateway', 10); // read, never finished
    const s = setup({ store });
    let atLogin: { acked: boolean; events: number } | null = null;
    vi.mocked(s.client.login).mockImplementation(async () => {
      atLogin = { acked: store.acked.has(raw.id), events: store.input().length };
      return s.api;
    });
    await s.connect();
    expect(atLogin).toEqual({ acked: true, events: 1 });
    expect(store.of('raw')).toHaveLength(1); // replayed from the stream, not appended again
    // Live input after recovery: raw, then its event, acked once terminal.
    s.listener.emit('message', message('5002'));
    await until(() => store.input().length === 2);
    // The tail polls the group in real time (pollMs 250): acked once read and terminal.
    await vi.waitFor(() => expect(store.of('raw').every((e) => store.acked.has(e.id))).toBe(true));
  });

  it('resolves a sticker image URL into the stored event; a lookup failure still stores it', async () => {
    const STICKER_URL = 'https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=21458&size=130';
    const stickers = vi.fn<NonNullable<ZcaApi['getStickersDetail']>>(async () => [
      { stickerWebpUrl: null, stickerUrl: STICKER_URL },
    ]);
    const s = setup({ stickers });
    await s.connect();
    const sticker = (msgId: string, id = 21458) => ({
      type: 0,
      threadId: CUSTOMER,
      isSelf: false,
      data: {
        msgId,
        cliMsgId: `c${msgId}`,
        uidFrom: CUSTOMER,
        msgType: 'chat.sticker',
        ts: String(START),
        content: { id, catId: 10302, type: 7 },
      },
    });
    s.listener.emit('message', sticker('5501'));
    await until(() => s.store.input().length === 1);
    const first = JSON.parse(s.store.input()[0]!.fields.payload!) as Record<string, unknown>;
    expect(first.attachment).toEqual({
      href: STICKER_URL,
      thumb: null,
      description: null,
      params: '{"id":21458,"catId":10302,"type":7}',
    });
    expect(stickers).toHaveBeenCalledWith(21458);
    expect(s.store.of('raw')[0]!.fields.payload).not.toContain('zadn.vn'); // raw stays untouched

    stickers.mockRejectedValueOnce(new Error(COOKIE));
    s.listener.emit('message', sticker('5502', 21459));
    await until(() => s.store.input().length === 2);
    const second = JSON.parse(s.store.input()[1]!.fields.payload!) as Record<string, unknown>;
    expect(second.attachment).toMatchObject({ href: null });
    expect(s.codes).toContain('sticker_skipped');
  });

  it('confirms the connection only once the catch-up batch is durable', async () => {
    const s = setup();
    s.start();
    await until(() => vi.mocked(s.client.login).mock.calls.length > 0);
    await flush();
    s.listener.emit('connected');
    await s.advance(2_000);
    expect(s.listener.requestOldMessages).toHaveBeenCalledTimes(2); // user + group
    const gate = Promise.withResolvers<void>();
    s.store.gate = gate.promise; // Redis slow: the batch is not durable yet
    s.listener.emit('old_messages', [message('6001')], 0);
    await s.advance(1_000);
    expect(s.states()).not.toContain('connected:');
    s.store.gate = null;
    gate.resolve();
    await until(() => s.states().includes('connected:'));
    expect(s.store.input()).toHaveLength(1);
  });

  it('blocks on a configuration fault and on another account’s message (no restart)', async () => {
    const config = setup({
      open: () => Promise.reject(new GatewayConfigError({ REDIS_HOST: 'required in production' })),
    });
    config.start();
    await until(() => config.exits.length > 0);
    expect(config.exits).toEqual([CHILD_EXIT.blocked]);
    expect(config.states()).toEqual(['blocked:config_invalid']);
    expect(config.of('status')[0]!.streamed).toBe(false); // no writer: the supervisor writes it
    expect(config.sdk).not.toHaveBeenCalled();

    const s = setup();
    await s.connect();
    s.worker.handle({ type: 'stop', tenantId: TENANT, channelAccountId: OTHER });
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.blocked]);
    // Exactly one final status: the adapter's `stopped` (our own close) is replaced, not added.
    expect(s.states()).toEqual([
      'connecting:',
      'connecting:',
      'connected:',
      'blocked:ipc_scope_mismatch',
    ]);
    expect(s.store.statuses()).toEqual(s.states()); // the worker's own final status too
    expect(s.store.closed).toBe(true);
  });

  it('a Redis failure at start restarts; a malformed IPC message is only reported', async () => {
    const s = setup({ open: () => Promise.reject(new Error('ECONNREFUSED 10.0.0.1')) });
    s.worker.handle({ type: 'start', ...SCOPE });
    await flush();
    expect(s.codes).toEqual(['ipc_invalid']);
    expect(s.exits).toEqual([]);
    s.start();
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.restart]);
    expect(s.states()).toEqual(['disconnected:start_failed']);
  });

  it('a listener that fails to start after login restarts with listener_start_failed', async () => {
    const s = setup();
    s.listener.start.mockImplementation(() => {
      throw new Error(`socket ${COOKIE}`);
    });
    s.start();
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.restart]);
    expect(s.states().at(-1)).toBe('disconnected:listener_start_failed');
  });
});

describe('session worker liveness', () => {
  it('exits for a restart when a probe gets no answer within 20 s', async () => {
    const s = setup();
    await s.connect();
    await s.advance(60_000);
    expect(s.listener.requestOldMessages).toHaveBeenCalledTimes(3); // the probe: user only
    await s.advance(19_999);
    expect(s.exits).toEqual([]);
    await s.advance(1);
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.restart]);
    expect(s.states().at(-1)).toBe('disconnected:probe_timeout');
    expect(s.store.statuses()).toEqual(s.states());
    expect(s.store.closed).toBe(true);
  });

  it('close 1006 exits for a restart; 3000 and 3003 are terminal taken_over', async () => {
    for (const [code, exit, state] of [
      [1006, CHILD_EXIT.restart, 'disconnected:listener_closed'],
      [3000, CHILD_EXIT.terminal, 'taken_over:taken_over'],
      [3003, CHILD_EXIT.terminal, 'taken_over:taken_over'],
    ] as const) {
      const s = setup();
      await s.connect();
      s.listener.emit('closed', code);
      await until(() => s.exits.length > 0);
      expect(s.exits).toEqual([exit]);
      expect(s.states().at(-1)).toBe(state);
      expect(s.of('status').at(-1)!.status.closeCode).toBe(code);
      expect(s.store.statuses()).toEqual(s.states());
      const last = s.store.of('event').at(-1)!;
      expect(last.fields.event_type).toBe('status');
      expect(JSON.parse(last.fields.payload!)).toMatchObject({
        state: state.split(':')[0],
        closeCode: code,
      });
    }
  });
});

describe('session worker sends and quota', () => {
  it('calls the provider only after the supervisor recorded the reservation', async () => {
    const s = setup();
    await s.connect();
    s.send(REQ_1);
    await until(() => s.of('quota_request').length === 1);
    expect(s.of('quota_request')[0]).toMatchObject({ kind: 'send', at: START + 2_000 + TIMEOUT }); // the queue's latest start, as is
    await s.advance(1_000);
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    s.ack();
    await until(() => s.results().length === 1);
    expect(s.api.sendMessage).toHaveBeenCalledOnce();
    expect(s.results()[0]).toEqual([
      REQ_1,
      expect.objectContaining({
        status: 'sent',
        externalMessageId: SEND_1,
        externalEventId: '9001',
      }),
    ]);
  });

  it('`unavailable`, a timeout or a lost ack never call the provider; a late ack is ignored', async () => {
    const s = setup();
    await s.connect();
    s.send(REQ_1);
    await until(() => s.of('quota_request').length === 1);
    s.ack('unavailable');
    await until(() => s.results().length === 1);
    s.send(REQ_2, command(SEND_2));
    await until(() => s.of('quota_request').length === 2);
    await s.advance(QUOTA_TIMEOUT_MS);
    await until(() => s.results().length === 2);
    s.ack(); // too late: uncorrelated, no call
    await s.advance(TIMEOUT);
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    for (const [, result] of s.results()) {
      expect(result).toMatchObject({ status: 'failed', error: 'temporary', retryable: true });
    }
    expect(s.codes).toEqual(
      expect.arrayContaining(['quota_unavailable', 'quota_timeout', 'quota_uncorrelated']),
    );
  });

  it('a duplicate requestId is never sent twice', async () => {
    const s = setup();
    await s.connect();
    s.send(REQ_1);
    s.send(REQ_1);
    await until(() => s.of('quota_request').length === 1);
    s.ack();
    await until(() => s.results().length === 1);
    await s.advance(TIMEOUT);
    expect(s.api.sendMessage).toHaveBeenCalledOnce();
    expect(s.codes).toContain('duplicate_request');
  });
});

describe('session worker portal verification codes (S11-04b)', () => {
  const verify = (requestId = REQ_1) =>
    ({ type: 'verify_send', ...SCOPE, requestId, uid: CUSTOMER, code: '123456' }) as const;

  it('sends the fixed template once the reservation is recorded; the result is keyed by requestId', async () => {
    const s = setup();
    await s.connect();
    s.worker.handle(verify());
    await until(() => s.of('quota_request').length === 1);
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    s.ack();
    await until(() => s.results().length === 1);
    expect(s.api.sendMessage).toHaveBeenCalledOnce();
    expect(s.api.sendMessage).toHaveBeenCalledWith(renderPortalCodeMessage('123456'), CUSTOMER, 0);
    expect(s.results()[0]).toEqual([
      REQ_1,
      expect.objectContaining({
        status: 'sent',
        tenantId: SCOPE.tenantId,
        channelAccountId: SCOPE.channelAccountId,
        externalMessageId: REQ_1,
      }),
    ]);
  });

  it('answers not_connected (retryable, unsent) before the session runs', async () => {
    const s = setup();
    s.worker.handle(verify());
    await flush();
    expect(s.results()).toEqual([
      [
        REQ_1,
        expect.objectContaining({
          status: 'failed',
          error: 'not_connected',
          retryable: true,
          externalMessageId: REQ_1,
        }),
      ],
    ]);
    expect(s.api.sendMessage).not.toHaveBeenCalled();
  });
});

describe('session worker profiles', () => {
  it.each([
    [
      'found',
      {
        changed_profiles: {
          x: {
            userId: CUSTOMER,
            phoneNumber: '84912345678',
            globalId: 'PRIVATE-GLOBAL',
            displayName: 'Chị Hoa',
          },
        },
      },
      {
        status: 'found',
        phone: '+84912345678',
        globalId: 'PRIVATE-GLOBAL',
        avatarUrl: null,
        displayName: 'Chị Hoa',
      },
    ],
    ['missing', { changed_profiles: {} }, { status: 'missing' }],
  ])('answers %s through the profile quota lane', async (_kind, response, reply) => {
    const s = setup();
    await s.connect();
    s.api.getUserInfo.mockResolvedValue(response);
    s.worker.handle({ type: 'profile_request', ...SCOPE, requestId: REQ_1, uid: CUSTOMER });
    await until(() => s.of('quota_request').length === 1);
    expect(s.of('quota_request')[0]?.kind).toBe('profile');
    expect(s.api.getUserInfo).not.toHaveBeenCalled();
    s.ack();
    await until(() => s.of('profile_result').length === 1);
    expect(s.of('profile_result')).toEqual([
      { type: 'profile_result', ...SCOPE, requestId: REQ_1, reply },
    ]);
    expect(s.api.getUserInfo).toHaveBeenCalledExactlyOnceWith(CUSTOMER);
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    expect(s.store.input()).toEqual([]); // profiles are never persisted in event streams
    for (const secret of [CUSTOMER, '+84', 'PRIVATE-GLOBAL', 'Chị Hoa'])
      expect(s.codes.join('')).not.toContain(secret);
  });

  it.each(['not_connected', 'unavailable', 'failed', 'timeout', 'rate_limited'])(
    'answers error %s with codes only',
    async (code) => {
      const s = setup();
      if (code === 'rate_limited') {
        s.worker.handle({
          type: 'start',
          ...SCOPE,
          account: { ...SCOPE, kind: 'zalo_personal', selfUid: SPA },
          credentials: CREDS,
          quota: { sends: [], bulk: [], lookups: [], profiles: Array(20).fill(START) },
        });
        await s.connect(false);
      } else if (code !== 'not_connected') await s.connect();
      if (code === 'failed')
        s.api.getUserInfo.mockRejectedValue(new Error('+84912345678 PRIVATE-GLOBAL'));
      if (code === 'timeout') s.api.getUserInfo.mockReturnValue(new Promise(() => undefined));
      s.worker.handle({ type: 'profile_request', ...SCOPE, requestId: REQ_1, uid: CUSTOMER });
      if (code !== 'not_connected' && code !== 'rate_limited') {
        await until(() => s.of('quota_request').length === 1);
        s.ack(code === 'unavailable' ? 'unavailable' : 'recorded');
        if (code === 'timeout') await s.advance(ZALO_PROFILE_WAIT_MS);
      }
      await until(() => s.of('profile_result').length === 1);
      expect(s.of('profile_result')[0]?.reply).toEqual({ status: 'error', code });
      expect(s.codes.join('')).not.toContain('+84');
      expect(s.codes.join('')).not.toContain('PRIVATE-GLOBAL');
      if (code === 'not_connected' || code === 'rate_limited') {
        expect(s.api.getUserInfo).not.toHaveBeenCalled();
        expect(s.of('quota_request')).toEqual([]);
      }
    },
  );

  it.each([0, 8_000])(
    'delivers a profile after 8 s behind a staff send and %i ms recording quota',
    async (quotaMs) => {
      const child = Object.assign(new EventEmitter(), {
        connected: true,
        pid: 4242,
        send: (message: unknown, callback: (err: Error | null) => void) => {
          s.worker.handle(message);
          callback(null);
          return true;
        },
        kill: () => true,
      });
      const s = setup({ onPost: (message) => child.emit('message', message) });
      const lines: string[] = [];
      const reserve = vi.fn(async (_account: unknown, kind: string) => {
        if (kind === 'profile' && quotaMs > 0) await s.deps.sleep(quotaMs);
        return { outcome: 'recorded', overCeiling: false } as const;
      });
      const supervisor = new Supervisor({
        accounts: [{ ...SCOPE, kind: 'zalo_personal' }],
        fork: () => child,
        credentials: { load: async () => CREDS, save: async () => undefined },
        quota: {
          load: async () => ({ ok: true, snapshot: null, terminal: null }),
          reserve,
          markTerminal: async () => undefined,
        },
        log: createGatewayLogger('trace', { write: (line: string) => void lines.push(line) }),
        now: s.deps.now,
        wallNow: s.deps.wall,
        scheduler: s.scheduler,
      });
      supervisor.start();
      await s.connect(false);
      s.api.sendMessage.mockImplementation(async () => {
        await s.deps.sleep(6_000);
        return { message: { msgId: 9001 } };
      });
      s.api.getUserInfo.mockImplementation(async () => {
        await s.deps.sleep(3_000);
        return { changed_profiles: { x: { userId: CUSTOMER, globalId: 'G1' } } };
      });
      const sent = supervisor.send(command());
      await until(() => s.api.sendMessage.mock.calls.length === 1);
      const reply = supervisor.profile(ACCOUNT, CUSTOMER);
      await s.advance(7_999);
      expect(reserve.mock.calls.filter(([, kind]) => kind === 'profile')).toEqual([]);
      expect(s.api.getUserInfo).not.toHaveBeenCalled();
      await s.advance(1 + quotaMs + 3_000);
      await expect(sent).resolves.toMatchObject({ status: 'sent' });
      await expect(reply).resolves.toEqual({
        status: 'found',
        phone: null,
        globalId: 'G1',
        avatarUrl: null,
        displayName: null,
      });
      expect(s.api.getUserInfo).toHaveBeenCalledExactlyOnceWith(CUSTOMER);
      expect(reserve.mock.calls.filter(([, kind]) => kind === 'profile')).toHaveLength(1);
      expect(lines.join('')).not.toContain('IPC_UNCORRELATED');
      const stop = supervisor.stop();
      child.connected = false;
      child.emit('disconnect');
      child.emit('exit', CHILD_EXIT.stopped);
      await stop;
    },
  );
});

describe('session worker phone lookups (S11-01b)', () => {
  const PHONE = '+84912345678';
  const lookup = (s: ReturnType<typeof setup>, notAfter = s.deps.wall() + 10_000) =>
    s.worker.handle({
      type: 'lookup_request',
      ...SCOPE,
      requestId: REQ_1,
      phone: PHONE,
      generation: 7,
      notAfter,
    });
  const answer = (result: object) => ({
    type: 'lookup_result',
    ...SCOPE,
    requestId: REQ_1,
    generation: 7,
    result: { ...SCOPE, phone: PHONE, ...result },
  });

  it('answers a found user through the lookup quota lane, with the request binding', async () => {
    const s = setup();
    await s.connect();
    lookup(s);
    await until(() => s.of('quota_request').length === 1);
    expect(s.of('quota_request')[0]?.kind).toBe('lookup');
    expect(s.api.findUser).not.toHaveBeenCalled();
    s.ack();
    await until(() => s.of('lookup_result').length === 1);
    expect(s.of('lookup_result')).toEqual([
      answer({ status: 'found', uid: 'lookup-user', globalId: null }),
    ]);
    expect(s.api.findUser).toHaveBeenCalledExactlyOnceWith('84912345678');
    expect(s.store.input()).toEqual([]);
    expect(s.codes.join('')).not.toContain('912345678');
  });

  it.each([
    ['not_connected', { status: 'not_connected' }],
    ['quota storage', { status: 'failed', reason: 'quota_unavailable' }],
    ['provider throw', { status: 'failed', reason: 'provider_error' }],
  ])('answers %s without SDK error text', async (kind, result) => {
    const s = setup();
    if (kind !== 'not_connected') await s.connect();
    s.api.findUser.mockRejectedValue(new Error(`${PHONE} PRIVATE-GLOBAL`));
    lookup(s);
    if (kind !== 'not_connected') {
      await until(() => s.of('quota_request').length === 1);
      s.ack(kind === 'quota storage' ? 'unavailable' : 'recorded');
    }
    await until(() => s.of('lookup_result').length === 1);
    expect(s.of('lookup_result')).toEqual([answer(result)]);
    expect(JSON.stringify(s.of('lookup_result'))).not.toContain('PRIVATE-GLOBAL');
  });

  it('refuses an expired request before any quota or SDK call', async () => {
    const s = setup();
    await s.connect();
    lookup(s, s.deps.wall());
    await until(() => s.of('lookup_result').length === 1);
    expect(s.of('lookup_result')).toEqual([answer({ status: 'failed', reason: 'timeout' })]);
    expect(s.of('quota_request')).toEqual([]);
    expect(s.api.findUser).not.toHaveBeenCalled();
  });

  it('serves a supervisor lookup end to end through the real child', async () => {
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      pid: 4242,
      send: (message: unknown, callback: (err: Error | null) => void) => {
        s.worker.handle(message);
        callback(null);
        return true;
      },
      kill: () => true,
    });
    const s = setup({ onPost: (message) => child.emit('message', message) });
    const supervisor = new Supervisor({
      accounts: [{ ...SCOPE, kind: 'zalo_personal' }],
      fork: () => child,
      credentials: { load: async () => CREDS, save: async () => undefined },
      quota: {
        load: async () => ({ ok: true, snapshot: null, terminal: null }),
        reserve: async () => ({ outcome: 'recorded', overCeiling: false }) as const,
        markTerminal: async () => undefined,
      },
      log: createGatewayLogger('silent'),
      now: s.deps.now,
      wallNow: s.deps.wall,
      scheduler: s.scheduler,
    });
    supervisor.start();
    await s.connect(false);
    const session = supervisor.session(ACCOUNT)!;
    const request = { ...SCOPE, phone: PHONE };
    const reply = supervisor.lookup(request, session.generation, s.deps.wall() + 10_000);
    await s.advance(5_000);
    await expect(reply).resolves.toEqual({
      ...request,
      status: 'found',
      uid: 'lookup-user',
      globalId: null,
    });
    const stop = supervisor.stop();
    child.connected = false;
    child.emit('disconnect');
    child.emit('exit', CHILD_EXIT.stopped);
    await stop;
  });
});

describe('session worker contacts (S15-15c)', () => {
  it('answers contacts_sync before the session runs with not_connected, no SDK call', async () => {
    const s = setup();
    s.worker.handle({ type: 'contacts_sync', ...SCOPE, requestId: REQ_1 });
    await until(() => s.of('contacts_result').length === 1);
    expect(s.of('contacts_result')).toEqual([
      {
        type: 'contacts_result',
        ...SCOPE,
        requestId: REQ_1,
        result: { ok: false, code: 'not_connected' },
      },
    ]);
    expect(s.api.getAllFriends).not.toHaveBeenCalled();
  });

  it('answers a connected session with a snapshot, outside the send queue', async () => {
    const s = setup();
    await s.connect();
    s.api.getAllFriends.mockResolvedValue([
      {
        userId: CUSTOMER,
        displayName: 'Chị Lan',
        zaloName: 'lan',
        globalId: 'PRIVATE-GLOBAL',
        phoneNumber: '84912345678',
        avatar: 'https://s120-ava-talk.zadn.vn/a/b.jpg?x=1',
        isFr: 1,
      },
      { userId: 'bad id', phoneNumber: '84912345679' },
    ]);
    s.api.getAllGroups.mockResolvedValue({ gridVerMap: { '4000000000000000004': '1' } });
    s.api.getGroupInfo.mockResolvedValue({
      gridInfoMap: {
        '4000000000000000004': {
          groupId: '4000000000000000004',
          name: 'Nhóm khách VIP',
          totalMember: 5,
          fullAvt: 'https://s120-ava-talk.zadn.vn/g/c.jpg',
        },
      },
    });
    s.worker.handle({ type: 'contacts_sync', ...SCOPE, requestId: REQ_1 });
    for (let i = 0; i < 5 && s.of('contacts_result').length === 0; i++) await s.advance(1_000);
    await until(() => s.of('contacts_result').length === 1);
    expect(s.of('contacts_result')[0]?.result).toEqual({
      ok: true,
      snapshot: {
        users: [
          {
            kind: 'user',
            externalId: CUSTOMER,
            displayName: 'Chị Lan',
            globalId: 'PRIVATE-GLOBAL',
            isFriend: true,
            phone: '+84912345678',
            avatarUrl: 'https://s120-ava-talk.zadn.vn/a/b.jpg?x=1',
          },
        ],
        groups: [
          {
            kind: 'group',
            externalId: '4000000000000000004',
            displayName: 'Nhóm khách VIP',
            memberCount: 5,
            avatarUrl: 'https://s120-ava-talk.zadn.vn/g/c.jpg',
          },
        ],
        usersComplete: false,
        groupsComplete: true,
        dropped: 1,
      },
    });
    expect(JSON.stringify(s.posted)).not.toContain('84912345679'); // the dropped row's
    expect(s.of('quota_request')).toEqual([]); // no send/lookup quota spent
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    expect(s.store.input()).toEqual([]); // contacts are never written to event streams
    for (const secret of [CUSTOMER, 'PRIVATE-GLOBAL', 'Chị Lan', '849123456'])
      expect(s.codes.join('')).not.toContain(secret);
  });

  it('answers busy while a collection runs and returns an incomplete snapshot on an SDK error', async () => {
    const s = setup();
    await s.connect();
    const friends = Promise.withResolvers<unknown>();
    s.api.getAllFriends.mockReturnValueOnce(friends.promise as never);
    s.worker.handle({ type: 'contacts_sync', ...SCOPE, requestId: REQ_1 });
    await flush();
    s.worker.handle({ type: 'contacts_sync', ...SCOPE, requestId: REQ_2 });
    await until(() => s.of('contacts_result').length === 1);
    expect(s.of('contacts_result')[0]).toMatchObject({
      requestId: REQ_2,
      result: { ok: false, code: 'busy' },
    });
    friends.resolve([]);
    s.api.getAllGroups.mockRejectedValue(new Error('+84912345678 sdk text'));
    for (let i = 0; i < 5 && s.of('contacts_result').length === 1; i++) await s.advance(1_000);
    await until(() => s.of('contacts_result').length === 2);
    // contacts_failed from one listing is partial discovery: the snapshot comes back incomplete.
    expect(s.of('contacts_result')[1]).toMatchObject({
      requestId: REQ_1,
      result: { ok: true, snapshot: { usersComplete: false, groupsComplete: false } },
    });
    expect(s.codes.join('')).not.toContain('+84');
  });

  it('delivers a snapshot through the real supervisor and worker IPC boundaries', async () => {
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      pid: 4242,
      send: (message: unknown, callback: (err: Error | null) => void) => {
        s.worker.handle(message);
        callback(null);
        return true;
      },
      kill: () => true,
    });
    const s = setup({ onPost: (message) => child.emit('message', message) });
    const log = createGatewayLogger('silent');
    const supervisor = new Supervisor({
      accounts: [{ ...SCOPE, kind: 'zalo_personal' }],
      fork: () => child,
      credentials: { load: async () => CREDS, save: async () => undefined },
      quota: {
        load: async () => ({ ok: true, snapshot: null, terminal: null }),
        reserve: async () => ({ outcome: 'recorded', overCeiling: false }),
        markTerminal: async () => undefined,
      },
      log,
      now: s.deps.now,
      wallNow: s.deps.wall,
      scheduler: s.scheduler,
    });
    supervisor.start();
    await s.connect(false);
    s.api.getAllFriends.mockResolvedValue([
      { userId: CUSTOMER, isFr: 1, phoneNumber: '84912345678' },
    ]);
    const pending = supervisor.contacts(SCOPE);
    await s.advance(1_000);
    await expect(pending).resolves.toEqual({
      ok: true,
      snapshot: {
        users: [
          {
            kind: 'user',
            externalId: CUSTOMER,
            displayName: null,
            globalId: null,
            isFriend: true,
            phone: '+84912345678',
            avatarUrl: null,
          },
        ],
        groups: [],
        usersComplete: true,
        groupsComplete: false,
        dropped: 0,
      },
    });
    const stop = supervisor.stop();
    child.connected = false;
    child.emit('disconnect');
    child.emit('exit', CHILD_EXIT.stopped);
    await stop;
  });
});

describe('session worker group history (S15-15d)', () => {
  const GROUP_ID = '4000000000000000004';
  // A zca-js GroupMessage as getCloudMessage returns it (type 1, threadId = the group).
  const groupMessage = (msgId: string) => ({
    type: 1,
    threadId: GROUP_ID,
    isSelf: false,
    data: {
      msgId,
      cliMsgId: `c${msgId}`,
      uidFrom: CUSTOMER,
      idTo: GROUP_ID,
      dName: 'Chị Lan',
      msgType: 'webchat',
      ts: String(START),
      content: SECRET_TEXT,
    },
  });
  const pull = (requestId = REQ_1) =>
    ({ type: 'group_history', ...SCOPE, requestId, groupId: GROUP_ID }) as const;
  const historyRaws = (s: ReturnType<typeof setup>) =>
    s.store
      .of('raw')
      .map((e) => JSON.parse(e.fields.payload!) as { listener: string; threadType: unknown })
      .filter((env) => env.listener === 'old_messages');

  it('answers not_connected before the session runs, no SDK call', async () => {
    const s = setup();
    s.worker.handle(pull());
    await until(() => s.of('group_history_result').length === 1);
    expect(s.of('group_history_result')[0]).toEqual({
      type: 'group_history_result',
      ...SCOPE,
      requestId: REQ_1,
      result: { ok: false, code: 'not_connected' },
    });
    expect(s.api.getCloudMessage).not.toHaveBeenCalled();
  });

  it('pulls 200 once, writes both messages raw with the group thread type, then replies the count', async () => {
    const s = setup();
    await s.connect();
    s.api.getCloudMessage.mockResolvedValue({
      groupMsgs: [groupMessage('8001'), groupMessage('8002')],
      hasMore: 1,
    });
    s.worker.handle(pull());
    await until(() => s.of('group_history_result').length === 1);
    expect(s.api.getCloudMessage).toHaveBeenCalledTimes(1);
    expect(s.api.getCloudMessage).toHaveBeenCalledWith(GROUP_ID, undefined, { isOld: false });
    expect(s.of('group_history_result')[0]?.result).toEqual({ ok: true, count: 2 });
    const raws = historyRaws(s);
    expect(raws).toHaveLength(2);
    for (const env of raws) expect(env.threadType).toBe(1);
    const events = s.store.input();
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(e.fields.payload).toContain('"delivery":"history"');
      expect(e.fields.payload).toContain('"threadType":"group"');
    }
    expect(s.of('quota_request')).toEqual([]); // outside the send queue and its quotas
    for (const m of s.of('group_history_result'))
      expect(JSON.stringify(m)).not.toContain('Chị Lan');
  });

  it('replies group_history_failed when the ingress stays down past the retry deadline: nothing acknowledged as pulled', async () => {
    const s = setup();
    await s.connect();
    s.api.getCloudMessage.mockResolvedValue({ groupMsgs: [groupMessage('8101')], hasMore: 0 });
    // Every XADD rejects. The writer retries on the worker's fake clock (100, 200, 400, 800, then
    // 1000 ms apart) and gives up with a sticky `unavailable` at about 9.5 s (deadline 10 s).
    vi.spyOn(s.store.stream, 'xadd').mockRejectedValue(new Error('redis down'));
    s.worker.handle(pull());
    for (let i = 0; i < 12 && s.of('group_history_result').length === 0; i++)
      await s.advance(1_000);
    await until(() => s.of('group_history_result').length === 1);
    expect(s.of('group_history_result')[0]?.result).toEqual({
      ok: false,
      code: 'group_history_failed',
    });
    expect(historyRaws(s)).toEqual([]);
    expect(s.store.input()).toEqual([]);
    expect(s.api.getCloudMessage).toHaveBeenCalledTimes(1); // no re-pull
  });

  it('rides out one rejected XADD: the writer retries and the pull still succeeds', async () => {
    const s = setup();
    await s.connect();
    s.api.getCloudMessage.mockResolvedValue({ groupMsgs: [groupMessage('8101')], hasMore: 0 });
    vi.spyOn(s.store.stream, 'xadd').mockRejectedValueOnce(new Error('redis down'));
    s.worker.handle(pull());
    for (let i = 0; i < 5 && s.of('group_history_result').length === 0; i++) await s.advance(1_000);
    await until(() => s.of('group_history_result').length === 1);
    expect(s.of('group_history_result')[0]?.result).toEqual({ ok: true, count: 1 });
    expect(historyRaws(s)).toHaveLength(1);
    expect(s.store.input()).toHaveLength(1);
    expect(s.api.getCloudMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['groupMsgs missing', { hasMore: 0 }],
    ['groupMsgs not an array', { groupMsgs: { a: 1 }, hasMore: 0 }],
    ['a null answer', null],
  ])('replies group_history_failed for %s, nothing written', async (_label, answer) => {
    const s = setup();
    await s.connect();
    s.api.getCloudMessage.mockResolvedValue(answer);
    s.worker.handle(pull());
    await until(() => s.of('group_history_result').length === 1);
    expect(s.of('group_history_result')[0]?.result).toEqual({
      ok: false,
      code: 'group_history_failed',
    });
    expect(historyRaws(s)).toEqual([]);
  });

  it('shares the contact job slot: a pull during a collection is busy', async () => {
    const s = setup();
    await s.connect();
    const friends = Promise.withResolvers<unknown>();
    s.api.getAllFriends.mockReturnValueOnce(friends.promise as never);
    s.worker.handle({ type: 'contacts_sync', ...SCOPE, requestId: REQ_1 });
    await flush();
    s.worker.handle(pull(REQ_2));
    await until(() => s.of('group_history_result').length === 1);
    expect(s.of('group_history_result')[0]?.result).toEqual({ ok: false, code: 'busy' });
    expect(s.api.getCloudMessage).not.toHaveBeenCalled();
    friends.resolve([]);
    for (let i = 0; i < 5 && s.of('contacts_result').length === 0; i++) await s.advance(1_000);
    await until(() => s.of('contacts_result').length === 1);
  });
});

// S2-21a: the core sets channel_accounts.session_state only from the account stream.
describe('session worker status stream', () => {
  type Status = { state: string; lastProbeAt: string | null; at: string };
  const payloads = (store: FakeStore) =>
    store
      .of('event')
      .filter((e) => e.fields.event_type === 'status')
      .map((e) => JSON.parse(e.fields.payload!) as Status);

  it('appends every status, probe heartbeats included, in order with the input', async () => {
    const s = setup();
    await s.connect();
    s.listener.emit('message', message('7101'));
    await until(() => s.store.input().length === 1);
    await s.advance(60_000); // the probe
    s.listener.emit('old_messages', [], 0);
    await until(() => s.store.statuses().filter((x) => x === 'connected:').length === 2);
    expect(s.store.statuses()).toEqual(['connecting:', 'connecting:', 'connected:', 'connected:']);
    expect(s.store.statuses()).toEqual(s.states());
    expect(s.of('status').every((m) => m.streamed === true)).toBe(true);
    // Stream order: the message's raw and event come between the two `connected` statuses.
    const order = s.store
      .own()
      .map((e) => (e.fields.kind === 'raw' ? 'raw' : e.fields.event_type!))
      .filter((k, i, all) => k !== 'raw' || all[i + 1] === 'message');
    expect(order.slice(-4)).toEqual(['status', 'raw', 'message', 'status']);
    const [first, second] = payloads(s.store).slice(-2);
    expect(first!.lastProbeAt).not.toBeNull();
    expect(Date.parse(second!.lastProbeAt!)).toBe(Date.parse(first!.lastProbeAt!) + 60_000);
    for (const e of s.store.of('event')) expect(e.fields).toMatchObject({ tenant_id: TENANT });
  });

  it('streams qr_required and the final status before Redis closes', async () => {
    const s = setup();
    let atClose: string[] = [];
    s.store.close.mockImplementation(async () => {
      atClose = s.store.statuses();
      s.store.closed = true;
    });
    s.start(null);
    await until(() => vi.mocked(s.client.loginQR).mock.calls.length > 0);
    s.qrEvent(QR_EVENT.QRCodeGenerated, { image: QR_IMAGE });
    await until(() => s.store.statuses().includes('qr_required:qr_required'));
    s.worker.handle({ type: 'stop', ...SCOPE });
    await until(() => s.exits.length > 0);
    expect(atClose).toEqual(s.states());
    expect(atClose.at(-1)).toBe('disconnected:stopped');
    expect(JSON.stringify(s.store.entries)).not.toContain(QR_IMAGE); // the QR never goes there
  });

  it('a worker-made end (no channel report) is streamed as its final status', async () => {
    const s = setup();
    await s.connect();
    s.worker.handle({ type: 'stop', tenantId: TENANT, channelAccountId: OTHER });
    await until(() => s.exits.length > 0);
    expect(s.store.statuses().at(-1)).toBe('blocked:ipc_scope_mismatch');
    const [final] = payloads(s.store).slice(-1);
    expect(final!.lastProbeAt).not.toBeNull(); // the channel's last probe, kept
    expect(Date.parse(final!.at)).toBeGreaterThan(START);
    expect(s.of('status').at(-1)!.streamed).toBe(true); // durable before it was posted
  });

  it('after a flush timeout the exit waits (within grace) for the final status write', async () => {
    for (const release of [true, false]) {
      const s = setup({ shutdownTimeoutMs: 5_000 });
      await s.connect();
      const gate = Promise.withResolvers<void>();
      s.store.gate = gate.promise; // Redis hangs: the final status write is still pending
      s.worker.handle({ type: 'stop', tenantId: TENANT, channelAccountId: OTHER });
      await s.advance(5_000 + EXIT_GRACE_MS / 2);
      expect(s.exits).toEqual([]); // the grace waits for the write, not only the IPC posts
      expect(s.of('status').at(-1)).toMatchObject({ streamed: false }); // not durable in time
      if (release) {
        s.store.gate = null;
        gate.resolve();
        await until(() => s.exits.length > 0);
        expect(s.store.statuses().at(-1)).toBe('blocked:ipc_scope_mismatch'); // before the exit
      } else {
        await s.advance(EXIT_GRACE_MS);
        await until(() => s.exits.length > 0); // bounded: exits without it, the supervisor writes
        expect(s.store.statuses()).not.toContain('blocked:ipc_scope_mismatch');
      }
      expect(s.exits).toEqual([CHILD_EXIT.blocked]);
    }
  });
});

describe('session worker shutdown', () => {
  it('closes intake, refuses queued sends, settles the in-flight one as unknown, then exits', async () => {
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockImplementation(() => new Promise(() => undefined)); // never answers
    s.send(REQ_1);
    await until(() => s.of('quota_request').length === 1);
    s.ack();
    await until(() => s.api.sendMessage.mock.calls.length === 1);
    s.send(REQ_2, command(SEND_2)); // queued behind the call in flight
    await flush();
    s.worker.handle({ type: 'stop', ...SCOPE });
    await until(() => s.results().length === 1);
    expect(s.results()[0]).toEqual([
      REQ_2,
      expect.objectContaining({ status: 'failed', error: 'not_connected', retryable: true }),
    ]);
    const late = '0199b000-0000-7000-8000-00000000d003';
    s.send(late, command('0199b000-0000-7000-8000-00000000c003')); // intake closed
    await until(() => s.results().length === 2);
    expect(s.exits).toEqual([]);
    await s.advance(TIMEOUT);
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.stopped]);
    expect(s.results().find(([id]) => id === REQ_1)![1]).toMatchObject({
      status: 'failed',
      error: 'unknown',
      retryable: false,
    });
    expect(s.api.sendMessage).toHaveBeenCalledOnce(); // never resent
    expect(s.store.closed).toBe(true);
    expect(s.states()).toContain('disconnected:stopped');
    expect(s.store.statuses()).toEqual(s.states());
  });

  it('flushes held echoes and acks every raw entry before closing Redis', async () => {
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockImplementation(() => new Promise(() => undefined));
    s.send(REQ_1);
    await until(() => s.of('quota_request').length === 1);
    s.ack();
    await until(() => s.api.sendMessage.mock.calls.length === 1);
    // The echo of the send in flight is held by the correlator (no msgId yet).
    const echo = message('7001');
    s.listener.emit('message', { ...echo, isSelf: true, data: { ...echo.data, uidFrom: SPA } });
    await flush();
    expect(s.store.input()).toHaveLength(0);
    void s.worker.stop();
    await s.advance(TIMEOUT);
    await until(() => s.exits.length > 0);
    expect(s.store.input()).toHaveLength(1); // drained (provisional other_device, 1(a))
    expect(s.store.of('raw').every((e) => s.store.acked.has(e.id))).toBe(true);
  });

  it('a hung Redis cannot hold the exit past shutdownTimeoutMs (Redis left unclosed)', async () => {
    const s = setup();
    await s.connect();
    s.store.gate = new Promise(() => undefined); // every later XADD hangs
    s.listener.emit('message', message('8001'));
    await flush();
    void s.worker.stop();
    await s.advance(SHUTDOWN_TIMEOUT_MS - 1);
    expect(s.exits).toEqual([]);
    await s.advance(1);
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.stopped]);
    expect(s.codes).toContain('shutdown_timeout');
    expect(s.store.close).not.toHaveBeenCalled();
  });

  it('withdraws a QR at exit, forwards QR and credentials without logging them', async () => {
    const s = setup();
    s.start(null);
    await until(() => vi.mocked(s.client.loginQR).mock.calls.length > 0);
    s.qrEvent(QR_EVENT.QRCodeGenerated, { image: QR_IMAGE });
    await until(() => s.of('qr').length === 1);
    expect(s.of('qr')[0]).toMatchObject({ image: QR_IMAGE, ...SCOPE });
    s.worker.handle({ type: 'stop', ...SCOPE });
    await until(() => s.exits.length > 0);
    expect(s.of('qr_cleared')).toEqual([{ type: 'qr_cleared', ...SCOPE, reason: 'expired' }]);

    const q = setup();
    vi.mocked(q.client.loginQR).mockImplementation(async (_o, cb) => {
      cb({ type: QR_EVENT.QRCodeGenerated, data: { image: QR_IMAGE }, actions: null });
      cb({ type: QR_EVENT.QRCodeScanned, data: null, actions: null });
      cb({ type: QR_EVENT.GotLoginInfo, data: CREDS, actions: null });
      return q.api;
    });
    q.start(null, null);
    await until(() => q.of('credentials').length === 1);
    expect(q.of('credentials')[0]!.credentials).toMatchObject(CREDS);
    expect(q.of('qr_cleared')).toEqual([{ type: 'qr_cleared', ...SCOPE, reason: 'scanned' }]);
    for (const code of [...s.codes, ...q.codes]) expect(code).toMatch(/^[a-z0-9_]+$/);
    const text = JSON.stringify(
      [...s.posted, ...q.posted].filter((m) => m.type !== 'qr' && m.type !== 'credentials'),
    );
    expect(text).not.toContain(COOKIE);
    expect(text).not.toContain(QR_IMAGE);
  });
});

describe('session worker end paths (review round 1)', () => {
  it('a channel start failing before the adapter can end it still exits (restart)', async () => {
    const s = setup();
    s.sdk.mockImplementation(() => {
      s.io.breakWall = true; // the next wall read is the lifecycle's begin(), before the login
      return s.client;
    });
    s.start();
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.restart]);
    expect(s.client.login).not.toHaveBeenCalled();
    expect(s.states()).toEqual(['disconnected:start_failed']); // one final status
  });

  it('a schema fault while building the channel restarts (not a configuration fault)', async () => {
    const s = setup();
    s.sdk.mockImplementation(() => {
      throw new ZodError([]);
    });
    s.start();
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.restart]);
    expect(s.states()).toEqual(['disconnected:start_failed']);
  });

  it('a schema fault from runtime data (the store) restarts', async () => {
    const s = setup({ open: () => Promise.reject(new ZodError([])) });
    s.start();
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.restart]);
    expect(s.states()).toEqual(['disconnected:start_failed']);
  });

  it.each([
    ['config_invalid', 'invalid account scope'],
    ['scope_mismatch', 'queue is bound to another account'],
  ] as const)('the start payload’s account scope fault (%s) blocks', async (reason, message) => {
    const s = setup();
    s.sdk.mockImplementation(() => {
      throw new AccountScopeError(reason, message);
    });
    s.start();
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.blocked]);
    expect(s.states()).toEqual([`blocked:${reason}`]);
  });

  it('a stall during the takeover drain never downgrades `terminal` to `restart`', async () => {
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockImplementation(() => new Promise(() => undefined));
    s.send(REQ_1);
    await until(() => s.of('quota_request').length === 1);
    s.ack();
    await until(() => s.api.sendMessage.mock.calls.length === 1);
    const gate = Promise.withResolvers<void>();
    s.store.gate = gate.promise; // the drain waits for this raw entry
    s.listener.emit('message', message('9101'));
    s.listener.emit('closed', 3000);
    await s.advance(TIMEOUT); // the send outlives its timeout: the lane stalls (restart)
    expect(s.codes).not.toContain('shutdown_timeout');
    s.store.gate = null;
    gate.resolve();
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.terminal]);
    expect(s.states().filter((x) => !x.startsWith('connect'))).toEqual(['taken_over:taken_over']);
  });

  it('exits at the deadline even when the supervisor stops reading IPC', async () => {
    const s = setup();
    await s.connect();
    s.io.stuck = true;
    void s.worker.stop();
    await s.advance(SHUTDOWN_TIMEOUT_MS - 1);
    expect(s.exits).toEqual([]);
    await s.advance(1);
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.stopped]);
  });

  it('a re-delivered send gets its first result again, never a second provider call', async () => {
    const s = setup();
    await s.connect();
    s.send(REQ_1);
    await until(() => s.of('quota_request').length === 1);
    s.ack();
    await until(() => s.results().length === 1);
    s.send(REQ_1);
    await until(() => s.results().length === 2);
    await s.advance(TIMEOUT);
    expect(s.results()[1]).toEqual(s.results()[0]);
    expect(s.of('quota_request')).toHaveLength(1);
    expect(s.api.sendMessage).toHaveBeenCalledOnce();
  });

  it('at the deadline: never-started sends are retryable, only a started one is unknown', async () => {
    const waiting = setup({ shutdownTimeoutMs: 5_000 });
    await waiting.connect();
    waiting.send(REQ_1); // its quota is never acknowledged
    await until(() => waiting.of('quota_request').length === 1);
    void waiting.worker.stop();
    await waiting.advance(5_000);
    await until(() => waiting.exits.length > 0);
    expect(waiting.results()).toEqual([
      [REQ_1, expect.objectContaining({ error: 'not_connected', retryable: true })],
    ]);

    const started = setup({ shutdownTimeoutMs: 5_000 });
    await started.connect();
    started.api.sendMessage.mockImplementation(() => new Promise(() => undefined));
    started.send(REQ_1);
    await until(() => started.of('quota_request').length === 1);
    started.ack();
    await until(() => started.api.sendMessage.mock.calls.length === 1);
    void started.worker.stop();
    await started.advance(5_000);
    await until(() => started.exits.length > 0);
    expect(started.results()).toEqual([
      [REQ_1, expect.objectContaining({ error: 'unknown', retryable: false })],
    ]);
  });
});

describe('account stream trimmer', () => {
  it('reports a blocked warning immediately and positive trim counts', async () => {
    const store = new FakeStore();
    store.trim.trim
      .mockResolvedValueOnce({ trimmed: 0, reason: 'missing_group', minId: null })
      .mockResolvedValueOnce({ trimmed: 0, reason: 'missing_group', minId: null })
      .mockResolvedValueOnce({ trimmed: 0, reason: 'ok', minId: '1-0' })
      .mockResolvedValueOnce({ trimmed: 7, reason: 'ok', minId: '10-0' });
    const t = setup({ store });
    await t.connect();
    for (let i = 0; i < 4; i++) {
      await t.advance(60_000);
      t.listener.emit('old_messages', [], 0);
      await flush();
    }
    expect(t.trims).toEqual([
      ['missing_group', 1],
      ['ok', 7],
    ]);
    expect(t.exits).toEqual([]);
    await t.worker.stop();
  });

  it.each(['zero_bound', 'pinned', 'uncertified_core', 'unknown_progress'] as const)(
    'warns about %s at most once per hour and keeps the session running',
    async (reason) => {
      const store = new FakeStore();
      store.trim.trim.mockResolvedValue({
        trimmed: 0,
        reason,
        minId: reason === 'pinned' ? '1-0' : '0-0',
      });
      const t = setup({ store });
      await t.connect();
      const tick = async () => {
        await t.advance(60_000);
        t.listener.emit('old_messages', [], 0);
        await flush();
      };
      await tick();
      expect(t.trims).toEqual([[reason, 1]]);
      for (let i = 0; i < 59; i++) await tick();
      expect(t.trims).toEqual([[reason, 1]]);
      await tick();
      expect(t.trims).toEqual([
        [reason, 1],
        [reason, 60],
      ]);
      expect(t.exits).toEqual([]);
      expect(store.trim.trim).toHaveBeenCalledWith(
        zaloEventsStreamKey(ACCOUNT),
        store.trimAgeMs,
        [GROUP, 'core'],
        store.deadPinMaxMs,
      );
      await t.worker.stop();
    },
  );
  it('also warns for a legacy ok result with a zero boundary', async () => {
    const store = new FakeStore();
    store.trim.trim.mockResolvedValue({ trimmed: 0, reason: 'ok', minId: '0-0' });
    const t = setup({ store });
    await t.connect();
    await t.advance(60_000);
    expect(t.trims).toEqual([['zero_bound', 1]]);
    await t.worker.stop();
  });
  it('starts after recovery, reports failures without exiting, and stops at shutdown', async () => {
    const store = new FakeStore();
    let release!: () => void;
    const recovered = new Promise<void>((r) => {
      release = r;
    });
    const create = store.raw.createGroup;
    store.raw.createGroup = async (...args) => {
      await recovered;
      return create(...args);
    };
    store.trim.trim.mockRejectedValueOnce(new Error('redis down'));
    const t = setup({ store });
    t.start();
    await t.advance(1_000);
    expect(store.trim.trim).not.toHaveBeenCalled();
    release();
    await flush();
    await t.advance(59_999);
    expect(store.trim.trim).not.toHaveBeenCalled();
    await t.advance(1);
    expect(store.trim.trim).toHaveBeenCalledTimes(1);
    expect(t.codes).toContain('stream_trim_failed');
    expect(t.exits).toEqual([]);
    await t.worker.stop();
    await t.advance(120_000);
    expect(store.trim.trim).toHaveBeenCalledTimes(1);
  });
});

describe('worker account identity', () => {
  it.each([null, SPA])(
    'binds first-login identity with DB identity taking precedence (%s)',
    async (stored) => {
      const s = setup();
      s.api.getOwnId.mockReturnValue(stored ?? LOGIN_UID);
      vi.mocked(s.client.loginQR).mockImplementation(async (_o, cb) => {
        cb({ type: QR_EVENT.QRCodeScanned, data: { display_name: 'Worker Name' }, actions: null });
        cb({ type: QR_EVENT.GotLoginInfo, data: CREDS, actions: null });
        return s.api;
      });
      s.start(null, stored);
      await until(() => s.of('credentials').length === 1);
      s.worker.handle({ type: 'credentials_saved', ...SCOPE });
      await until(() => s.listener.start.mock.calls.length > 0);
      expect(s.of('credentials')[0]).toMatchObject({
        selfUid: stored ?? LOGIN_UID,
        displayName: 'Worker Name',
      });
      s.listener.emit('connected');
      await s.advance(2_000);
      s.listener.emit('old_messages', [], 0);
      await until(() => s.states().includes('connected:'));
      expect(s.of('status').at(-1)!.status.selfUid).toBe(stored ?? LOGIN_UID);
      // Without an explicit self flag, recalls use the bound scope to identify the sender.
      s.listener.emit('undo', {
        ...message('9101'),
        isSelf: undefined,
        data: {
          ...message('9101').data,
          uidFrom: stored ?? LOGIN_UID,
          content: { globalMsgId: '9100' },
        },
      });
      await until(() => s.store.input().length > 0);
      expect(JSON.parse(s.store.input()[0]!.fields.payload!)).toMatchObject({
        type: 'recall',
        isSelf: true,
      });
      expect(s.codes.join(' ')).not.toContain(LOGIN_UID);
      expect(s.codes.join(' ')).not.toContain('Worker Name');
    },
  );

  it('durably reports account_mismatch before stopping the channel and exiting terminal', async () => {
    const s = setup();
    await s.connect();
    const gate = Promise.withResolvers<void>();
    s.store.gate = gate.promise;
    s.worker.handle({ type: 'credentials_refused', ...SCOPE, reason: 'account_mismatch' });
    await flush();
    expect(s.exits).toEqual([]); // the status must be durable before exit
    s.store.gate = null;
    gate.resolve();
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([CHILD_EXIT.terminal]);
    expect(s.listener.stop).toHaveBeenCalledOnce();
    expect(s.states().at(-1)).toBe('qr_required:account_mismatch');
    expect(
      s.store.of('event').some((e) => {
        const payload = JSON.parse(e.fields.payload!);
        return (
          payload.type === 'status' &&
          payload.state === 'qr_required' &&
          payload.reason === 'account_mismatch'
        );
      }),
    ).toBe(true);
    expect(s.store.closed).toBe(true);
    for (const secret of [SPA, COOKIE, CREDS.imei]) expect(s.codes.join(' ')).not.toContain(secret);
  });
});

// Exercise real QR/adapter/worker startup, rather than injecting refusal after a saved login.
describe('QR identity acceptance barrier', () => {
  function qrLogin(s: ReturnType<typeof setup>) {
    vi.mocked(s.client.loginQR).mockImplementation(async (_o, cb) => {
      cb({ type: QR_EVENT.QRCodeScanned, data: { display_name: 'Private Name' }, actions: null });
      cb({ type: QR_EVENT.GotLoginInfo, data: CREDS, actions: null });
      return s.api;
    });
    s.listener.start.mockImplementation(() => {
      s.listener.emit('connected');
      s.listener.emit('message', message('9901'));
    });
  }

  it.each(['known mismatch', 'save refused'] as const)(
    '%s never opens the foreign listener',
    async (mode) => {
      const s = setup();
      qrLogin(s);
      s.start(null, mode === 'known mismatch' ? SPA : null);
      s.send(REQ_1);
      if (mode === 'save refused') {
        await until(() => s.of('credentials').length === 1);
        s.worker.handle({ type: 'credentials_refused', ...SCOPE, reason: 'account_mismatch' });
      }
      await until(() => s.exits.length === 1);
      s.listener.emit('message', message('9902')); // no input handlers were ever attached
      s.send(REQ_2, command(SEND_2));
      await flush();
      expect(s.listener.start).not.toHaveBeenCalled();
      expect(s.listener.requestOldMessages).not.toHaveBeenCalled();
      expect(s.api.sendMessage).not.toHaveBeenCalled();
      expect(s.listener.stop).toHaveBeenCalledOnce();
      expect(s.exits).toEqual([CHILD_EXIT.terminal]);
      expect(s.states()).not.toContain('connected:');
      expect(s.states().at(-1)).toBe('qr_required:account_mismatch');
      expect(s.store.of('raw')).toEqual([]);
      expect(s.store.input()).toEqual([]);
      expect(s.store.statuses()).toEqual(s.states()); // every status reached the core's stream
      expect(s.store.statuses().at(-1)).toBe('qr_required:account_mismatch');
      expect(s.of('credentials')).toHaveLength(mode === 'known mismatch' ? 0 : 1);
      for (const secret of [LOGIN_UID, 'Private Name', COOKIE, CREDS.imei])
        expect(s.codes.join(' ')).not.toContain(secret);
    },
  );

  it('holds first-link startup and sends until the saved acknowledgement', async () => {
    const s = setup();
    qrLogin(s);
    s.start(null, null);
    await until(() => s.of('credentials').length === 1);
    s.send(REQ_1);
    await flush();
    expect(s.listener.start).not.toHaveBeenCalled();
    expect(s.listener.requestOldMessages).not.toHaveBeenCalled();
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    expect(s.states()).not.toContain('connected:');
    expect(s.store.of('raw')).toEqual([]);
    s.worker.handle({ type: 'credentials_saved', ...SCOPE });
    await until(() => s.listener.start.mock.calls.length === 1);
  });

  it.each(['empty', 'throws'] as const)(
    'an own uid that %s ends terminal without a listener',
    async (mode) => {
      const s = setup();
      qrLogin(s);
      s.api.getOwnId.mockImplementation(() => {
        if (mode === 'throws') throw new Error('Private Name');
        return '';
      });
      s.start(null, null);
      await until(() => s.exits.length === 1);
      expect(s.exits).toEqual([CHILD_EXIT.terminal]);
      expect(s.of('credentials')).toEqual([]);
      expect(s.listener.start).not.toHaveBeenCalled();
      expect(s.listener.stop).toHaveBeenCalledOnce();
      expect(s.states().at(-1)).toBe('disconnected:self_uid_invalid');
      expect(s.codes.join(' ')).not.toContain('Private Name');
    },
  );
});
