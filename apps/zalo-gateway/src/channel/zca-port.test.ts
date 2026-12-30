// The zca-js port against a fake SDK: no network, no real Zalo (invariant 10).
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { AUXILIARY_EVENTS } from './ingest-types.js';
import {
  DEFAULT_MAX_QR_RENEWALS,
  LISTENER_ERROR_WINDOW_MS,
  QR_EVENT,
  SDK_OPTIONS,
  ZCA_QR_TTL_MS,
  ZcaPort,
  ZcaPortError,
  type QrEvent,
  type ZcaApi,
  type ZcaClient,
  type ZcaPortEvent,
  type ZcaPortOptions,
} from './zca-port.js';

const SECRET = 'cookie=zpw_sek_SECRET display_name=Chị Lan';
const CREDS = { imei: 'imei-1', userAgent: 'UA/1', cookie: [{ key: 'zpw_sek', value: 'x' }] };
const NOW = Date.parse('2026-10-22T03:00:00.000Z');

// zca-js 2.2.0 uploads the photo (api.uploadAttachment) before it posts the message. These run the
// installed sendMessage, so an upgrade that changes that order turns them red.
describe('ZcaPort.sendImage: an upload failure is provably unsent', () => {
  const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47);
  async function realSend(upload: () => Promise<unknown>) {
    const dist = join(dirname(createRequire(import.meta.url).resolve('zca-js')), '..');
    const { sendMessageFactory } = (await import(
      pathToFileURL(join(dist, 'apis', 'sendMessage.js')).href
    )) as { sendMessageFactory: (ctx: unknown, api: unknown) => ZcaApi['sendMessage'] };
    const post = vi.fn(async () => {
      throw new Error(SECRET);
    });
    const { port, api } = await started();
    const real = api as unknown as Record<string, unknown>;
    real['zpwServiceMap'] = {
      chat: ['https://chat.test'],
      group: ['https://group.test'],
      file: ['https://file.test'],
    };
    real['uploadAttachment'] = vi.fn(upload);
    api.sendMessage = sendMessageFactory(
      {
        secretKey: Buffer.alloc(16, 1).toString('base64'),
        API_TYPE: 30,
        API_VERSION: 1,
        imei: 'imei',
        userAgent: 'test',
        language: 'vi',
        cookie: { getCookieString: async () => '' },
        options: { polyfill: post, logging: false },
        settings: { features: { sharefile: { max_file: 10, max_size_share_file_v3: 10 } } },
      },
      api,
    );
    const send = () => port.sendImage(bytes, 'image/jpeg', 'uid-1', 'user', 'Ưu đãi');
    return { send, post };
  }
  const uploaded = [
    { fileType: 'image', photoId: '12', width: 1, height: 1, totalSize: 4, normalUrl: 'u' },
  ];

  it('a rejected upload posts nothing: upload_failed', async () => {
    const { send, post } = await realSend(() => Promise.reject(new Error(SECRET)));
    await expect(send()).rejects.toMatchObject({ code: 'upload_failed' });
    expect(post).not.toHaveBeenCalled();
  });

  it('an empty upload (photoId -1) posts nothing and is not a send: upload_failed', async () => {
    const { send, post } = await realSend(async () => []);
    await expect(send()).rejects.toMatchObject({ code: 'upload_failed' });
    expect(post).not.toHaveBeenCalled();
  });

  it('a failure of the post after the upload stays ambiguous: send_failed', async () => {
    const { send, post } = await realSend(async () => uploaded);
    await expect(send()).rejects.toMatchObject({ code: 'send_failed' });
    expect(post).toHaveBeenCalledTimes(1);
  });
});

class FakeListener extends EventEmitter {
  start = vi.fn();
  stop = vi.fn();
  requestOldMessages = vi.fn();
}

function setup(overrides: Partial<ZcaClient> = {}, options: Partial<ZcaPortOptions> = {}) {
  const listener = new FakeListener();
  const api: ZcaApi = {
    listener,
    getOwnId: vi.fn(() => 'port-self'),
    sendMessage: vi.fn(async () => ({ message: { msgId: 7_000_000_001 } })),
    getUserInfo: vi.fn<ZcaApi['getUserInfo']>(async () => ({ changed_profiles: {} })),
    findUser: vi.fn<ZcaApi['findUser']>(async () => ({ uid: 'u1', globalId: 'g1' })),
    getAllFriends: vi.fn<ZcaApi['getAllFriends']>(async () => []),
    getAliasList: vi.fn<NonNullable<ZcaApi['getAliasList']>>(async () => ({
      items: [],
      updateTime: '',
    })),
    getAllGroups: vi.fn<ZcaApi['getAllGroups']>(async () => ({ gridVerMap: {} })),
    getGroupInfo: vi.fn<ZcaApi['getGroupInfo']>(async () => ({ gridInfoMap: {} })),
    getCloudMessage: vi.fn<ZcaApi['getCloudMessage']>(async () => ({
      groupMsgs: [],
      hasMore: 0,
    })),
    getStickersDetail: vi.fn<NonNullable<ZcaApi['getStickersDetail']>>(async () => []),
  };
  let qrCallback: ((event: QrEvent) => unknown) | undefined;
  const qrDone = Promise.withResolvers<ZcaApi>();
  const client: ZcaClient = {
    login: vi.fn(async () => api),
    loginQR: vi.fn((_options, callback) => {
      qrCallback = callback;
      return qrDone.promise;
    }),
    ...overrides,
  };
  const sdk = vi.fn(() => client);
  const events: ZcaPortEvent[] = [];
  const inputs = {
    message: vi.fn(),
    undo: vi.fn(),
    history: vi.fn(),
    auxiliary: vi.fn(),
  };
  const port = new ZcaPort({
    sdk,
    inputs,
    onEvent: (e) => events.push(e),
    now: () => NOW,
    ...options,
  });
  const qr = (event: QrEvent) => qrCallback!(event);
  return { port, sdk, client, api, listener, events, inputs, qr, qrDone };
}

/**
 * zca-js 2.2.0 loginQR as in loginQR.js: each attempt has its own abort; retry() resolves the
 * outer promise with a NEW attempt, so an older abort settles nothing. An attempt loads the login
 * page and generates its QR asynchronously: `generate()` is that step, emitting its first event.
 */
