// The zca adapter inside its send queue, over a fake zca-js SDK and an in-memory Redis: no network,
// no real Zalo (invariant 10). Checks transport wiring; the normalizer has its own tests.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  renderPortalCodeMessage,
  type SendCommand,
  type SessionStatus,
  zaloSendMediaKey,
} from '@spamkt/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventStreamWriter, type StreamClient } from '../stream.js';
import { CONTACTS_RESULT_MS } from '../supervisor/supervisor.js';
import { Ingress, IngressError, type EntryContext } from './ingest.js';
import { EchoCorrelator } from './origin.js';
import { DEFAULT_SEND_LIMITS } from './send-limits.js';
import { MediaError, type MediaFetch, type MediaResponse } from './media.js';
import {
  CONTACT_COLLECT_TIMEOUT_MS,
  createZcaChannel,
  START_BUDGET,
  type SessionEnd,
  type ZcaIngress,
} from './zca-adapter.js';
import { QR_EVENT, ZcaPortError, type QrEvent, type ZcaApi, type ZcaClient } from './zca-port.js';

const TENANT = '0199a000-0000-7000-8000-000000000001';
const ACCOUNT = '0199a000-0000-7000-8000-0000000000a1';
const SEND_1 = '0199a000-0000-7000-8000-00000000c001';
const SEND_2 = '0199a000-0000-7000-8000-00000000c002';
const CUSTOMER = '1000000000000000001';
const SPA = '2000000000000000002';
const START = Date.UTC(2026, 9, 23, 2, 0, 0);
const SECRET_TEXT = 'Chị Lan 0912345678 da nhạy cảm';
const CREDS = { imei: 'imei-1', userAgent: 'UA/1', cookie: [{ key: 'zpw_sek', value: 'x' }] };
const TIMEOUT = DEFAULT_SEND_LIMITS.sendTimeoutMs;
const account = { tenantId: TENANT, channelAccountId: ACCOUNT, kind: 'zalo_personal' } as const;

const command = (externalMessageId = SEND_1): SendCommand => ({
  tenantId: TENANT,
  channelAccountId: ACCOUNT,
  externalMessageId,
  origin: 'staff',
  priority: 'manual',
  threadType: 'user',
  threadId: CUSTOMER,
  content: { type: 'text', text: SECRET_TEXT },
  quoteMsgId: null,
});

const message = (msgId: string, msgType: string, content: unknown = 'xin chào', self = false) => ({
  type: 0,
  threadId: CUSTOMER,
  isSelf: self,
  data: {
    msgId,
    cliMsgId: `c${msgId}`,
    uidFrom: self ? SPA : CUSTOMER,
    msgType,
    ts: String(START),
    content,
  },
});
const media = (params: string) => ({ href: 'https://cdn.example.test/m', thumb: '', params });

const flush = async (rounds = 20) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

