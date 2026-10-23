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
  register,
  sendTest,
  WORKER_TIMEOUT_MS,
  type DevPushEnv,
  type Registration,
} from '../lib/use-dev-push';

const publicKeyOf = () => createECDH('prime256v1').generateKeys('base64url');
const VAPID = publicKeyOf();
const OTHER_VAPID = publicKeyOf();
const HANDLE = randomBytes(32).toString('base64url');
const LATER = '2099-01-01T00:00:00.000Z';
const REGISTRATION: Registration = { handle: HANDLE, expiresAt: LATER };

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
  const env = {
    Notification,
    ready: options.ready ?? Promise.resolve({ pushManager }),
    api: createApiClient({ baseUrl: 'https://demo.spa.localhost/api', fetch: fetch as never }),
  } as unknown as DevPushEnv;
  return { env, pushManager, Notification, requests, current: () => current };
}

describe('register', () => {
  it('requests permission synchronously in the tap, before awaiting the service worker', async () => {
    let resolveReady: (value: unknown) => void = () => undefined;
    const ready = new Promise((resolve) => (resolveReady = resolve));
    const b = fakeBrowser({ ready, responses: [() => subscribed()] });

    const pending = register(b.env, VAPID); // no await yet: still inside the click handler
    expect(b.Notification.requestPermission).toHaveBeenCalledTimes(1);

    resolveReady({ pushManager: b.pushManager });
    await expect(pending).resolves.toEqual({ outcome: 'registered', registration: REGISTRATION });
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

  it('reports a server running with another key', async () => {
    const b = fakeBrowser({ responses: [() => subscribed(HANDLE, OTHER_VAPID)] });
    await expect(register(b.env, VAPID)).resolves.toEqual({ outcome: 'key_mismatch' });
  });

  it('maps the API problems and network failures', async () => {
    const off = fakeBrowser({ responses: [() => problem(503, 'PUSH_NOT_CONFIGURED')] });
    await expect(register(off.env, VAPID)).resolves.toEqual({ outcome: 'not_configured' });
    const down = fakeBrowser({ responses: [] });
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
  it('sends the handle only and keeps the registration', async () => {
    const b = fakeBrowser({ responses: [() => json({ status: 'accepted' })] });
    await expect(sendTest(b.env, REGISTRATION)).resolves.toEqual({
      outcome: 'sent',
      registration: REGISTRATION,
    });
    expect(b.requests).toEqual([
      { url: 'https://demo.spa.localhost/api/dev/push/test', body: { handle: HANDLE } },
    ]);
  });

  it.each([
    [429, 'PUSH_TEST_COOLDOWN', 'cooldown'],
    [502, 'PUSH_AUTH_REJECTED', 'auth_rejected'],
    [502, 'PUSH_DELIVERY_FAILED', 'failed'],
  ])('keeps the registration on %i %s', async (status, code, outcome) => {
    const b = fakeBrowser({ responses: [() => problem(status, code)] });
    await expect(sendTest(b.env, REGISTRATION)).resolves.toEqual({
      outcome,
      registration: REGISTRATION,
    });
  });

  it('drops the registration and the dead browser subscription on 410', async () => {
    const existing = fakeSubscription(VAPID);
    const b = fakeBrowser({
      existing,
      responses: [() => problem(410, 'PUSH_SUBSCRIPTION_EXPIRED')],
    });
    await expect(sendTest(b.env, REGISTRATION)).resolves.toEqual({ outcome: 'expired' });
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('does not call the API for a registration past its expiry', async () => {
    const b = fakeBrowser({});
    const result = await sendTest(b.env, { handle: HANDLE, expiresAt: '2000-01-01T00:00:00Z' });
    expect(result).toEqual({ outcome: 'registration_lost' });
    expect(b.requests).toHaveLength(0);
  });

  it('recovers from an API restart by re-registering the same browser subscription', async () => {
    const b = fakeBrowser({
      responses: [
        () => subscribed(),
        () => problem(404, 'PUSH_REGISTRATION_NOT_FOUND'), // the API forgot it on restart
        () => subscribed('n'.repeat(43)),
        () => json({ status: 'accepted' }),
      ],
    });
    const first = await register(b.env, VAPID);
    const lost = await sendTest(b.env, first.registration!);
    expect(lost).toEqual({ outcome: 'registration_lost' });
    const again = await register(b.env, VAPID);
    expect(again).toMatchObject({ outcome: 'reused', registration: { handle: 'n'.repeat(43) } });
    await expect(sendTest(b.env, again.registration!)).resolves.toMatchObject({ outcome: 'sent' });
    expect(b.pushManager.subscribe).toHaveBeenCalledTimes(1); // no duplicate subscription
    expect(b.current()!.unsubscribe).not.toHaveBeenCalled();
  });
});