function zcaLikeQr() {
  const aborts: Mock[] = [];
  let callback: (event: QrEvent) => unknown = () => undefined;
  let current = { retry: (): unknown => undefined, abort: (): unknown => undefined };
  const attempt = (): Promise<ZcaApi> =>
    new Promise((resolve, reject) => {
      const abort = vi.fn(() => reject(new Error(SECRET)));
      aborts.push(abort);
      current = { retry: () => resolve(attempt()), abort };
    });
  const loginQR = vi.fn((_options: unknown, cb: (event: QrEvent) => unknown) => {
    callback = cb;
    return attempt();
  });
  const send = (type: QrEvent['type'], data: unknown = null) =>
    callback({ type, data, actions: current });
  return {
    loginQR,
    aborts,
    generate: () => send(QR_EVENT.QRCodeGenerated, { image: 'iVBORw0KGgo' }),
    expire: () => send(QR_EVENT.QRCodeExpired),
    decline: () => send(QR_EVENT.QRCodeDeclined, { code: 'c' }),
  };
}

async function started() {
  const s = setup();
  await s.port.loginSaved(CREDS);
  s.port.start();
  return s;
}

const codeOf = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (err) {
    expect(err).toBeInstanceOf(ZcaPortError);
    expect(String((err as Error).message)).not.toContain('SECRET');
    return (err as ZcaPortError).code;
  }
  throw new Error('expected a ZcaPortError');
};

describe('ZcaPort findUser', () => {
  it.each(['84912345678', '16502530000'])(
    'forwards country-code digits %s unchanged',
    async (digits) => {
      const { port, listener, api } = await started();
      listener.emit('connected');
      await expect(port.findUser(digits)).resolves.toEqual({
        status: 'found',
        uid: 'u1',
        globalId: 'g1',
      });
      expect(api.findUser).toHaveBeenCalledWith(digits);
      port.stop();
    },
  );

  it.each([216, 429, null])('sanitizes SDK error %j without interpreting text', async (code) => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    vi.mocked(api.findUser).mockRejectedValue(
      Object.assign(new Error('not found blocked 0912345678'), { code }),
    );
    await expect(port.findUser('84912345678')).resolves.toEqual({
      status: 'failed',
      reason: 'provider_error',
    });
    port.stop();
  });

  it('refuses a closed socket locally without SDK access', async () => {
    const { port, api } = await started();
    await expect(port.findUser('84912345678')).resolves.toEqual({ status: 'not_connected' });
    expect(api.findUser).not.toHaveBeenCalled();
    port.stop();
  });
});