class FakeRedis implements StreamClient {
  readonly entries: Record<string, string>[] = [];
  async xadd(_key: string, fields: readonly string[]): Promise<string> {
    const map: Record<string, string> = {};
    for (let i = 0; i < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!;
    this.entries.push(map);
    return `${START}-${this.entries.length}`;
  }
  get events() {
    return this.entries
      .filter((e) => e.kind === 'event')
      .map((e) => JSON.parse(e.payload!) as Record<string, unknown>);
  }
  get raws() {
    return this.entries
      .filter((e) => e.kind === 'raw')
      .map((e) => (JSON.parse(e.payload!) as { listener: string }).listener);
  }
}

class FakeListener extends EventEmitter {
  start = vi.fn();
  stop = vi.fn();
  requestOldMessages = vi.fn();
}

/** One clock for queue sleeps and lifecycle timers; `advance` fires them in deadline order. */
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

function setup(
  o: {
    credentials?: typeof CREDS | null;
    ingress?: Partial<ZcaIngress>;
    fetchMedia?: MediaFetch;
    readMedia?: (key: string) => Promise<Uint8Array | null>;
    deleteMedia?: (key: string) => Promise<void>;
    verifiedRefusals?: ReadonlyMap<number, 'blocked' | 'invalid_recipient'>;
  } = {},
) {
  const time = fakeTime();
  const redis = new FakeRedis();
  const writer = new EventStreamWriter(redis, account, { now: () => new Date(START) });
  const correlator = new EchoCorrelator<EntryContext>({ monotonicNow: time.deps.now });
  const fatal: unknown[] = [];
  const real = new Ingress({
    writer,
    correlator,
    scope: { tenantId: TENANT, channelAccountId: ACCOUNT, selfUid: SPA },
    onComplete: () => undefined,
    onFatal: (err) => void fatal.push(err),
    now: () => new Date(START),
  });
  const ingress = {
    message: vi.fn((p: unknown) => real.message(p)),
    undo: vi.fn((p: unknown) => real.undo(p)),
    history: vi.fn((b: unknown, t: unknown) => real.history(b, t)),
    auxiliary: vi.fn((...a: Parameters<Ingress['auxiliary']>) => real.auxiliary(...a)),
    sendStarted: vi.fn((s: Parameters<Ingress['sendStarted']>[0]) => real.sendStarted(s)),
    sendCompleted: vi.fn((...a: Parameters<Ingress['sendCompleted']>) => real.sendCompleted(...a)),
    sendFailed: vi.fn((s: Parameters<Ingress['sendFailed']>[0]) => real.sendFailed(s)),
    sweep: vi.fn(() => real.sweep()),
    drain: vi.fn(() => real.drain()),
  };
  const listener = new FakeListener();
  const api = {
    listener,
    getOwnId: vi.fn(() => 'adapter-self'),
    sendMessage: vi.fn<ZcaApi['sendMessage']>(async () => ({ message: { msgId: 9001 } })),
    getUserInfo: vi.fn<ZcaApi['getUserInfo']>(async () => ({ changed_profiles: {} })),
    findUser: vi.fn<ZcaApi['findUser']>(async () => ({ uid: CUSTOMER, globalId: 'G-customer' })),
    getAllFriends: vi.fn<ZcaApi['getAllFriends']>(async () => []),
    getAllGroups: vi.fn<ZcaApi['getAllGroups']>(async () => ({ gridVerMap: {} })),
    getGroupInfo: vi.fn<ZcaApi['getGroupInfo']>(async () => ({ gridInfoMap: {} })),
    getCloudMessage: vi.fn<ZcaApi['getCloudMessage']>(async () => ({
      groupMsgs: [],
      hasMore: 0,
    })),
  };
  let qr: ((e: QrEvent) => unknown) | undefined;
  const client: ZcaClient = {
    login: vi.fn(async () => api),
    loginQR: vi.fn((_o, cb) => {
      qr = cb;
      return new Promise<ZcaApi>(() => undefined);
    }),
  };
  const ends: SessionEnd[] = [];
  const errors: string[] = [];
  const onQr = vi.fn();
  const onCredentials = vi.fn();
  const channel = createZcaChannel(
    {
      ingress: { ...ingress, ...o.ingress },
      credentials: o.credentials === undefined ? CREDS : o.credentials,
      onCredentials,
      onQr,
      onEnd: (e) => void ends.push(e),
      onError: (c) => void errors.push(c),
      sdk: () => client,
      scheduler: time.scheduler,
      fetchMedia: o.fetchMedia,
      readMedia: o.readMedia,
      deleteMedia: o.deleteMedia,
      verifiedRefusals: o.verifiedRefusals,
    },
    time.deps,
  );
  const statuses: SessionStatus['state'][] = [];
  channel.onEvent((e) => void (e.type === 'status' && statuses.push(e.state)));
  /** Socket up, catch-up requested and answered: the queue sees `connected`. */
  const connect = async () => {
    await channel.start(account);
    listener.emit('connected');
    await time.advance(2_000);
    listener.emit('old_messages', [], 0);
    await flush();
  };
  const qrEvent = (type: QrEvent['type'], data: unknown = null) =>
    qr!({ type, data, actions: null });
  return {
    ...time,
    redis,
    real,
    ingress,
    listener,
    api,
    client,
    channel,
    ends,
    errors,
    statuses,
    fatal,
    onQr,
    onCredentials,
    connect,
    qrEvent,
  };
}

let unhandled: unknown[] = [];
describe('queued phone lookup over the pinned SDK boundary', () => {
  const request = { tenantId: TENANT, channelAccountId: ACCOUNT, phone: '0912345678' };
  it.each([
    [{ uid: CUSTOMER, globalId: 'G-customer', bio: SECRET_TEXT }, 'G-customer'],
    [{ uid: CUSTOMER }, null],
    [{ uid: CUSTOMER, globalId: '' }, null],
    [{ uid: CUSTOMER, globalId: null }, null],
  ])('returns only the bound identity from %j', async (raw, globalId) => {
    const s = setup();
    await s.connect();
    s.api.findUser.mockResolvedValue(raw);
    await expect(s.channel.lookup(request)).resolves.toEqual({
      ...request,
      phone: '+84912345678',
      status: 'found',
      uid: CUSTOMER,
      globalId,
    });
    expect(s.api.findUser).toHaveBeenCalledWith('84912345678');
    await s.channel.close();
  });

  it.each([
    [{ display_name: ' Lan ', zalo_name: 'Lan Zalo' }, 'Lan'],
    [{ display_name: '', zalo_name: 'Lan Zalo' }, 'Lan Zalo'],
  ])('returns the Zalo name of %j', async (names, name) => {
    const s = setup();
    await s.connect();
    s.api.findUser.mockResolvedValue({ uid: CUSTOMER, ...names });
    await expect(s.channel.lookup(request)).resolves.toMatchObject({ status: 'found', name });
    await s.channel.close();
  });

  it.each([
    null,
    {},
    { uid: '' },
    { uid: ' ' },
    { uid: 7 },
    { userId: CUSTOMER },
    { uid: CUSTOMER, globalId: {} },
  ])('rejects malformed SDK success %j', async (raw) => {
    const s = setup();
    await s.connect();
    s.api.findUser.mockResolvedValue(raw);
    await expect(s.channel.lookup(request)).resolves.toEqual({
      ...request,
      phone: '+84912345678',
      status: 'failed',
      reason: 'malformed_result',
    });
    await s.channel.close();
  });

  it.each([216, 429, 999, null])(
    'does not infer semantics from provider code %j or text',
    async (code) => {
      const s = setup();
      await s.connect();
      s.api.findUser.mockRejectedValue(
        Object.assign(new Error(`blocked not found ${SECRET_TEXT}`), { code }),
      );
      await expect(s.channel.lookup(request)).resolves.toEqual({
        ...request,
        phone: '+84912345678',
        status: 'failed',
        reason: 'provider_error',
      });
      expect(s.api.findUser).toHaveBeenCalledTimes(1);
      expect(s.errors).toEqual([]);
      await s.channel.close();
    },
  );

  it('strips only plus for a non-VN number and refuses invalid input before quota or SDK', async () => {
    const s = setup();
    await s.connect();
    await expect(s.channel.lookup({ ...request, phone: 'invalid' })).rejects.toThrow();
    expect(s.channel.quota().lookups).toEqual([]);
    expect(s.api.findUser).not.toHaveBeenCalled();
    await expect(s.channel.lookup({ ...request, phone: '+16502530000' })).resolves.toMatchObject({
      status: 'found',
      phone: '+16502530000',
    });
    expect(s.api.findUser).toHaveBeenCalledWith('16502530000');
    await s.channel.close();
  });

  it('returns not_connected without SDK work on a disconnected session', async () => {
    const s = setup();
    await expect(s.channel.lookup(request)).resolves.toMatchObject({ status: 'not_connected' });
    expect(s.api.findUser).not.toHaveBeenCalled();
    await s.channel.close();
  });
});
const onUnhandled = (err: unknown) => unhandled.push(err);
beforeEach(() => {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
});
afterEach(async () => {
  await flush();
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

describe('zca adapter contact deadline', () => {
  const deadlineMs = 20 * 60_000;
  const friend = { userId: 'u1', isFr: 1 };
  const keepConnected = (s: ReturnType<typeof setup>) => {
    s.listener.requestOldMessages.mockImplementation(() => s.listener.emit('old_messages', [], 0));
  };

  it('allows twenty minutes of collection within the supervisor IPC wait', () => {
    expect(CONTACT_COLLECT_TIMEOUT_MS).toBe(deadlineMs);
    expect(CONTACT_COLLECT_TIMEOUT_MS).toBeLessThan(CONTACTS_RESULT_MS);
  });

  it.each(['getAllFriends', 'getAllGroups', 'getGroupInfo'] as const)(
    'expires a hung %s collection and permits a later sync',
    async (method) => {
      const s = setup();
      await s.connect();
      keepConnected(s);
      s.api.getAllFriends.mockResolvedValue([friend]);
      s.api.getAllGroups.mockResolvedValue({ gridVerMap: { g1: '1' } });
      s.api.getGroupInfo.mockResolvedValue({
        gridInfoMap: { g1: { groupId: 'g1', name: 'Group' } },
      });
      s.api[method].mockReturnValueOnce(new Promise<never>(() => undefined));
      let settled = false;
      let failure: unknown;
      void s.channel.contacts().then(
        () => {
          settled = true;
        },
        (error: unknown) => {
          settled = true;
          failure = error;
        },
      );
      await expect(s.channel.contacts()).rejects.toMatchObject({ code: 'busy' });
      await s.advance(deadlineMs - 1);
      expect(settled).toBe(false);
      await s.advance(1);
      expect(failure).toBeInstanceOf(ZcaPortError);
      expect(failure).toMatchObject({ code: 'contacts_failed' });
      expect(s.ends).toEqual([]);
      const next = s.channel.contacts();
      await s.advance(2_000);
      await expect(next).resolves.toMatchObject({
        users: [{ externalId: 'u1' }],
        groups: [{ externalId: 'g1' }],
      });
      await s.channel.stop();
    },
  );

  it('ignores a late snapshot without making more SDK calls or unlocking a newer collection', async () => {
    const s = setup();
    await s.connect();
    keepConnected(s);
    const late = Promise.withResolvers<unknown>();
    const current = Promise.withResolvers<unknown>();
    s.api.getAllFriends.mockReturnValueOnce(late.promise).mockReturnValueOnce(current.promise);
    let failure: unknown;
    void s.channel.contacts().catch((error: unknown) => {
      failure = error;
    });
    await s.advance(deadlineMs);
    expect(failure).toMatchObject({ code: 'contacts_failed' });
    const next = s.channel.contacts();
    late.resolve([{ userId: 'late-user', isFr: 1 }]);
    await s.advance(1_000);
    expect(s.api.getAllGroups).not.toHaveBeenCalled();
    await expect(s.channel.contacts()).rejects.toMatchObject({ code: 'busy' });
    current.resolve([friend]);
    await s.advance(1_000);
    await expect(next).resolves.toMatchObject({ users: [{ externalId: 'u1' }] });
    await s.channel.stop();
  });
});

describe('zca adapter sends', () => {
  it('awaits sendStarted before the SDK call and reports the msgId', async () => {
    const s = setup();
    await s.connect();
    const started = Promise.withResolvers<void>();
    s.ingress.sendStarted.mockImplementationOnce(async () => started.promise);
    const result = s.channel.send(command());
    await s.advance(0);
    expect(s.ingress.sendStarted).toHaveBeenCalledOnce();
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    started.resolve();
    await expect(result).resolves.toMatchObject({
      status: 'sent',
      externalEventId: '9001',
      cliMsgId: null,
    });
    expect(s.api.sendMessage).toHaveBeenCalledWith(SECRET_TEXT, CUSTOMER, 0);
    expect(s.ingress.sendCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ externalMessageId: SEND_1, origin: 'staff' }),
      { externalEventId: '9001', cliMsgId: null },
    );
  });

  it('keeps staff origin when the echo arrives before the result', async () => {
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockImplementationOnce(async () => {
      s.listener.emit('message', message('9001', 'webchat', 'x', true)); // Zalo echoes first
      await flush();
      return { message: { msgId: 9001 } };
    });
    await expect(s.channel.send(command())).resolves.toMatchObject({ status: 'sent' });
    await flush();
    expect(s.redis.events).toEqual([
      expect.objectContaining({
        externalEventId: '9001',
        origin: 'staff',
        externalMessageId: SEND_1,
      }),
    ]);
  });

  it('keeps staff origin when the echo arrives after the result', async () => {
    const s = setup();
    await s.connect();
    await s.channel.send(command());
    s.listener.emit('message', message('9001', 'webchat', 'x', true));
    await flush();
    expect(s.redis.events).toEqual([
      expect.objectContaining({
        externalEventId: '9001',
        origin: 'staff',
        externalMessageId: SEND_1,
      }),
    ]);
  });

  it.each([
    ['before', true],
    ['after', false],
  ])('writes no portal code when the echo arrives %s the result', async (_name, early) => {
    const TPL = renderPortalCodeMessage('123456');
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockImplementationOnce(async () => {
      if (early) {
        s.listener.emit('message', message('9001', 'webchat', TPL, true));
        await flush();
      }
      return { message: { msgId: 9001 } };
    });
    await s.channel.send({ ...command(), content: { type: 'text', text: TPL } });
    if (!early) s.listener.emit('message', message('9001', 'webchat', TPL, true));
    await flush();
    expect(JSON.stringify(s.redis.entries)).not.toContain('123456');
    expect(s.redis.events).toEqual([
      expect.objectContaining({ externalEventId: '9001', origin: 'staff' }),
    ]);
  });

  it('a success without msgId stays sent (the core correlates)', async () => {
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockResolvedValueOnce({ message: null });
    await expect(s.channel.send(command())).resolves.toMatchObject({
      status: 'sent',
      externalEventId: null,
      cliMsgId: null,
    });
  });

  it('an SDK error is unknown and never retried; nothing of its text leaves', async () => {
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockRejectedValueOnce(new Error(SECRET_TEXT));
    const result = await s.channel.send(command());
    expect(result).toMatchObject({ status: 'failed', error: 'unknown', retryable: false });
    expect(s.ingress.sendFailed).toHaveBeenCalledOnce();
    expect(s.api.sendMessage).toHaveBeenCalledOnce();
    expect(JSON.stringify([result, s.errors])).not.toContain('0912345678');
  });

  it('a timeout is ambiguous, stalls the lane and never calls the provider again', async () => {
    const s = setup();
    await s.connect();
    const late = Promise.withResolvers<{ message: { msgId: number } }>();
    s.api.sendMessage.mockImplementationOnce(() => late.promise);
    const first = s.channel.send(command());
    await s.advance(TIMEOUT);
    await expect(first).resolves.toMatchObject({
      status: 'failed',
      error: 'unknown',
      retryable: false,
    });
    expect(s.channel.stalled()).toBe(true);
    await expect(s.channel.send(command(SEND_2))).resolves.toMatchObject({ status: 'failed' });
    late.resolve({ message: { msgId: 9001 } }); // the late result still feeds the correlator
    await s.advance(60_000);
    expect(s.api.sendMessage).toHaveBeenCalledOnce();
    expect(s.ingress.sendCompleted).toHaveBeenCalledOnce();
  });

  it.each([
    ['invalid_send', 'invalid_command', false], // a bug of this command: never retried
    ['scope_mismatch', 'invalid_command', false],
    ['ingest_stalled', 'not_connected', true], // sticky: the child exits, retry after restart
    ['ingest_overloaded', 'not_connected', true],
  ] as const)(
    'a sendStarted rejected with %s sends nothing: %s',
    async (code, error, retryable) => {
      const s = setup();
      await s.connect();
      s.ingress.sendStarted.mockImplementationOnce(() => Promise.reject(new IngressError(code)));
      await expect(s.channel.send(command())).resolves.toMatchObject({
        status: 'failed',
        error,
        retryable,
      });
      expect(s.api.sendMessage).not.toHaveBeenCalled();
    },
  );

  it('refuses a send timeout that is not shorter than the correlator hold', () => {
    const time = fakeTime();
    const options = { ingress: {} as ZcaIngress, onCredentials: vi.fn(), onEnd: vi.fn() };
    const limits = { limits: { sendTimeoutMs: 30_000 } };
    expect(() =>
      createZcaChannel({ ...options, correlatorHoldMs: 30_000 }, time.deps, limits),
    ).toThrow(RangeError);
    expect(() => createZcaChannel(options, time.deps, limits)).not.toThrow(); // default 120 s
  });

  it('a sendStarted slower than its budget sends nothing and is undone later', async () => {
    const s = setup();
    await s.connect();
    const started = Promise.withResolvers<void>();
    s.ingress.sendStarted.mockImplementationOnce(() => started.promise);
    const result = s.channel.send(command());
    await s.advance(Math.floor(TIMEOUT * START_BUDGET));
    await expect(result).resolves.toMatchObject({ status: 'failed', error: 'temporary' });
    expect(s.channel.stalled()).toBe(false);
    started.resolve();
    await s.advance(TIMEOUT);
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    expect(s.ingress.sendFailed).toHaveBeenCalledWith(
      expect.objectContaining({ externalMessageId: SEND_1 }),
    );
  });

  it('a failing completion notice never rewrites the success', async () => {
    const s = setup({ ingress: { sendCompleted: vi.fn(() => Promise.reject(new Error('down'))) } });
    await s.connect();
    await expect(s.channel.send(command())).resolves.toMatchObject({ status: 'sent' });
    await flush();
    expect(s.errors).toContain('send_notice_failed');
  });

  it('refuses sends before the session is confirmed', async () => {
    const s = setup();
    await s.channel.start(account);
    await expect(s.channel.send(command())).resolves.toMatchObject({ error: 'not_connected' });
    expect(s.ingress.sendStarted).not.toHaveBeenCalled();
  });

  it('sends a staged image after verifying size and sha256, deletes the staged key and reports its provider id', async () => {
    const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 1, 2, 3);
    const key = zaloSendMediaKey(TENANT, ACCOUNT, SEND_1);
    const deleted: string[] = [];
    const s = setup({
      readMedia: async (k) => (k === key ? bytes : null),
      deleteMedia: async (k) => void deleted.push(k),
    });
    await s.connect();
    s.api.sendMessage.mockResolvedValueOnce({
      message: { msgId: 1 },
      attachment: [{ msgId: 9002 }],
    });
    const image: SendCommand = {
      ...command(),
      content: {
        type: 'image',
        mimeType: 'image/png',
        sizeBytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    };
    await expect(s.channel.send(image)).resolves.toMatchObject({
      status: 'sent',
      externalEventId: '9002',
      cliMsgId: null,
    });
    expect(s.api.sendMessage).toHaveBeenCalledWith(
      {
        msg: '',
        attachments: [
          {
            data: Buffer.from(bytes),
            filename: 'image.png',
            metadata: { totalSize: bytes.byteLength },
          },
        ],
      },
      CUSTOMER,
      0,
    );
    expect(s.ingress.sendStarted).toHaveBeenCalledOnce();
    expect(deleted).toEqual([key]);
  });

  it('retries a photo whose upload failed: nothing was posted, never sent or unknown', async () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const s = setup({ readMedia: async () => bytes });
    await s.connect();
    s.api.sendMessage.mockRejectedValueOnce(new ZcaPortError('upload_failed'));
    const image: SendCommand = {
      ...command(),
      content: {
        type: 'image',
        mimeType: 'image/png',
        sizeBytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    };
    await expect(s.channel.send(image)).resolves.toMatchObject({
      status: 'failed',
      error: 'temporary',
      retryable: true,
    });
  });

  it('refuses an image whose staged bytes are missing or do not match before sendStarted', async () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const s = setup({ readMedia: async () => null });
    await s.connect();
    const digest = createHash('sha256').update(bytes).digest('hex');
    const base: SendCommand = {
      ...command(),
      content: { type: 'image', mimeType: 'image/png', sizeBytes: 3, sha256: digest },
    };
    await expect(s.channel.send(base)).resolves.toMatchObject({
      status: 'failed',
      error: 'temporary',
      retryable: true,
    });
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    expect(s.ingress.sendStarted).not.toHaveBeenCalled();

    const mismatched = setup({ readMedia: async () => Uint8Array.of(9, 9, 9) });
    await mismatched.connect();
    await expect(mismatched.channel.send(base)).resolves.toMatchObject({
      status: 'failed',
      error: 'temporary',
      retryable: true,
    });
    expect(mismatched.api.sendMessage).not.toHaveBeenCalled();
    expect(mismatched.ingress.sendStarted).not.toHaveBeenCalled();
  });
});

