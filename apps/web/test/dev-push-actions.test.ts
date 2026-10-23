// S0-11f: platform detection and the /push-check actions. Every browser object (Notification,
// PushManager, the service worker) and the API (fetch behind the generated client) is faked:
// nothing reaches a push service.
import { createECDH, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../lib/api/client';
import {
  applicationServerKey,
  detectPushSupport,
  sameKey,
  vapidPublicKeyFrom,
  type PushSupportEnv,
} from '../lib/push-support';
import {
  perform,
  register,
  sendTest,
  WORKER_TIMEOUT_MS,
  type BrowserWindow,
  type DevPushEnv,
  type DevPushState,
  type Registration,
} from '../lib/use-dev-push';

const publicKeyOf = () => createECDH('prime256v1').generateKeys('base64url');
const VAPID = publicKeyOf();
const OTHER_VAPID = publicKeyOf();
const HANDLE = randomBytes(32).toString('base64url');
const LATER = '2099-01-01T00:00:00.000Z';

afterEach(() => {
  vi.useRealTimers();
});
// --- platform detection ----------------------------------------------------------------------

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15';
const IPAD_AS_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140 Mobile';

function browser(overrides: Partial<PushSupportEnv> = {}, nav: object = {}): PushSupportEnv {
  return {
    isSecureContext: true,
    matchMedia: () => ({ matches: false }),
    PushManager: class {},
    Notification: { permission: 'default' },
    ...overrides,
    navigator: { userAgent: ANDROID, serviceWorker: {}, ...nav },
  };
}

describe('detectPushSupport', () => {
  it('asks iOS Safari to install first, before noticing the missing push APIs', () => {
    const safari = browser(
      { PushManager: undefined, Notification: undefined },
      { userAgent: IPHONE, serviceWorker: undefined },
    );
    expect(detectPushSupport(safari)).toEqual({ ok: false, reason: 'ios_needs_install' });
    // Even an insecure page: installing is the first thing an iPhone user has to do.
    expect(detectPushSupport({ ...safari, isSecureContext: false }).ok).toBe(false);
    expect(detectPushSupport({ ...safari, isSecureContext: false })).toMatchObject({
      reason: 'ios_needs_install',
    });
  });

  it('recognises an iPad that reports a desktop Mac user agent by its touch points', () => {
    const ipad = browser({}, { userAgent: IPAD_AS_MAC, platform: 'MacIntel', maxTouchPoints: 5 });
    expect(detectPushSupport(ipad)).toEqual({ ok: false, reason: 'ios_needs_install' });
    const mac = browser({}, { userAgent: IPAD_AS_MAC, platform: 'MacIntel', maxTouchPoints: 0 });
    expect(detectPushSupport(mac)).toEqual({ ok: true });
  });

  it('accepts an installed iOS app, by display mode or navigator.standalone', () => {
    const byMedia = browser({ matchMedia: () => ({ matches: true }) }, { userAgent: IPHONE });
    expect(detectPushSupport(byMedia)).toEqual({ ok: true });
    const byFlag = browser({}, { userAgent: IPHONE, standalone: true });
    expect(detectPushSupport(byFlag)).toEqual({ ok: true });
  });

  it.each([
    ['insecure', browser({ isSecureContext: false })],
    ['unsupported', browser({ PushManager: undefined })],
    ['unsupported', browser({ Notification: undefined })],
    ['unsupported', browser({}, { serviceWorker: undefined })],
    ['denied', browser({ Notification: { permission: 'denied' } })],
  ])('reports %s', (reason, env) => {
    expect(detectPushSupport(env)).toEqual({ ok: false, reason });
  });

  it('is ok on a secure page with the push APIs, whatever the permission so far', () => {
    expect(detectPushSupport(browser())).toEqual({ ok: true });
    expect(detectPushSupport(browser({ Notification: { permission: 'granted' } }))).toEqual({
      ok: true,
    });
  });
});

describe('VAPID public key', () => {
  it('passes only a well-formed public key from the server environment', () => {
    expect(vapidPublicKeyFrom({ PUSH_VAPID_PUBLIC_KEY: ` ${VAPID} ` })).toBe(VAPID);
    expect(vapidPublicKeyFrom({})).toBeUndefined();
    expect(vapidPublicKeyFrom({ PUSH_VAPID_PUBLIC_KEY: '' })).toBeUndefined();
    expect(vapidPublicKeyFrom({ PUSH_VAPID_PUBLIC_KEY: 'not-a-key' })).toBeUndefined();
    const compressed = Buffer.alloc(65, 2).toString('base64url');
    expect(vapidPublicKeyFrom({ PUSH_VAPID_PUBLIC_KEY: compressed })).toBeUndefined();
    // The API accepts only the canonical unpadded form (parsePushConfig): so does the page.
    expect(vapidPublicKeyFrom({ PUSH_VAPID_PUBLIC_KEY: `${VAPID}=` })).toBeUndefined();
  });

  it('compares a subscription key byte for byte', () => {
    const key = applicationServerKey(VAPID)!;
    expect(key).toHaveLength(65);
    expect(sameKey(key.slice().buffer, key)).toBe(true);
    expect(sameKey(applicationServerKey(OTHER_VAPID)!.buffer, key)).toBe(false);
    expect(sameKey(null, key)).toBe(false);
  });
});

// --- register / sendTest -------------------------------------------------------------------------

function fakeSubscription(key: string) {
  const json = {
    endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(8).toString('hex')}`,
    expirationTime: null,
    keys: { p256dh: publicKeyOf(), auth: randomBytes(16).toString('base64url') },
  };
  return {
    endpoint: json.endpoint,
    options: { applicationServerKey: applicationServerKey(key)!.buffer, userVisibleOnly: true },
    toJSON: () => json,
    unsubscribe: vi.fn(async () => true),
  };
}
type FakeSubscription = ReturnType<typeof fakeSubscription>;

const json = (body: unknown, status = 200, type = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': type } });
const problem = (status: number, code: string) =>
  json(
    { type: 'about:blank', title: 'x', status, code, instance: '/dev/push/test', requestId: 'r' },
    status,
    'application/problem+json',
  );
const subscribed = (handle = HANDLE, vapidPublicKey = VAPID) =>
  json({ handle, expiresAt: LATER, vapidPublicKey });
const accepted = () => json({ status: 'accepted' });

function fakeBrowser(options: {
  permission?: NotificationPermission;
  answer?: NotificationPermission;
  existing?: FakeSubscription | null;
  responses?: Array<() => Response>;
  ready?: Promise<unknown>;
}) {
  let current: FakeSubscription | null = options.existing ?? null;
  const pushManager = {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async () => (current = fakeSubscription(VAPID))),
  };
  const requests: Array<{ url: string; body: unknown }> = [];
  const responses = [...(options.responses ?? [])];
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const request = input as Request;
    requests.push({ url: request.url, body: await request.json() });
    const next = responses.shift();
    if (!next) throw new TypeError('network down');
    return next();
  });
  const Notification = {
    permission: options.permission ?? 'default',
    requestPermission: vi.fn(async () => options.answer ?? 'granted'),
  };
  const ready = options.ready ?? Promise.resolve({ pushManager });
  const api = () =>
    createApiClient({ baseUrl: 'https://demo.spa.localhost/api', fetch: fetch as never });
  const env = { Notification, ready, api: api() } as unknown as DevPushEnv;
  /** A window for perform(): secure, push-capable, this Notification and service worker. */
  const win = {
    isSecureContext: true,
    PushManager: class {},
    Notification,
    navigator: { userAgent: ANDROID, serviceWorker: { ready } },
  } as unknown as BrowserWindow;
  const regOf = (handle = HANDLE): Registration => ({
    handle,
    expiresAt: LATER,
    endpoint: current!.endpoint,
  });
  return { env, win, api, pushManager, Notification, requests, current: () => current, regOf };
}

describe('register', () => {
  it('requests permission synchronously in the tap, before awaiting the service worker', async () => {
    let resolveReady: (value: unknown) => void = () => undefined;
    const ready = new Promise((resolve) => (resolveReady = resolve));
    const b = fakeBrowser({ ready, responses: [() => subscribed()] });

    const pending = register(b.env, VAPID); // no await yet: still inside the click handler
    expect(b.Notification.requestPermission).toHaveBeenCalledTimes(1);

    resolveReady({ pushManager: b.pushManager });
    const result = await pending;
    expect(result).toEqual({ outcome: 'registered', registration: b.regOf() });
    expect(b.pushManager.subscribe).toHaveBeenCalledTimes(1);
    const [options] = b.pushManager.subscribe.mock.calls[0] as unknown as [
      PushSubscriptionOptionsInit,
    ];
    expect(options.userVisibleOnly).toBe(true);
    expect(options.applicationServerKey).toEqual(applicationServerKey(VAPID));
    expect(b.requests).toEqual([
      {
        url: 'https://demo.spa.localhost/api/dev/push/subscribe',
        body: { subscription: b.current()!.toJSON() },
      },
    ]);
  });

  it.each([
    ['denied', 'permission_denied'],
    ['default', 'permission_dismissed'],
  ] as const)('stops when the prompt answers %s', async (answer, outcome) => {
    const b = fakeBrowser({ answer });
    await expect(register(b.env, VAPID)).resolves.toEqual({ outcome });
    expect(b.pushManager.subscribe).not.toHaveBeenCalled();
    expect(b.requests).toHaveLength(0);
  });

  it('does not prompt again once granted, and reuses a subscription made with this key', async () => {
    const existing = fakeSubscription(VAPID);
    const b = fakeBrowser({ permission: 'granted', existing, responses: [() => subscribed()] });
    await expect(register(b.env, VAPID)).resolves.toMatchObject({ outcome: 'reused' });
    expect(b.Notification.requestPermission).not.toHaveBeenCalled();
    expect(b.pushManager.subscribe).not.toHaveBeenCalled();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });

  it('replaces a subscription made with another VAPID key', async () => {
    const stale = fakeSubscription(OTHER_VAPID);
    const b = fakeBrowser({
      permission: 'granted',
      existing: stale,
      responses: [() => subscribed()],
    });
    await expect(register(b.env, VAPID)).resolves.toMatchObject({ outcome: 'registered' });
    expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
    expect(b.pushManager.subscribe).toHaveBeenCalledTimes(1);
  });

  it('compares the server key by bytes: another key is a mismatch', async () => {
    const b = fakeBrowser({ responses: [() => subscribed(HANDLE, OTHER_VAPID)] });
    await expect(register(b.env, VAPID)).resolves.toEqual({
      outcome: 'key_mismatch',
      registration: null,
    });
  });

  it.each([
    ['an empty body', {}],
    ['a missing handle', { expiresAt: LATER, vapidPublicKey: VAPID }],
    ['a malformed handle', { handle: 'short', expiresAt: LATER, vapidPublicKey: VAPID }],
    ['a padded key', { handle: HANDLE, expiresAt: LATER, vapidPublicKey: `${VAPID}=` }],
  ])('treats a 2xx with %s as a failure, not a registration', async (_case, body) => {
    const b = fakeBrowser({ responses: [() => json(body)] });
    await expect(register(b.env, VAPID)).resolves.toEqual({
      outcome: 'failed',
      registration: null,
    });
  });

  it('drops the previous handle on an API problem, keeps it when the API never answered', async () => {
    const off = fakeBrowser({ responses: [() => problem(503, 'PUSH_NOT_CONFIGURED')] });
    await expect(register(off.env, VAPID)).resolves.toEqual({
      outcome: 'not_configured',
      registration: null,
    });
    const down = fakeBrowser({ responses: [] }); // network failure: no registration field
    await expect(register(down.env, VAPID)).resolves.toEqual({ outcome: 'failed' });
  });

  it('gives up when the service worker never becomes ready', async () => {
    vi.useFakeTimers();
    const b = fakeBrowser({ ready: new Promise(() => undefined) });
    const pending = register(b.env, VAPID);
    await vi.advanceTimersByTimeAsync(WORKER_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ outcome: 'no_worker' });
  });

  it('refuses a malformed page key without subscribing', async () => {
    const b = fakeBrowser({});
    await expect(register(b.env, 'bad')).resolves.toEqual({ outcome: 'not_configured' });
    expect(b.pushManager.subscribe).not.toHaveBeenCalled();
  });
});

describe('sendTest', () => {
  const registration: Registration = { handle: HANDLE, expiresAt: LATER, endpoint: 'https://x' };

  it('sends the handle only; the registration stays', async () => {
    const b = fakeBrowser({ responses: [accepted] });
    await expect(sendTest(b.env, registration)).resolves.toEqual({ outcome: 'sent' });
    expect(b.requests).toEqual([
      { url: 'https://demo.spa.localhost/api/dev/push/test', body: { handle: HANDLE } },
    ]);
  });

  it('leaves expiry to the server, whatever the device clock says', async () => {
    const b = fakeBrowser({ responses: [accepted] });
    const past = { ...registration, expiresAt: '2000-01-01T00:00:00.000Z' }; // clock far ahead
    await expect(sendTest(b.env, past)).resolves.toEqual({ outcome: 'sent' });
    expect(b.requests).toHaveLength(1);
  });

  it('refuses a 2xx that is not the contract', async () => {
    const b = fakeBrowser({ responses: [() => json({ status: 'queued' })] });
    await expect(sendTest(b.env, registration)).resolves.toEqual({ outcome: 'failed' });
  });

  it.each([
    [429, 'PUSH_TEST_COOLDOWN', 'cooldown'],
    [502, 'PUSH_AUTH_REJECTED', 'auth_rejected'],
    [502, 'PUSH_DELIVERY_FAILED', 'failed'],
  ])('keeps the registration on %i %s', async (status, code, outcome) => {
    const b = fakeBrowser({ responses: [() => problem(status, code)] });
    await expect(sendTest(b.env, registration)).resolves.toEqual({ outcome });
  });

  it('on 410 drops the registration and the browser subscription it was made from', async () => {
    const existing = fakeSubscription(VAPID);
    const b = fakeBrowser({
      existing,
      responses: [() => problem(410, 'PUSH_SUBSCRIPTION_EXPIRED')],
    });
    await expect(sendTest(b.env, b.regOf())).resolves.toEqual({
      outcome: 'expired',
      registration: null,
    });
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('on 410 never removes a newer browser subscription', async () => {
    const newer = fakeSubscription(VAPID);
    const b = fakeBrowser({
      existing: newer,
      responses: [() => problem(410, 'PUSH_SUBSCRIPTION_EXPIRED')],
    });
    await expect(sendTest(b.env, registration)).resolves.toMatchObject({ outcome: 'expired' });
    expect(newer.unsubscribe).not.toHaveBeenCalled();
  });

  it('recovers from an API restart by re-registering the same browser subscription', async () => {
    const b = fakeBrowser({
      responses: [
        () => subscribed(),
        () => problem(404, 'PUSH_REGISTRATION_NOT_FOUND'), // the API forgot it on restart
        () => subscribed('n'.repeat(43)),
        accepted,
      ],
    });
    const first = await register(b.env, VAPID);
    const lost = await sendTest(b.env, first.registration!);
    expect(lost).toEqual({ outcome: 'registration_lost', registration: null });
    const again = await register(b.env, VAPID);
    expect(again).toMatchObject({ outcome: 'reused', registration: { handle: 'n'.repeat(43) } });
    await expect(sendTest(b.env, again.registration!)).resolves.toEqual({ outcome: 'sent' });
    expect(b.pushManager.subscribe).toHaveBeenCalledTimes(1); // no duplicate subscription
    expect(b.current()!.unsubscribe).not.toHaveBeenCalled();
  });
});

// --- perform (what useDevPush runs on a tap) ------------------------------------------------------

describe('perform', () => {
  const idle: DevPushState = { support: { ok: true }, existing: false };
  /** perform()'s update applied to `state`, as React applies it to the latest state. */
  const after = async (
    win: BrowserWindow,
    state: DevPushState,
    action: Parameters<typeof perform>[1],
    options?: Parameters<typeof perform>[2],
  ) => (await perform(win, action, options))(state);

  it('reports unsupported without running the action when there is no service worker', async () => {
    const b = fakeBrowser({});
    const action = vi.fn();
    const win = { ...b.win, navigator: { userAgent: ANDROID } } as BrowserWindow;
    const state = await after(win, { ...idle, pending: 'register', outcome: 'sent' }, action);
    expect(state).toEqual({ support: { ok: false, reason: 'unsupported' }, existing: false });
    expect(action).not.toHaveBeenCalled();
  });

  it('keeps iOS Safari on "install first" when Notification is missing', async () => {
    const b = fakeBrowser({});
    const safari = {
      ...b.win,
      Notification: undefined,
      PushManager: undefined,
      navigator: { userAgent: IPHONE, serviceWorker: { ready: b.env.ready } },
    } as unknown as BrowserWindow;
    const state = await after(safari, idle, vi.fn());
    expect(state.support).toEqual({ ok: false, reason: 'ios_needs_install' });
  });

  it('settles (so the lock is released) when building the API client throws', async () => {
    const b = fakeBrowser({});
    const api = () => {
      throw new Error('no window');
    };
    const state = await after(b.win, { ...idle, pending: 'test' }, vi.fn(), { api });
    expect(state).toEqual({ ...idle, pending: undefined, outcome: 'failed' });
  });

  it('settles when the action itself throws synchronously', async () => {
    const b = fakeBrowser({});
    const action = () => {
      throw new Error('boom');
    };
    const state = await after(b.win, idle, action, { api: b.api });
    expect(state.outcome).toBe('failed');
  });

  it('keeps a still-valid registration when the API was never reached', async () => {
    const previous = { ...idle, existing: true, registration: b0() };
    const b = fakeBrowser({ permission: 'granted', existing: fakeSubscription(VAPID) });
    const state = await after(b.win, previous, (env) => register(env, VAPID), { api: b.api });
    expect(state).toMatchObject({ outcome: 'failed', registration: previous.registration });
  });

  it('drops the registration when the server says it is gone', async () => {
    const previous = { ...idle, existing: true, registration: b0() };
    const b = fakeBrowser({ responses: [() => problem(404, 'PUSH_REGISTRATION_NOT_FOUND')] });
    const state = await after(b.win, previous, (env) => sendTest(env, b0()), { api: b.api });
    expect(state).toMatchObject({ outcome: 'registration_lost', registration: undefined });
  });

  it('reads `existing` from the browser, also after the API refused the registration', async () => {
    const b = fakeBrowser({ responses: [() => problem(503, 'PUSH_NOT_CONFIGURED')] });
    const state = await after(b.win, idle, (env) => register(env, VAPID), { api: b.api });
    expect(state).toMatchObject({ outcome: 'not_configured', existing: true });
    expect(b.current()).not.toBeNull(); // subscribed in the browser before the API answered
  });

  it('merges onto the latest state: an `existing` learnt meanwhile survives', async () => {
    const b = fakeBrowser({});
    const notReady = { ...b.win, navigator: { ...b.win.navigator } } as BrowserWindow;
    const update = await perform(notReady, async () => ({ outcome: 'no_worker' }), {
      ready: new Promise(() => undefined), // the worker never answers: `existing` is unknown
      api: b.api,
    });
    const latest = { ...idle, existing: true, pending: 'register' as const }; // set by the mount effect
    expect(update(latest)).toMatchObject({ existing: true, outcome: 'no_worker' });
    expect(update(latest).pending).toBeUndefined();
  });

  it('starts the action synchronously, so the permission prompt stays in the tap', () => {
    const b = fakeBrowser({});
    void perform(b.win, (env) => register(env, VAPID), { api: b.api });
    expect(b.Notification.requestPermission).toHaveBeenCalledTimes(1);
  });
});

describe('register when the VAPID key changed', () => {
  it('drops the old registration when the POST fails after its subscription was replaced', async () => {
    const stale = fakeSubscription(OTHER_VAPID);
    const b = fakeBrowser({ permission: 'granted', existing: stale, responses: [] }); // network down
    await expect(register(b.env, VAPID)).resolves.toEqual({
      outcome: 'failed',
      registration: null,
    });
    expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('drops the old registration when the replacement subscription is not the contract', async () => {
    const stale = fakeSubscription(OTHER_VAPID);
    const b = fakeBrowser({
      permission: 'granted',
      existing: stale,
      responses: [() => subscribed()],
    });
    const broken = fakeSubscription(VAPID);
    vi.spyOn(broken, 'toJSON').mockReturnValue({
      ...broken.toJSON(),
      endpoint: 'https://evil.test/x',
    });
    b.pushManager.subscribe.mockResolvedValueOnce(broken);
    await expect(register(b.env, VAPID)).resolves.toEqual({
      outcome: 'failed',
      registration: null,
    });
    expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
    expect(b.requests).toHaveLength(0);
    // Without a replaced subscription, the same refusal keeps the previous registration.
    const same = fakeBrowser({ permission: 'granted', existing: broken });
    await expect(register(same.env, VAPID)).resolves.toEqual({ outcome: 'failed' });
  });

  it('reports a refused unsubscribe instead of subscribing over it', async () => {
    const stale = fakeSubscription(OTHER_VAPID);
    stale.unsubscribe.mockResolvedValue(false);
    const b = fakeBrowser({
      permission: 'granted',
      existing: stale,
      responses: [() => subscribed()],
    });
    await expect(register(b.env, VAPID)).resolves.toEqual({ outcome: 'unsubscribe_failed' });
    expect(b.pushManager.subscribe).not.toHaveBeenCalled();
    expect(b.requests).toHaveLength(0);
  });
});

/** A registration from an earlier tap. */
function b0(): Registration {
  return { handle: 'p'.repeat(43), expiresAt: LATER, endpoint: 'https://fcm.googleapis.com/x' };
}