describe('ZcaPort login', () => {
  it('builds the SDK with selfListen on, logging and update checks off', () => {
    const { sdk } = setup();
    expect(sdk).toHaveBeenCalledWith({ selfListen: true, checkUpdate: false, logging: false });
    expect(SDK_OPTIONS).toEqual({ selfListen: true, checkUpdate: false, logging: false });
  });

  it('logs in with valid saved credentials', async () => {
    const { port, client } = setup();
    await port.loginSaved(CREDS);
    expect(client.login).toHaveBeenCalledWith(CREDS);
  });

  it('tells an expired saved session (Zalo answered, no login info) from a transient failure', async () => {
    const rejected = Object.assign(new Error('Đăng nhập thất bại'), { name: 'ZcaApiError' });
    const a = setup({ login: vi.fn(async () => Promise.reject(rejected)) });
    expect(await codeOf(a.port.loginSaved(CREDS))).toBe('credentials_rejected');
    const http = Object.assign(new Error('Failed to fetch login info: Bad Gateway'), {
      name: 'ZcaApiError',
    });
    const b = setup({ login: vi.fn(async () => Promise.reject(http)) });
    expect(await codeOf(b.port.loginSaved(CREDS))).toBe('login_failed');
  });

  it('never sends malformed saved credentials to the SDK', async () => {
    const { port, client } = setup();
    const bad = { ...CREDS, imei: '' };
    expect(await codeOf(port.loginSaved(bad))).toBe('invalid_credentials');
    expect(client.login).not.toHaveBeenCalled();
  });

  it('maps an SDK login failure to a stable code without its text', async () => {
    const { port } = setup({ login: vi.fn(async () => Promise.reject(new Error(SECRET))) });
    expect(await codeOf(port.loginSaved(CREDS))).toBe('login_failed');
    // a failed saved login leaves the port free for a QR login
    expect(await codeOf(port.requestHistory.bind(port))).toBe('not_logged_in');
  });

  it('refuses a login while one is in progress', async () => {
    const { port, qrDone, api } = setup();
    const first = port.loginQR();
    expect(await codeOf(port.loginSaved(CREDS))).toBe('login_in_progress');
    expect(await codeOf(port.loginQR())).toBe('login_in_progress');
    qrDone.resolve(api);
    await first;
  });

  it('refuses a second login', async () => {
    const { port } = setup();
    await port.loginSaved(CREDS);
    expect(await codeOf(port.loginSaved(CREDS))).toBe('already_logged_in');
    expect(await codeOf(port.loginQR())).toBe('already_logged_in');
  });

  it('runs the QR lifecycle as payload-free events and renews an expired QR', async () => {
    const { port, events, qr, qrDone, client } = setup();
    const login = port.loginQR();
    expect(client.loginQR).toHaveBeenCalledWith({ language: 'vi' }, expect.any(Function));
    const retry = vi.fn();
    const abort = vi.fn();
    const actions = { retry, abort };
    qr({ type: QR_EVENT.QRCodeGenerated, data: { image: 'iVBORw0KGgoAAAA', token: 't' }, actions });
    qr({ type: QR_EVENT.QRCodeExpired, data: null, actions });
    qr({
      type: QR_EVENT.QRCodeScanned,
      data: {
        display_name: '  Port Name  ',
        get avatar() {
          throw new Error('must not read avatar');
        },
      },
      actions,
    });
    qr({
      type: QR_EVENT.GotLoginInfo,
      data: { cookie: CREDS.cookie, imei: 'imei-2', userAgent: 'UA/2' },
      actions: null,
    });
    expect(events.map((e) => e.type)).not.toContain('credentials'); // not before the login works
    qrDone.resolve(setup().api);
    await login;
    expect(retry).toHaveBeenCalledOnce();
    expect(abort).not.toHaveBeenCalled();
    expect(events).toEqual([
      {
        type: 'qr',
        image: 'iVBORw0KGgoAAAA',
        expiresAt: new Date(NOW + ZCA_QR_TTL_MS).toISOString(),
      },
      { type: 'qr_cleared', reason: 'expired' },
      { type: 'qr_cleared', reason: 'scanned' },
      {
        type: 'credentials',
        selfUid: 'port-self',
        displayName: 'Port Name',
        credentials: { cookie: CREDS.cookie, imei: 'imei-2', userAgent: 'UA/2', language: 'vi' },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain('SECRET');
  });

  it('reports invalid QR data by code only', async () => {
    const { port, events, qr, qrDone, api } = setup();
    const login = port.loginQR();
    qr({ type: QR_EVENT.QRCodeGenerated, data: { token: SECRET }, actions: null });
    qrDone.resolve(api);
    await login;
    expect(events).toEqual([{ type: 'error', code: 'qr_invalid' }]);
  });

  it('fails a QR login whose login info cannot be saved, never running it', async () => {
    const { port, events, qr, qrDone, api } = setup();
    const login = port.loginQR();
    qr({ type: QR_EVENT.GotLoginInfo, data: { cookie: SECRET, imei: '' }, actions: null });
    expect(await codeOf(login)).toBe('credentials_invalid');
    qrDone.resolve(api); // zca-js finishing its loginCookie afterwards changes nothing
    await Promise.resolve();
    expect(events).toEqual([]);
    expect(await codeOf(() => port.start())).toBe('not_logged_in');
  });

  it('reports a failing credentials consumer as fatal', async () => {
    const events: ZcaPortEvent[] = [];
    const onEvent = (e: ZcaPortEvent) => {
      events.push(e);
      return e.type === 'credentials' ? Promise.reject(new Error(SECRET)) : undefined;
    };
    const { port, qr, qrDone, api } = setup({}, { onEvent });
    const login = port.loginQR();
    const data = { cookie: CREDS.cookie, imei: 'imei-2', userAgent: 'UA/2' };
    qr({ type: QR_EVENT.GotLoginInfo, data, actions: null });
    qrDone.resolve(api);
    await login;
    await vi.waitFor(() =>
      expect(events.at(-1)).toEqual({ type: 'fatal', code: 'consumer_failed' }),
    );
    expect(events.map((e) => e.type)).toEqual(['credentials', 'fatal']);
  });

  it('never reports login info of a login that then fails', async () => {
    const { port, events, qr, qrDone } = setup();
    const login = port.loginQR();
    const data = { cookie: CREDS.cookie, imei: 'imei-2', userAgent: 'UA/2' };
    qr({ type: QR_EVENT.GotLoginInfo, data, actions: null });
    qrDone.reject(new Error(SECRET)); // e.g. zca's loginCookie after GotLoginInfo
    expect(await codeOf(login)).toBe('qr_failed');
    expect(events).toEqual([]);
  });

  it('renews like zca-js 2.2.0 and aborts the latest QR on stop', async () => {
    const zca = zcaLikeQr();
    const { port, events } = setup({ loginQR: zca.loginQR });
    const login = port.loginQR();
    zca.generate();
    zca.expire(); // the port calls retry(): a new attempt, a new QR, a new abort
    zca.generate();
    zca.expire();
    zca.generate();
    expect(zca.aborts).toHaveLength(3);
    port.stop();
    expect(await codeOf(login)).toBe('stopped');
    expect(zca.aborts.map((a) => a.mock.calls.length)).toEqual([0, 0, 1]);
    expect(events.map((e) => e.type)).toEqual(['qr', 'qr_cleared', 'qr', 'qr_cleared', 'qr']);
  });

  it('cancels a renewed attempt on stop before its QR, through its first event', async () => {
    const zca = zcaLikeQr();
    const { port, events } = setup({ loginQR: zca.loginQR });
    const login = port.loginQR();
    zca.generate();
    zca.expire(); // attempt 2 is loading: no abort of its own reached the port yet
    port.stop();
    expect(await codeOf(login)).toBe('stopped');
    expect(zca.aborts.map((a) => a.mock.calls.length)).toEqual([0, 0]); // the stale one is not used
    zca.generate(); // attempt 2's first event: aborted at once, nothing reported
    expect(zca.aborts.map((a) => a.mock.calls.length)).toEqual([0, 1]);
    expect(events.map((e) => e.type)).toEqual(['qr', 'qr_cleared']);
  });

  it('ends the login on a declined QR, never renewing it', async () => {
    const zca = zcaLikeQr();
    const { port, events } = setup({ loginQR: zca.loginQR });
    const login = port.loginQR();
    zca.generate();
    zca.decline();
    expect(await codeOf(login)).toBe('qr_declined');
    expect(zca.aborts).toHaveLength(1); // no new attempt
    expect(zca.aborts[0]).toHaveBeenCalledOnce();
    expect(events.map((e) => e.type)).toEqual(['qr', 'qr_cleared']);
  });

  it('renews an expired QR at most maxQrRenewals times, then ends with qr_expired', async () => {
    const zca = zcaLikeQr();
    const { port, events } = setup({ loginQR: zca.loginQR }, { maxQrRenewals: 2 });
    const login = port.loginQR();
    for (let i = 0; i < 3; i++) {
      zca.generate();
      zca.expire(); // the third expiry is not renewed
    }
    expect(await codeOf(login)).toBe('qr_expired');
    expect(zca.aborts.map((a) => a.mock.calls.length)).toEqual([0, 0, 1]);
    expect(events.filter((e) => e.type === 'qr')).toHaveLength(3);
  });

  it('renews 5 times by default', async () => {
    const zca = zcaLikeQr();
    const { port } = setup({ loginQR: zca.loginQR });
    const login = port.loginQR();
    for (let i = 0; i < 6; i++) {
      zca.generate();
      zca.expire();
    }
    expect(await codeOf(login)).toBe('qr_expired');
    expect(zca.aborts).toHaveLength(DEFAULT_MAX_QR_RENEWALS + 1);
  });

  it('settles a login on stop even if the SDK never does, aborting any later QR', async () => {
    let late: (event: QrEvent) => unknown = () => undefined;
    const { port } = setup({
      loginQR: vi.fn((_options, callback) => {
        late = callback;
        return new Promise<ZcaApi>(() => undefined); // never settles by itself
      }),
    });
    const login = port.loginQR();
    port.stop(); // before any QR: no abort action known yet
    expect(await codeOf(login)).toBe('stopped');
    const abort = vi.fn();
    late({ type: QR_EVENT.QRCodeGenerated, data: { image: 'iVBORw0KGgo' }, actions: { abort } });
    expect(abort).toHaveBeenCalledOnce();
  });

  it('maps a QR login failure, and aborts a pending QR on stop', async () => {
    const failing = setup({ loginQR: vi.fn(async () => Promise.reject(new Error(SECRET))) });
    expect(await codeOf(failing.port.loginQR())).toBe('qr_failed');

    const { port, qr, qrDone, events } = setup();
    const login = port.loginQR();
    const abort = vi.fn(() => qrDone.reject(new Error(SECRET)));
    qr({ type: QR_EVENT.QRCodeGenerated, data: { image: 'iVBORw0KGgo' }, actions: { abort } });
    port.stop();
    expect(abort).toHaveBeenCalledOnce();
    expect(await codeOf(login)).toBe('stopped');
    qr({ type: QR_EVENT.QRCodeExpired, data: null, actions: null });
    expect(events).toHaveLength(1); // nothing after stop
    expect(await codeOf(port.loginSaved(CREDS))).toBe('stopped');
  });

  it('ignores a session the SDK completes after stop() (its listener never started)', async () => {
    const { port, qrDone, api, events } = setup();
    const login = port.loginQR();
    port.stop();
    qrDone.resolve(api);
    expect(await codeOf(login)).toBe('stopped');
    expect(api.listener.start).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});

describe('ZcaPort listener', () => {
  it('starts with retryOnClose off and never restarts the socket after stop', async () => {
    const { port, listener, events } = await started();
    expect(listener.start).toHaveBeenCalledWith({ retryOnClose: false });
    port.stop();
    listener.emit('disconnected', 1006, SECRET);
    listener.emit('closed', 1006, SECRET);
    expect(listener.start).toHaveBeenCalledOnce();
    expect(events).toEqual([]);
  });

  it('needs a login first', async () => {
    const { port } = setup();
    expect(await codeOf(() => port.start())).toBe('not_logged_in');
  });

  it('subscribes the Ingress events and the session events only, then starts', async () => {
    const { listener } = await started();
    expect(new Set(listener.eventNames())).toEqual(
      new Set([
        'connected',
        'disconnected',
        'closed',
        'error',
        'message',
        'undo',
        'old_messages',
        'sync_event',
        ...AUXILIARY_EVENTS,
      ]),
    );
    for (const never of ['cipher_key', 'typing', 'upload_attachment']) {
      expect(listener.listenerCount(never)).toBe(0);
    }
  });

  it('starts once, and may start again after a failing socket start', async () => {
    const { port } = await started();
    expect(await codeOf(() => port.start())).toBe('already_started');
    const s = setup();
    await s.port.loginSaved(CREDS);
    s.listener.start.mockImplementationOnce(() => {
      throw new Error(SECRET);
    });
    expect(await codeOf(() => s.port.start())).toBe('start_failed');
    s.port.start();
    expect(s.listener.start).toHaveBeenCalledTimes(2);
    expect(s.listener.listenerCount('message')).toBe(1); // no handler left over from the failure
  });

  it('forwards listener arguments to the inputs as received', async () => {
    const { listener, inputs, events } = await started();
    const message = { type: 0, threadId: 't', isSelf: false, data: { msgId: '1' } };
    listener.emit('message', message);
    listener.emit('undo', { data: { content: { globalMsgId: '1' } } });
    listener.emit('old_messages', [message], 0);
    for (const name of AUXILIARY_EVENTS) listener.emit(name, { name }, true);
    expect(inputs.message).toHaveBeenCalledWith(message);
    expect(inputs.undo).toHaveBeenCalledWith({ data: { content: { globalMsgId: '1' } } });
    expect(inputs.history).toHaveBeenCalledWith([message], 0);
    for (const name of AUXILIARY_EVENTS) {
      expect(inputs.auxiliary).toHaveBeenCalledWith(name, { name }, true);
    }
    await vi.waitFor(() => expect(events).toEqual([{ type: 'history' }]));
  });

  it('reports history only once the batch is durable, and a failed ingest as history_failed', async () => {
    const { listener, inputs, events } = await started();
    const durable = Promise.withResolvers<void>();
    inputs.history.mockReturnValueOnce(durable.promise);
    listener.emit('old_messages', [], 0);
    await Promise.resolve();
    expect(events).toEqual([]); // not confirmed before the barrier
    durable.resolve();
    await vi.waitFor(() => expect(events).toEqual([{ type: 'history' }]));
    inputs.history.mockReturnValueOnce(Promise.reject(new Error(SECRET)));
    listener.emit('old_messages', [], 0);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1]).toEqual({ type: 'error', code: 'history_failed' });
  });

  it('observes non-native thenables from inputs and onEvent', async () => {
    const rejecting = (): PromiseLike<never> => ({
      then: (_ok, fail) => {
        queueMicrotask(() => fail?.(new Error(SECRET)));
        return rejecting();
      },
    });
    const fatal = vi.fn();
    const s = setup({}, { onEvent: (e) => (e.type === 'fatal' ? fatal() : rejecting()) });
    await s.port.loginSaved(CREDS);
    s.port.start();
    expect(() => s.listener.emit('connected')).not.toThrow();
    await vi.waitFor(() => expect(fatal).toHaveBeenCalledOnce()); // the rejection was seen
    const { listener, inputs, events } = await started();
    inputs.undo.mockReturnValueOnce(rejecting());
    listener.emit('undo', {});
    await vi.waitFor(() => expect(events).toEqual([{ type: 'error', code: 'input_failed' }]));
  });

  it('reports session events with close codes only, never SDK text', async () => {
    const { listener, events } = await started();
    listener.emit('connected');
    listener.emit('disconnected', 1006, SECRET);
    listener.emit('closed', 3000, SECRET);
    listener.emit('closed', 'x', SECRET);
    listener.emit('error', new Error(SECRET)); // closed: no catch-up to ask for
    expect(listener.requestOldMessages).not.toHaveBeenCalled();
    expect(events).toEqual([
      { type: 'connected' },
      { type: 'disconnected', closeCode: 1006 },
      { type: 'closed', closeCode: 3000 },
      { type: 'closed', closeCode: null },
      { type: 'error', code: 'listener_error' },
    ]);
  });

  it('reports a throwing or rejecting input without throwing into the SDK', async () => {
    const { listener, inputs, events } = await started();
    inputs.message.mockImplementation(() => {
      throw new Error(SECRET);
    });
    inputs.undo.mockImplementation(() => Promise.reject(new Error(SECRET)));
    expect(() => listener.emit('message', {})).not.toThrow();
    listener.emit('undo', {});
    await vi.waitFor(() =>
      expect(events).toEqual([
        { type: 'error', code: 'input_failed' },
        { type: 'error', code: 'input_failed' },
      ]),
    );
  });

  it('requests history only on an open socket', async () => {
    const { port, listener } = await started();
    expect(await codeOf(() => port.requestHistory())).toBe('not_connected'); // not connected yet
    listener.emit('connected');
    port.requestHistory();
    listener.emit('closed', 1006, SECRET);
    expect(await codeOf(() => port.requestHistory())).toBe('not_connected');
    expect(listener.requestOldMessages).toHaveBeenCalledOnce();
  });

  it('catches up after a listener error, and restarts on repeated errors', async () => {
    let t = 0;
    const s = setup({}, { clock: () => t });
    await s.port.loginSaved(CREDS);
    s.port.start();
    s.listener.emit('connected');
    s.listener.emit('error', new Error(SECRET)); // e.g. a frame zca-js could not decode
    expect(s.listener.requestOldMessages).toHaveBeenCalledWith(0, null);
    t += LISTENER_ERROR_WINDOW_MS; // the first one leaves the window
    s.listener.emit('error', new Error(SECRET));
    s.listener.emit('error', new Error(SECRET));
    expect(s.events.filter((e) => e.type === 'fatal')).toEqual([]);
    s.listener.emit('error', new Error(SECRET)); // 3 within the window
    s.listener.emit('error', new Error(SECRET));
    expect(s.events.filter((e) => e.type === 'fatal')).toEqual([
      { type: 'fatal', code: 'listener_errors' },
    ]);
    expect(s.listener.requestOldMessages).toHaveBeenCalledTimes(3);
  });

  it('requests history for the catch-up and the liveness probe', async () => {
    const { port, listener } = await started();
    listener.emit('connected');
    port.requestHistory();
    port.requestHistory('group', '42');
    expect(listener.requestOldMessages.mock.calls).toEqual([
      [0, null],
      [1, '42'],
    ]);
    listener.requestOldMessages.mockImplementation(() => {
      throw new Error(SECRET);
    });
    expect(await codeOf(() => port.requestHistory())).toBe('history_failed');
  });

  it('stops the socket, drops every handler and ignores later events', async () => {
    const { port, listener, events, inputs } = await started();
    listener.stop.mockImplementation(() => {
      throw new Error(SECRET);
    });
    port.stop();
    port.stop();
    expect(listener.stop).toHaveBeenCalledOnce();
    expect(listener.eventNames()).toEqual(['error']); // a no-op sink only
    expect(() => listener.emit('error', new Error(SECRET))).not.toThrow(); // no ERR_UNHANDLED_ERROR
    listener.emit('message', {});
    expect(inputs.message).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(await codeOf(() => port.requestHistory())).toBe('stopped');
  });
});

describe('ZcaPort sendText', () => {
  it('returns the provider msgId for echo correlation', async () => {
    const { port, api } = await started();
    expect(await port.sendText('hi', 'uid-1', 'user')).toEqual({
      externalEventId: '7000000001',
      cliMsgId: null,
    });
    expect(api.sendMessage).toHaveBeenCalledWith('hi', 'uid-1', 0);
  });

  it('returns null ids when zca succeeds without a msgId', async () => {
    const { port, api } = await started();
    vi.mocked(api.sendMessage).mockResolvedValueOnce({ message: null });
    vi.mocked(api.sendMessage).mockResolvedValueOnce({ message: { msgId: '' } });
    expect(await port.sendText('hi', 'g', 'group')).toEqual({
      externalEventId: null,
      cliMsgId: null,
    });
    expect(await port.sendText('hi', 'g', 'group')).toEqual({
      externalEventId: null,
      cliMsgId: null,
    });
    expect(api.sendMessage).toHaveBeenCalledWith('hi', 'g', 1);
  });

  it('maps a send failure to send_failed without its text', async () => {
    const { port, api } = await started();
    vi.mocked(api.sendMessage).mockRejectedValueOnce(new Error(SECRET));
    expect(await codeOf(port.sendText('hi', 'uid-1', 'user'))).toBe('send_failed');
  });
});

describe('ZcaPort sendImage', () => {
  const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47);

  it('sends one attachment with its filename and answer attachment id first', async () => {
    const { port, api } = await started();
    vi.mocked(api.sendMessage).mockResolvedValueOnce({
      message: { msgId: 1 },
      attachment: [{ msgId: 9912 }],
    });
    await expect(port.sendImage(bytes, 'image/png', 'uid-1', 'user')).resolves.toEqual({
      externalEventId: '9912',
      cliMsgId: null,
    });
    expect(api.sendMessage).toHaveBeenCalledWith(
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
      'uid-1',
      0,
    );
  });

  it('falls back to message.msgId and maps SDK failures to send_failed', async () => {
    const { port, api } = await started();
    vi.mocked(api.sendMessage).mockResolvedValueOnce({ message: { msgId: 77 } });
    await expect(port.sendImage(bytes, 'image/jpeg', 'g-1', 'group')).resolves.toEqual({
      externalEventId: '77',
      cliMsgId: null,
    });
    vi.mocked(api.sendMessage).mockRejectedValueOnce(new Error(SECRET));
    expect(await codeOf(port.sendImage(bytes, 'image/webp', 'uid-1', 'user'))).toBe('send_failed');
  });

  it('refuses an unsupported format before calling the SDK', async () => {
    const { port, api } = await started();
    expect(await codeOf(port.sendImage(bytes, 'image/svg+xml' as never, 'uid-1', 'user'))).toBe(
      'unsupported',
    );
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
});

describe('ZcaPort getUserInfo (S15-09)', () => {
  it('returns the raw answer for the uid', async () => {
    const { port, api } = await started();
    const answer = { changed_profiles: { u1: { userId: 'u1', globalId: 'G1' } } };
    vi.mocked(api.getUserInfo).mockResolvedValueOnce(answer);
    expect(await port.getUserInfo('u1')).toBe(answer);
    expect(api.getUserInfo).toHaveBeenCalledWith('u1');
  });

  it('maps a failure to profile_failed without its text (it may quote the phone)', async () => {
    const { port, api } = await started();
    vi.mocked(api.getUserInfo).mockRejectedValueOnce(new Error('0912345678'));
    const err = await port.getUserInfo('u1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZcaPortError);
    expect((err as ZcaPortError).code).toBe('profile_failed');
    expect(String((err as Error).message)).not.toContain('0912345678');
  });
});

describe.each([
  {
    method: 'friendsPage',
    sdkMethod: 'getAllFriends',
    args: [200, 1],
    code: 'contacts_failed',
    run: (port: ZcaPort) => port.friendsPage(1, 200),
  },
  {
    method: 'aliasesPage',
    sdkMethod: 'getAliasList',
    args: [100, 1],
    code: 'contacts_failed',
    run: (port: ZcaPort) => port.aliasesPage(1, 100),
  },
  {
    method: 'groupIds',
    sdkMethod: 'getAllGroups',
    args: [],
    code: 'contacts_failed',
    run: (port: ZcaPort) => port.groupIds(),
  },
  {
    method: 'groupInfo',
    sdkMethod: 'getGroupInfo',
    args: [['g1', 'g2']],
    code: 'contacts_failed',
    run: (port: ZcaPort) => port.groupInfo(['g1', 'g2']),
  },
  {
    method: 'groupHistory',
    sdkMethod: 'getCloudMessage',
    args: ['g1', undefined, { isOld: false }],
    code: 'group_history_failed',
    run: (port: ZcaPort) => port.groupHistory('g1', 20),
  },
] as const)('ZcaPort $method (S15-15)', ({ sdkMethod, args, code, run }) => {
  it('requires login before calling the SDK', async () => {
    const { port, api } = setup();
    expect(await codeOf(run(port))).toBe('not_logged_in');
    expect(api[sdkMethod]).not.toHaveBeenCalled();
  });

  it('requires an open socket after login and after a close', async () => {
    const { port, listener, api } = setup();
    await port.loginSaved(CREDS);
    expect(await codeOf(run(port))).toBe('not_connected');
    port.start();
    expect(await codeOf(run(port))).toBe('not_connected');
    listener.emit('connected');
    listener.emit('closed', 1006);
    expect(await codeOf(run(port))).toBe('not_connected');
    expect(api[sdkMethod]).not.toHaveBeenCalled();
  });

  it('returns the raw answer and passes the SDK arguments in their documented order', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    const raw = { groupMsgs: [] }; // also a valid (empty) group history page
    vi.mocked(api[sdkMethod]!).mockResolvedValueOnce(raw);
    expect(await run(port)).toEqual(raw);
    expect(api[sdkMethod]).toHaveBeenCalledWith(...args);
  });

  it.each(['throw', 'reject'] as const)('discards SDK phone text on %s', async (mode) => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    vi.mocked(api[sdkMethod]!).mockImplementationOnce(() => {
      const error = new Error('fake SDK failure for 84912345678');
      if (mode === 'throw') throw error;
      return Promise.reject(error);
    });
    const error = await run(port).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ZcaPortError);
    expect(error).toMatchObject({ code, message: code });
    expect(error).not.toHaveProperty('cause');
    expect(JSON.stringify(error)).not.toContain('84912345678');
  });
});

// Invariant 5: inside the gateway only this port imports zca-js (ESLint only keeps it in the
// gateway). Every form: static, side-effect, re-export, type, dynamic import and require.
describe('zca-js import boundary inside the gateway', () => {
  const SDK = ['zca', 'js'].join('-'); // never spelled out here, so this file cannot match itself
  const IMPORT = new RegExp(
    `(\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)['"\`]${SDK}(['"\`/])`,
  );

  it.each([
    `import { Zalo } from '${SDK}';`,
    `import '${SDK}';`,
    `export * from "${SDK}";`,
    `import type { API } from '${SDK}';`,
    `const z = await import(\`${SDK}/dist/x.js\`);`,
    `const z = require('${SDK}');`,
  ])('detects %s', (line) => {
    expect(IMPORT.test(line)).toBe(true);
  });

  it('finds it only in channel/zca-port.ts (test files included)', () => {
    const src = join(import.meta.dirname, '..');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) =>
      /\.[cm]?[jt]sx?$/.test(f),
    );
    const importers = files.filter((f) => IMPORT.test(readFileSync(join(src, f), 'utf8')));
    expect(importers.map((f) => relative(src, join(src, f)))).toEqual(['channel/zca-port.ts']);
  });
});