describe('zca adapter inputs and session', () => {
  it('feeds every listener input to the ingress, raw first', async () => {
    const s = setup();
    await s.connect();
    const inputs = [
      message('1', 'webchat'),
      message('2', 'chat.sticker', { id: 501, catId: 12, type: 7 }),
      message('3', 'chat.photo', media('{"width":800}')),
      message('4', 'chat.video.msg', media('{"duration":1}')),
      message('5', 'share.file', { ...media('{"fileExt":"pdf"}'), title: 'a.pdf' }),
      message('6', 'chat.voice', media('{"duration":4}')),
      message('7', 'chat.brand.new'),
    ];
    for (const m of inputs) s.listener.emit('message', m);
    s.listener.emit('undo', {
      ...message('8', 'undo'),
      data: { msgId: '8', uidFrom: CUSTOMER, ts: String(START), content: { globalMsgId: '1' } },
    });
    s.listener.emit('old_messages', [message('9', 'webchat')], 0);
    s.listener.emit('reaction', { data: {} });
    await flush();
    expect(s.redis.raws.filter((r) => r === 'message')).toHaveLength(7);
    expect(s.redis.raws).toEqual(expect.arrayContaining(['undo', 'old_messages', 'reaction']));
    expect(s.redis.events.map((e) => e.msgType ?? e.type)).toEqual([
      'webchat',
      'chat.sticker',
      'chat.photo',
      'chat.video.msg',
      'share.file',
      'chat.voice',
      'chat.brand.new',
      'recall',
      'webchat',
    ]);
    expect(s.redis.events.every((e) => e.origin === undefined || e.origin === 'customer')).toBe(
      true,
    );
  });

  it('catches up both thread types after connected, and again after a failed input', async () => {
    const s = setup({
      ingress: { message: vi.fn(() => Promise.reject(new Error('ingest_overloaded'))) },
    });
    await s.connect();
    expect(s.listener.requestOldMessages.mock.calls).toEqual([
      [0, null],
      [1, null],
    ]);
    expect(s.statuses.at(-1)).toBe('connected');
    s.listener.emit('message', message('1', 'webchat'));
    await flush();
    expect(s.errors).toContain('input_failed');
    expect(s.listener.requestOldMessages).toHaveBeenCalledTimes(4);
  });

  it('coalesces a burst of failed inputs into at most two catch-ups', async () => {
    const s = setup({
      ingress: { message: vi.fn(() => Promise.reject(new Error('ingest_overloaded'))) },
    });
    await s.connect();
    for (let i = 0; i < 50; i++) s.listener.emit('message', message(String(i), 'webchat'));
    await s.advance(10_000);
    expect(s.errors.filter((c) => c === 'input_failed')).toHaveLength(50);
    expect(s.listener.requestOldMessages).toHaveBeenCalledTimes(2 + 2 * 2); // connect + 2 pairs
  });

  it('sweeps periodically, never overlapping, and drains before stopping', async () => {
    const s = setup();
    const slow = Promise.withResolvers<void>();
    s.ingress.sweep.mockImplementationOnce(() => slow.promise);
    await s.connect();
    await s.advance(30_000);
    expect(s.ingress.sweep).toHaveBeenCalledOnce(); // the first one has not settled yet
    slow.resolve();
    await s.advance(10_000);
    expect(s.ingress.sweep).toHaveBeenCalledTimes(2);
    await s.channel.close();
    expect(s.listener.stop).toHaveBeenCalled();
    expect(s.ingress.drain).toHaveBeenCalledOnce();
    expect(s.channel.status()).toMatchObject({ state: 'disconnected', reason: 'stopped' });
    await s.advance(60_000);
    expect(s.ingress.sweep).toHaveBeenCalledTimes(2);
  });

  it.each([
    [1006, { kind: 'restart', reason: 'listener_closed', closeCode: 1006 }],
    [3003, { kind: 'terminal', reason: 'taken_over', closeCode: 3003 }],
  ])('a close %i drains, then ends the session once', async (code, end) => {
    const s = setup();
    await s.connect();
    const pending = Promise.withResolvers<{ message: { msgId: number } }>();
    s.api.sendMessage.mockImplementationOnce(() => pending.promise);
    void s.channel.send(command());
    await s.advance(0);
    s.listener.emit('message', message('9001', 'webchat', 'x', true)); // held: our send is in flight
    await flush();
    expect(s.redis.events).toEqual([]);
    s.ingress.drain.mockImplementationOnce(async () => {
      expect(s.ends).toEqual([]); // onEnd only after the drain
      return s.real.drain();
    });
    s.listener.emit('closed', code);
    s.listener.emit('closed', code);
    await flush();
    expect(s.ends).toEqual([end]);
    expect(s.errors).not.toContain('drain_failed'); // the in-drain assertion held
    expect(s.redis.events).toEqual([expect.objectContaining({ externalEventId: '9001' })]);
    expect(s.channel.status()?.state).not.toBe('connected');
  });

  it('a fatal port error publishes a final disconnected status and refuses sends', async () => {
    const s = setup();
    await s.connect();
    for (let i = 0; i < 3; i++) s.listener.emit('error', new Error(SECRET_TEXT));
    await flush();
    expect(s.ends).toEqual([{ kind: 'restart', reason: 'listener_errors', closeCode: null }]);
    expect(s.channel.status()).toMatchObject({ state: 'disconnected', reason: 'listener_errors' });
    expect(s.statuses.filter((st) => st === 'disconnected')).toHaveLength(1);
    await expect(s.channel.send(command())).resolves.toMatchObject({ error: 'not_connected' });
    expect(s.ingress.sendStarted).not.toHaveBeenCalled();
    expect(s.errors.every((c) => /^[a-z_]+$/.test(c))).toBe(true);
  });

  it('falls back to a QR login only when Zalo rejects the saved session', async () => {
    const s = setup();
    const rejected = Object.assign(new Error('Đăng nhập thất bại'), { name: 'ZcaApiError' });
    vi.mocked(s.client.login).mockRejectedValueOnce(rejected);
    void s.channel.start(account).catch(() => undefined);
    await flush();
    s.qrEvent(QR_EVENT.QRCodeGenerated, { image: 'iVBORw0KGgo' });
    await flush();
    expect(s.errors).toContain('saved_login_rejected');
    expect(s.onQr).toHaveBeenCalledWith(expect.objectContaining({ type: 'qr' }));
    expect(s.statuses).toContain('qr_required');
    await s.channel.close();
    expect(s.ends).toEqual([]); // a planned stop is no session end
  });

  it('a transient saved-login failure restarts without a QR', async () => {
    const s = setup();
    vi.mocked(s.client.login).mockRejectedValueOnce(new TypeError(`fetch failed ${SECRET_TEXT}`));
    await expect(s.channel.start(account)).rejects.toMatchObject({ code: 'login_failed' });
    await flush();
    expect(s.client.loginQR).not.toHaveBeenCalled();
    expect(s.ends).toEqual([{ kind: 'restart', reason: 'login_failed', closeCode: null }]);
  });

  it.each([
    [QR_EVENT.QRCodeDeclined, 'qr_declined'],
    [QR_EVENT.QRCodeExpired, 'qr_expired'],
  ])('a QR that ends with %s is terminal: the owner must act', async (type, reason) => {
    const s = setup({ credentials: null });
    const started = s.channel.start(account).catch((err: unknown) => err);
    await flush();
    s.qrEvent(QR_EVENT.QRCodeGenerated, { image: 'iVBORw0KGgo' });
    // An expired QR is renewed DEFAULT_MAX_QR_RENEWALS times first.
    for (let i = 0; i < (type === QR_EVENT.QRCodeExpired ? 6 : 1); i++) s.qrEvent(type);
    expect(await started).toMatchObject({ code: reason });
    await flush();
    expect(s.ends).toEqual([{ kind: 'terminal', reason, closeCode: null }]);
    expect(s.channel.status()).toMatchObject({ state: 'disconnected', reason });
  });
});