describe('ZcaPort sticker image lookup', () => {
  const WEBP = 'https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=1&size=130';
  const PNG = 'https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=2&size=130';

  it('prefers the animated webp, then the still https image', async () => {
    const s = await started();
    vi.mocked(s.api.getStickersDetail!).mockResolvedValueOnce([
      { stickerWebpUrl: WEBP, stickerUrl: PNG },
    ]);
    expect(await s.port.getStickerImageUrl(1)).toBe(WEBP);
    vi.mocked(s.api.getStickersDetail!).mockResolvedValueOnce([
      { stickerWebpUrl: null, stickerUrl: PNG },
    ]);
    expect(await s.port.getStickerImageUrl(2)).toBe(PNG);
    expect(s.api.getStickersDetail).toHaveBeenNthCalledWith(1, 1);
  });

  it.each([
    [[]],
    [[{}]],
    [[{ stickerUrl: 'http://zalo-api.zadn.vn/x' }]],
    [[{ stickerWebpUrl: 'javascript:alert(1)', stickerUrl: 'not a url' }]],
  ])('returns null without a usable https URL for %j', async (details) => {
    const s = await started();
    vi.mocked(s.api.getStickersDetail!).mockResolvedValueOnce(
      details as { stickerWebpUrl?: unknown; stickerUrl?: unknown }[],
    );
    expect(await s.port.getStickerImageUrl(1)).toBeNull();
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'refuses an invalid sticker id %s without calling Zalo',
    async (id) => {
      const s = await started();
      expect(await s.port.getStickerImageUrl(id)).toBeNull();
      expect(s.api.getStickersDetail).not.toHaveBeenCalled();
    },
  );

  it('reports a stable code for an SDK failure or a missing method, never SDK text', async () => {
    const s = await started();
    vi.mocked(s.api.getStickersDetail!).mockRejectedValueOnce(new Error(SECRET));
    expect(await codeOf(s.port.getStickerImageUrl(1))).toBe('sticker_failed');
    const missing = await started();
    delete missing.api.getStickersDetail;
    expect(await codeOf(missing.port.getStickerImageUrl(1))).toBe('sticker_failed');
  });

  it('refuses before login or after stop', async () => {
    const s = setup();
    expect(await codeOf(s.port.getStickerImageUrl(1))).toBe('not_logged_in');
    await s.port.loginSaved(CREDS);
    s.port.stop();
    expect(await codeOf(s.port.getStickerImageUrl(1))).toBe('stopped');
  });
});

describe('QR account identity', () => {
  it.each([undefined, '', '   ', 'n'.repeat(201), 123])(
    'discards an invalid scanned name (%s)',
    async (name) => {
      const s = setup();
      const login = s.port.loginQR();
      s.qr({ type: QR_EVENT.QRCodeScanned, data: { display_name: name }, actions: null });
      s.qr({ type: QR_EVENT.GotLoginInfo, data: CREDS, actions: null });
      s.qrDone.resolve(s.api);
      await login;
      expect(s.events.find((e) => e.type === 'credentials')).toEqual({
        type: 'credentials',
        credentials: { ...CREDS, language: 'vi' },
        selfUid: 'port-self',
        displayName: null,
      });
    },
  );

  it.each(['', {}, 'throws'])('rejects an invalid own id without credentials (%s)', async (uid) => {
    const s = setup();
    // External runtime data can violate the SDK's declared string return type.
    vi.mocked(s.api.getOwnId).mockImplementation(() => {
      if (uid === 'throws') throw new Error(SECRET);
      return uid as string;
    });
    const login = s.port.loginQR();
    s.qr({ type: QR_EVENT.GotLoginInfo, data: CREDS, actions: null });
    s.qrDone.resolve(s.api);
    expect(await codeOf(login)).toBe('self_uid_invalid');
    expect(s.events).toEqual([{ type: 'error', code: 'self_uid_invalid' }]);
    expect(s.listener.start).not.toHaveBeenCalled();
    expect(s.listener.stop).toHaveBeenCalledOnce();
    expect(await codeOf(() => s.port.requestHistory())).toBe('stopped');
  });

  it('never emits credentials or reads own id on a saved login', async () => {
    const s = setup();
    await s.port.loginSaved(CREDS);
    expect(s.events).toEqual([]);
    expect(s.api.getOwnId).not.toHaveBeenCalled();
  });
});

describe('ZcaPort groupHistory paging (zca-js 2.4.0 getCloudMessage)', () => {
  it('follows lastMsgId/isOld until hasMore ends and merges the pages', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    vi.mocked(api.getCloudMessage)
      .mockResolvedValueOnce({
        groupMsgs: [{ n: 1 }, { n: 2 }],
        hasMore: 1,
        isOld: 0,
        lastMsgId: 'm2',
      })
      .mockResolvedValueOnce({ groupMsgs: [{ n: 3 }], hasMore: 0, isOld: 1, lastMsgId: 'm3' });
    expect(await port.groupHistory('g1', 200)).toEqual({
      groupMsgs: [{ n: 1 }, { n: 2 }, { n: 3 }],
    });
    expect(api.getCloudMessage).toHaveBeenNthCalledWith(1, 'g1', undefined, { isOld: false });
    expect(api.getCloudMessage).toHaveBeenNthCalledWith(2, 'g1', 'm2', { isOld: false });
  });

  it('stops at the requested count and never loops on a repeated cursor', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    const page = { groupMsgs: [{ n: 1 }, { n: 2 }], hasMore: 1, isOld: 1, lastMsgId: 'same' };
    vi.mocked(api.getCloudMessage).mockResolvedValue(page);
    const got = (await port.groupHistory('g1', 200)) as { groupMsgs: unknown[] };
    expect(got.groupMsgs).toHaveLength(4); // page 2 repeats the cursor 'same': stop
    expect(api.getCloudMessage).toHaveBeenCalledTimes(2);
    vi.mocked(api.getCloudMessage).mockClear();
    await port.groupHistory('g1', 2);
    expect(api.getCloudMessage).toHaveBeenCalledTimes(1);
  });
});

describe('ZcaPort syncMessages failures (stable code + numeric SDK code, never SDK text)', () => {
  const sdkError = (message: string, code?: number) =>
    Object.assign(new Error(message), { name: 'ZcaApiError', code: code ?? null });
  const failure = async (port: ZcaPort) =>
    port
      .syncMessages(0, async () => undefined)
      .then(
        () => null,
        (err: unknown) => err as ZcaPortError,
      );

  it('maps a refused request to sync_refused with the ack code', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    api.syncMessages = vi.fn(async () => {
      throw sdkError('Zalo refused the sync request: secret detail', 114);
    });
    const err = await failure(port);
    expect(err).toMatchObject({ code: 'sync_refused', sdkCode: 114, message: 'sync_refused' });
  });

  it('maps a libzproto/glue mismatch to sync_incompatible', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    api.syncMessages = vi.fn(async () => {
      throw sdkError(
        "Zalo's sync crypto module (libzproto) is not compatible with this version of zca-js: unknown import wbg.x",
      );
    });
    const err = await failure(port);
    expect(err).toMatchObject({ code: 'sync_incompatible', message: 'sync_incompatible' });
  });

  it('maps any other SDK failure to sync_sdk_failed, with no code when the SDK gave none', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    api.syncMessages = vi.fn(async () => {
      throw sdkError('The phone did not send the keys');
    });
    const err = await failure(port);
    expect(err).toMatchObject({ code: 'sync_sdk_failed', message: 'sync_sdk_failed' });
    expect(err?.sdkCode).toBeUndefined();
  });

  it('drops an SDK code outside the range the IPC accepts, so the failure is still reported', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    api.syncMessages = vi.fn(async () => {
      throw sdkError('The phone did not send the keys', 1_000_001);
    });
    const err = await failure(port);
    expect(err).toMatchObject({ code: 'sync_sdk_failed' });
    expect(err?.sdkCode).toBeUndefined();
  });

  it('keeps what the sync was doing when the socket dropped, never the SDK text', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    api.syncMessages = vi.fn(async () => {
      listener.emit('sync_event', { act: 'transfer_status', data: { status: 2 } });
      listener.emit('sync_event', { act: 'upload_batch', data: { msgUrl: SECRET } });
      listener.emit('closed', 1006, SECRET);
      throw sdkError('Connection closed before the response arrived (cmd 590)');
    });
    const err = await failure(port);
    expect(err?.diag).toMatchObject({
      stage: 'conversations',
      cause: 'connection_closed',
      batches: 1,
      deviceStatus: 2,
      closeCode: 1006,
    });
    expect(JSON.stringify(err?.diag)).not.toContain('SECRET');
  });

  it('hands each batch over, rests between requests and skips what is stored', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    api.syncMessages = vi.fn(async (options) => {
      await options.onBatch?.({ partitions: ['oneone/1'] });
      return { conversations: [] };
    });
    const got: unknown[] = [];
    await port.syncMessages(0, async (batch) => void got.push(batch), ['oneone/0']);
    expect(got).toEqual([{ partitions: ['oneone/1'] }, { conversations: [] }]);
    expect(api.syncMessages).toHaveBeenCalledWith(
      expect.objectContaining({ pauseMs: 20_000, skipPartitions: ['oneone/0'] }),
    );
  });

  it('maps a batch that cannot be stored to sync_ingest_failed', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    api.syncMessages = vi.fn(async (options) => {
      await options.onBatch?.({});
      return {};
    });
    const stored = port.syncMessages(0, async () => {
      throw new Error(SECRET);
    });
    await expect(stored).rejects.toMatchObject({ code: 'sync_ingest_failed' });
  });

  it('reports sync_unsupported when the SDK has no syncMessages', async () => {
    const { port, listener, api } = await started();
    listener.emit('connected');
    api.syncMessages = undefined as never;
    expect(await failure(port)).toMatchObject({ code: 'sync_unsupported' });
  });
});