describe('zca adapter send races', () => {
  it('a late undo of a timed-out begin never cancels the retry: its early echo stays staff', async () => {
    const s = setup();
    await s.connect();
    const slow = Promise.withResolvers<void>();
    s.ingress.sendStarted.mockImplementationOnce(async (send) => {
      await slow.promise;
      return s.real.sendStarted(send);
    });
    const first = s.channel.send(command());
    await s.advance(Math.floor(TIMEOUT * START_BUDGET));
    await expect(first).resolves.toMatchObject({ error: 'temporary', retryable: true });
    const result = Promise.withResolvers<{ message: { msgId: number } }>();
    s.api.sendMessage.mockImplementationOnce(() => result.promise);
    const retry = s.channel.send(command()); // the core retries the same command
    await s.advance(10_000);
    expect(s.api.sendMessage).toHaveBeenCalledOnce();
    slow.resolve(); // attempt 1's begin runs now, after attempt 2's
    await flush();
    s.listener.emit('message', message('9002', 'webchat', 'x', true));
    await flush();
    result.resolve({ message: { msgId: 9002 } });
    await expect(retry).resolves.toMatchObject({ status: 'sent' });
    await flush();
    expect(s.ingress.sendFailed).not.toHaveBeenCalled();
    expect(s.redis.events).toEqual([
      expect.objectContaining({
        externalEventId: '9002',
        origin: 'staff',
        externalMessageId: SEND_1,
      }),
    ]);
  });

  it('a socket drop while waiting for sendStarted sends nothing (not_connected)', async () => {
    const s = setup();
    await s.connect();
    const slow = Promise.withResolvers<void>();
    s.ingress.sendStarted.mockImplementationOnce(async (send) => {
      await slow.promise;
      return s.real.sendStarted(send);
    });
    const result = s.channel.send(command());
    await s.advance(0);
    s.listener.emit('disconnected', 1006);
    slow.resolve();
    await expect(result).resolves.toMatchObject({ error: 'not_connected', retryable: true });
    await flush();
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    expect(s.ingress.sendFailed).toHaveBeenCalledOnce();
  });

  it('refuses a quoted command instead of sending it without its quote', async () => {
    const s = setup();
    await s.connect();
    await expect(
      s.channel.send({ ...command(), quoteMsgId: '7000000000001' }),
    ).resolves.toMatchObject({ status: 'failed', error: 'quote_unsupported', retryable: false });
    expect(s.ingress.sendStarted).not.toHaveBeenCalled();
    expect(s.api.sendMessage).not.toHaveBeenCalled();
  });

  it('refuses a quoted command for good even while the session is down', async () => {
    const s = setup();
    await s.channel.start(account); // not confirmed: a plain command gets not_connected
    await expect(
      s.channel.send({ ...command(), quoteMsgId: '7000000000001' }),
    ).resolves.toMatchObject({ status: 'failed', error: 'quote_unsupported', retryable: false });
  });
});

describe('zca adapter history requests', () => {
  it('probes with the user thread only; catch-ups ask user and group', async () => {
    const s = setup();
    await s.connect(); // catch-up after connected: user + group
    expect(s.listener.requestOldMessages.mock.calls).toEqual([
      [0, null],
      [1, null],
    ]);
    await s.advance(60_000); // the liveness probe
    expect(s.listener.requestOldMessages.mock.calls.slice(2)).toEqual([[0, null]]);
  });

  it('a failed group request neither fails the probe nor skips the user request', async () => {
    const s = setup();
    s.listener.requestOldMessages.mockImplementation((type: number) => {
      if (type === 1) throw new Error(SECRET_TEXT);
    });
    await s.connect();
    expect(s.statuses.at(-1)).toBe('connected'); // the user catch-up was answered
    expect(s.errors).toContain('history_failed');
    expect(s.ends).toEqual([]);
    await s.advance(60_000); // the next request retries the group catch-up
    expect(s.listener.requestOldMessages.mock.calls.slice(2)).toEqual([
      [0, null],
      [1, null],
    ]);
    expect(s.ends).toEqual([]);
  });

  it('the probe fails only when no request went out', async () => {
    const s = setup();
    await s.connect();
    s.listener.requestOldMessages.mockImplementation(() => {
      throw new Error(SECRET_TEXT);
    });
    await s.advance(60_000);
    expect(s.ends).toEqual([{ kind: 'restart', reason: 'probe_failed', closeCode: null }]);
  });
});