describe('ZcaPort sendImage with a caption (US-CMP-26)', () => {
  const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47);

  it('passes the caption as msg of the one attachment message', async () => {
    const { port, api } = await started();
    vi.mocked(api.sendMessage).mockResolvedValueOnce({
      message: null,
      attachment: [{ msgId: 555 }],
    });
    await expect(
      port.sendImage(bytes, 'image/jpeg', 'uid-1', 'user', 'Ưu đãi tuần này'),
    ).resolves.toEqual({ externalEventId: '555', cliMsgId: null });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.sendMessage).mock.calls[0]?.[0]).toMatchObject({
      msg: 'Ưu đãi tuần này',
    });
  });
});

describe('ZcaPort send failures keep the numeric SDK code (never its text)', () => {
  const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47);
  const zaloError = (code: number | null) =>
    Object.assign(new Error(SECRET), { name: 'ZcaApiError', code });
  const failureOf = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (err: unknown) => err as ZcaPortError,
    );
  type Upload = (...args: unknown[]) => Promise<unknown>;
  const sends = {
    text: (port: ZcaPort) => port.sendText('hi', 'uid-1', 'user'),
    image: (port: ZcaPort) => port.sendImage(bytes, 'image/png', 'uid-1', 'user'),
  };
  async function failing(kind: keyof typeof sends, error: unknown) {
    const { port, api } = await started();
    vi.mocked(api.sendMessage).mockRejectedValueOnce(error);
    return failureOf(sends[kind](port));
  }

  it.each(['text', 'image'] as const)('keeps the code of a refused %s post', async (kind) => {
    const err = await failing(kind, zaloError(216));
    expect(err).toMatchObject({ code: 'send_failed', sdkCode: 216, message: 'send_failed' });
  });

  it('keeps the code of a refused upload', async () => {
    const { port, api } = await started();
    const sdk = api as unknown as { uploadAttachment: Upload };
    sdk.uploadAttachment = async () => Promise.reject(zaloError(216));
    // Like zca-js 2.2.0: the post uploads through api.uploadAttachment first.
    vi.mocked(api.sendMessage).mockImplementationOnce(async () => {
      await sdk.uploadAttachment();
      return { message: null };
    });
    const err = await failureOf(sends.image(port));
    expect(err).toMatchObject({ code: 'upload_failed', sdkCode: 216, message: 'upload_failed' });
  });

  // A DOMException has its own numeric `code` (AbortError 20, TimeoutError 23): not Zalo's answer.
  it.each([
    ['AbortError', new DOMException(SECRET, 'AbortError')],
    ['TimeoutError', new DOMException(SECRET, 'TimeoutError')],
    ['a plain Error with a code', Object.assign(new Error(SECRET), { code: 5 })],
    ['a ZcaApiError without a code', zaloError(null)],
  ])('gives no code for %s', async (_name, error) => {
    for (const kind of ['text', 'image'] as const) {
      const err = await failing(kind, error);
      expect(err?.code).toBe('send_failed');
      expect(err?.sdkCode).toBeUndefined();
    }
  });
});