describe('zca adapter media downloads', () => {
  const mediaRef = (channelAccountId = ACCOUNT) => ({
    tenantId: TENANT,
    channelAccountId,
    externalEventId: '9001',
    href: 'https://f21-zpc.zdn.vn/jpg/1/a.jpg',
  });

  it("downloads this account's references only, outside the send lane and its quota", async () => {
    const fetchMedia = vi.fn<MediaFetch>(
      async () =>
        new Response(new Uint8Array([7, 8]), {
          headers: { 'content-type': 'image/png' },
        }) as unknown as MediaResponse,
    );
    const s = setup({ fetchMedia });
    await expect(s.channel.downloadMedia(mediaRef())).rejects.toMatchObject({
      code: 'not_started',
    });
    await s.connect();
    const quota = s.channel.quota();
    await expect(s.channel.downloadMedia(mediaRef())).resolves.toEqual({
      contentType: 'image/png',
      bytes: new Uint8Array([7, 8]),
    });
    const other = '0199a000-0000-7000-8000-0000000000a2';
    const refused = s.channel.downloadMedia(mediaRef(other));
    await expect(refused).rejects.toBeInstanceOf(MediaError);
    await expect(refused).rejects.toMatchObject({ code: 'scope_mismatch' });
    expect(fetchMedia).toHaveBeenCalledOnce();
    expect(s.channel.quota()).toEqual(quota);
    expect(s.api.sendMessage).not.toHaveBeenCalled();
    await s.channel.stop();
    await expect(s.channel.downloadMedia(mediaRef())).rejects.toMatchObject({
      code: 'not_started',
    });
    expect(fetchMedia).toHaveBeenCalledOnce();
  });

  it('unbinds the account at a session end', async () => {
    const fetchMedia = vi.fn<MediaFetch>();
    const s = setup({ fetchMedia });
    await s.connect();
    s.listener.emit('closed', 3000, 'x'); // another device took the session over
    await flush();
    expect(s.ends).not.toEqual([]);
    await expect(s.channel.downloadMedia(mediaRef())).rejects.toMatchObject({
      code: 'not_started',
    });
    expect(fetchMedia).not.toHaveBeenCalled();
  });

  it('range-checks mediaTimeoutMs at construction', () => {
    const time = fakeTime();
    const options = { ingress: {} as ZcaIngress, onCredentials: () => undefined, onEnd: () => {} };
    for (const bad of [0, -1, 1.5, Number.NaN, 2 ** 31]) {
      expect(() => createZcaChannel({ ...options, mediaTimeoutMs: bad }, time.deps)).toThrow(
        RangeError,
      );
    }
    for (const ok of [1, 2 ** 31 - 1, undefined]) {
      expect(() => createZcaChannel({ ...options, mediaTimeoutMs: ok }, time.deps)).not.toThrow();
    }
  });
});

it('forwards QR credentials with the authenticated identity unchanged', async () => {
  const s = setup({ credentials: null });
  vi.mocked(s.client.loginQR).mockImplementation(async (_o, cb) => {
    cb({ type: QR_EVENT.QRCodeScanned, data: { display_name: 'Adapter Name' }, actions: null });
    cb({ type: QR_EVENT.GotLoginInfo, data: CREDS, actions: null });
    return s.api;
  });
  await s.channel.start(account);
  await flush();
  expect(s.onCredentials).toHaveBeenCalledWith({
    credentials: { ...CREDS, language: 'vi' },
    selfUid: 'adapter-self',
    displayName: 'Adapter Name',
  });
});

describe('zca adapter portal verification codes (S11-04b)', () => {
  const TPL = renderPortalCodeMessage('123456');
  const verification = () => ({
    tenantId: TENANT,
    channelAccountId: ACCOUNT,
    requestId: SEND_1,
    uid: CUSTOMER,
    code: '123456',
  });

  it('sends the fixed template once to the uid, outside the echo correlator', async () => {
    const s = setup();
    await s.connect();
    await expect(s.channel.sendVerification(verification())).resolves.toMatchObject({
      status: 'sent',
      tenantId: TENANT,
      channelAccountId: ACCOUNT,
      externalMessageId: SEND_1,
      externalEventId: '9001',
      cliMsgId: null,
    });
    expect(s.api.sendMessage).toHaveBeenCalledOnce();
    expect(s.api.sendMessage).toHaveBeenCalledWith(TPL, CUSTOMER, 0);
    expect(s.ingress.sendStarted).not.toHaveBeenCalled();
    expect(s.ingress.sendCompleted).not.toHaveBeenCalled();
    expect(s.ingress.sendFailed).not.toHaveBeenCalled();
  });

  it.each([
    ['before', true, false],
    ['after', false, false],
    ['after, in NFD', false, true],
  ])(
    'writes one masked other_device message when the echo arrives %s the result',
    async (_name, early, nfd) => {
      const text = nfd ? TPL.normalize('NFD') : TPL;
      const s = setup();
      await s.connect();
      s.api.sendMessage.mockImplementationOnce(async () => {
        if (early) {
          s.listener.emit('message', message('9001', 'webchat', text, true));
          await flush();
        }
        return { message: { msgId: 9001 } };
      });
      await s.channel.sendVerification(verification());
      if (!early) s.listener.emit('message', message('9001', 'webchat', text, true));
      await flush();
      await s.advance(10_000); // past the correlator hold: nothing else may appear
      expect(JSON.stringify(s.redis.entries)).not.toContain('123456');
      expect(JSON.stringify(s.redis.entries)).toContain('******');
      expect(s.redis.events).toEqual([
        expect.objectContaining({
          externalEventId: '9001',
          origin: 'other_device',
          externalMessageId: null,
        }),
      ]);
    },
  );

  it('answers unknown (never retried) when the SDK rejects, nothing of its text leaves', async () => {
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockRejectedValueOnce(new Error(SECRET_TEXT));
    const result = await s.channel.sendVerification(verification());
    expect(result).toMatchObject({
      status: 'failed',
      error: 'unknown',
      retryable: false,
      externalMessageId: SEND_1,
    });
    expect(s.api.sendMessage).toHaveBeenCalledOnce();
    expect(s.ingress.sendFailed).not.toHaveBeenCalled();
    expect(JSON.stringify([result, s.errors])).not.toContain('0912345678');
  });

  it('answers not_connected, retryable, when the session is not up: nothing is sent', async () => {
    const s = setup();
    const result = await s.channel.sendVerification(verification());
    expect(result).toMatchObject({
      status: 'failed',
      error: 'not_connected',
      retryable: true,
      externalMessageId: SEND_1,
    });
    expect(s.api.sendMessage).not.toHaveBeenCalled();
  });
});

describe('zca adapter failed sends carry the numeric SDK code only', () => {
  const PHONE = '+84912345678';
  const zaloError = () =>
    Object.assign(new Error(`refused ${PHONE} ${CUSTOMER} ${SECRET_TEXT}`), {
      name: 'ZcaApiError',
      code: 216,
    });
  const bytes = Uint8Array.of(1, 2, 3);
  const image: SendCommand = {
    ...command(),
    content: {
      type: 'image',
      mimeType: 'image/png',
      sizeBytes: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    },
  };
  const verification = {
    tenantId: TENANT,
    channelAccountId: ACCOUNT,
    requestId: SEND_1,
    uid: CUSTOMER,
    code: '123456',
  };

  it('stays unknown, never retried, and leaks none of the SDK text', async () => {
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockRejectedValueOnce(zaloError());
    const result = await s.channel.send(command());
    expect(result).toMatchObject({
      status: 'failed',
      error: 'unknown',
      retryable: false,
      sdkCode: 216,
    });
    for (const secret of [PHONE, CUSTOMER, SECRET_TEXT])
      expect(JSON.stringify([result, s.errors])).not.toContain(secret);
  });

  it('classifies a code in the verified table as blocked, not retryable', async () => {
    const s = setup({ verifiedRefusals: new Map([[216, 'blocked']]) });
    await s.connect();
    s.api.sendMessage.mockRejectedValueOnce(zaloError());
    await expect(s.channel.send(command())).resolves.toMatchObject({
      error: 'blocked',
      retryable: false,
      sdkCode: 216,
    });
  });

  it('keeps the code of a failed upload, still temporary', async () => {
    const s = setup({ readMedia: async () => bytes });
    await s.connect();
    s.api.sendMessage.mockRejectedValueOnce(new ZcaPortError('upload_failed', 216));
    await expect(s.channel.send(image)).resolves.toMatchObject({
      error: 'temporary',
      retryable: true,
      sdkCode: 216,
    });
  });

  it('keeps the code of a refused verification code', async () => {
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockRejectedValueOnce(zaloError());
    const result = await s.channel.sendVerification(verification);
    expect(result).toMatchObject({ error: 'unknown', retryable: false, sdkCode: 216 });
    for (const secret of [PHONE, CUSTOMER, SECRET_TEXT])
      expect(JSON.stringify([result, s.errors])).not.toContain(secret);
  });

  it('adds no code when the request got no answer from Zalo', async () => {
    const s = setup();
    await s.connect();
    s.api.sendMessage.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    const result = await s.channel.send(command());
    expect(result).toMatchObject({ error: 'unknown' });
    expect(result).not.toHaveProperty('sdkCode');
  });
});
