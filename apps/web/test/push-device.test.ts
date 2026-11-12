// S3-19c (US-PUSH-02, -08, -09; brainstorm §3.4; invariants 7, 10): enabling push on this device,
// removing a device, the test notification and the browser-side unsubscribe. Notification, the
// service worker and PushManager are fakes and the API is a scripted fetch (mockApi): no push
// service and no real pushManager.subscribe.
import { createECDH, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../lib/api/client';
import { applicationServerKey } from '../lib/push-support';
import {
  enablePush,
  removeDevice,
  sendTestPush,
  unsubscribeBrowser,
  WORKER_TIMEOUT_MS,
  type PushEnv,
  type PushWorker,
} from '../lib/push/device';
import { json, mockApi, problem, uid, type Call } from './helpers/api-harness';

const publicKeyOf = () => createECDH('prime256v1').generateKeys('base64url');
const VAPID = publicKeyOf();
const OTHER_VAPID = publicKeyOf();

const device = (current = true) => ({
  id: uid(7),
  platform: 'android',
  deviceLabel: 'Chrome trên Android',
  createdAt: '2026-11-01T00:00:00.000Z',
  lastSuccessAt: null,
  current,
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fakeSubscription(key: string, events: string[] = []) {
  const json = {
    endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(8).toString('hex')}`,
    expirationTime: null,
    keys: { p256dh: publicKeyOf(), auth: randomBytes(16).toString('base64url') },
  };
  return {
    endpoint: json.endpoint,
    options: { applicationServerKey: applicationServerKey(key)!.buffer, userVisibleOnly: true },
    toJSON: () => json,
    unsubscribe: vi.fn(async () => {
      events.push('unsubscribe');
      return true;
    }),
  };
}
type FakeSubscription = ReturnType<typeof fakeSubscription>;

/** A browser and an API. `events` records the order of browser and API calls. */
function fakeBrowser(
  options: {
    permission?: NotificationPermission;
    answer?: NotificationPermission;
    existing?: FakeSubscription | null;
    ready?: Promise<PushWorker>;
    routes?: (call: Call) => Response | undefined;
  } = {},
) {
  const events: string[] = [];
  let current: FakeSubscription | null = options.existing ?? null;
  const pushManager = {
    getSubscription: vi.fn(async () => {
      events.push('getSubscription');
      return current;
    }),
    subscribe: vi.fn(async () => {
      events.push('subscribe');
      return (current = fakeSubscription(VAPID, events));
    }),
  };
  const calls = mockApi((call) => {
    events.push(`${call.method} ${call.path}`);
    return options.routes ? options.routes(call) : json(device()); // undefined: 204
  });
  const Notification = {
    permission: options.permission ?? 'default',
    requestPermission: vi.fn(async () => {
      events.push('requestPermission');
      return options.answer ?? 'granted';
    }),
  };
  const ready =
    options.ready ?? (Promise.resolve({ pushManager }) as unknown as Promise<PushWorker>);
  const api = createApiClient({ baseUrl: 'https://demo.spa.localhost/api' });
  const env = { Notification, ready, api } as unknown as PushEnv;
  return { env, events, calls, pushManager, Notification, current: () => current };
}

describe('enablePush', () => {
  it('asks for permission in the tap, before the first wait for the worker', async () => {
    let resolveReady: (worker: unknown) => void = () => undefined;
    const ready = new Promise<PushWorker>((resolve) => (resolveReady = resolve as never));
    const b = fakeBrowser({ ready });
    const readyThen = ready.then.bind(ready);
    ready.then = ((...args: Parameters<typeof ready.then>) => {
      b.events.push('ready');
      return readyThen(...args);
    }) as typeof ready.then;

    const pending = enablePush(b.env, VAPID); // not awaited: still in the click handler
    expect(b.Notification.requestPermission).toHaveBeenCalledTimes(1);
    resolveReady({ pushManager: b.pushManager });
    const result = await pending;

    expect(result.outcome).toBe('enabled');
    expect(b.events.indexOf('requestPermission')).toBe(0);
    expect(b.events.indexOf('ready')).toBeGreaterThan(0);
  });

  it('does not ask again once granted', async () => {
    const b = fakeBrowser({ permission: 'granted' });
    await expect(enablePush(b.env, VAPID)).resolves.toMatchObject({ outcome: 'enabled' });
    expect(b.Notification.requestPermission).not.toHaveBeenCalled();
  });

  it.each([
    ['denied', 'permission_denied'],
    ['default', 'permission_dismissed'],
  ] as const)('stops when the prompt answers %s', async (answer, outcome) => {
    const b = fakeBrowser({ answer });
    await expect(enablePush(b.env, VAPID)).resolves.toEqual({ outcome });
    expect(b.pushManager.subscribe).not.toHaveBeenCalled();
    expect(b.calls).toHaveLength(0);
  });

  it('posts { subscription: { endpoint, expirationTime, keys } }, returns the device', async () => {
    const b = fakeBrowser({ permission: 'granted' });
    const result = await enablePush(b.env, VAPID);
    expect(result).toEqual({ outcome: 'enabled', device: device() });
    const [options] = b.pushManager.subscribe.mock.calls[0] as unknown as [
      PushSubscriptionOptionsInit,
    ];
    expect(options).toEqual({
      userVisibleOnly: true,
      applicationServerKey: applicationServerKey(VAPID),
    });
    expect(b.calls).toEqual([
      {
        method: 'POST',
        path: '/push/subscriptions',
        search: '',
        body: { subscription: b.current()!.toJSON() },
      },
    ]);
    expect(Object.keys(b.calls[0]!.body.subscription as object).sort()).toEqual([
      'endpoint',
      'expirationTime',
      'keys',
    ]);
    // The endpoint and keys stay inside: the result carries only the API's device.
    expect(JSON.stringify(result)).not.toContain(b.current()!.endpoint);
  });

  it('reuses a subscription made with this key and posts it, no new subscribe', async () => {
    const existing = fakeSubscription(VAPID);
    const b = fakeBrowser({ permission: 'granted', existing });
    await expect(enablePush(b.env, VAPID)).resolves.toMatchObject({ outcome: 'enabled' });
    expect(b.pushManager.subscribe).not.toHaveBeenCalled();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(b.calls[0]!.body).toEqual({ subscription: existing.toJSON() });
  });

  it('unsubscribes a subscription made with another key, then subscribes', async () => {
    const stale = fakeSubscription(OTHER_VAPID);
    const b = fakeBrowser({ permission: 'granted', existing: stale });
    await expect(enablePush(b.env, VAPID)).resolves.toMatchObject({ outcome: 'enabled' });
    expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
    expect(b.pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(stale.unsubscribe.mock.invocationCallOrder[0]!).toBeLessThan(
      b.pushManager.subscribe.mock.invocationCallOrder[0]!,
    );
  });

  it('reports unsubscribe_failed when the old subscription will not go', async () => {
    const stale = fakeSubscription(OTHER_VAPID);
    stale.unsubscribe.mockResolvedValue(false);
    const b = fakeBrowser({ permission: 'granted', existing: stale });
    await expect(enablePush(b.env, VAPID)).resolves.toEqual({ outcome: 'unsubscribe_failed' });
    expect(b.pushManager.subscribe).not.toHaveBeenCalled();
    expect(b.calls).toHaveLength(0);
  });

  it('refuses a key of the wrong length without subscribing', async () => {
    const b = fakeBrowser({ permission: 'granted' });
    await expect(enablePush(b.env, VAPID.slice(0, 40))).resolves.toEqual({
      outcome: 'not_configured',
    });
    expect(b.pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('gives up when the service worker is not ready within 10 s', async () => {
    vi.useFakeTimers();
    const b = fakeBrowser({ permission: 'granted', ready: new Promise(() => undefined) });
    const pending = enablePush(b.env, VAPID);
    await vi.advanceTimersByTimeAsync(WORKER_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ outcome: 'no_worker' });
    expect(WORKER_TIMEOUT_MS).toBe(10_000);
  });

  it.each([
    ['400 PUSH_SUBSCRIPTION_INVALID', () => problem(400, 'PUSH_SUBSCRIPTION_INVALID'), 'invalid'],
    ['409 CONFLICT', () => problem(409, 'CONFLICT'), 'failed'],
    ['500', () => problem(500, 'INTERNAL'), 'failed'],
    ['a body that is not a device', () => json({ id: 'x' }), 'failed'],
  ])('maps %s to %s, with no device', async (_case, response, outcome) => {
    const b = fakeBrowser({ permission: 'granted', routes: response });
    await expect(enablePush(b.env, VAPID)).resolves.toEqual({ outcome });
  });
});

describe('removeDevice', () => {
  it.each([
    ['204', () => undefined],
    ['404', () => problem(404, 'NOT_FOUND')],
  ])('treats %s as removed', async (_case, response) => {
    const b = fakeBrowser({ routes: response });
    await expect(removeDevice(b.env, { id: uid(7), current: false })).resolves.toBe('removed');
    expect(b.calls).toMatchObject([{ method: 'DELETE', path: `/push/subscriptions/${uid(7)}` }]);
  });

  it('unsubscribes this browser after the DELETE when it is the current device', async () => {
    const existing = fakeSubscription(VAPID);
    const b = fakeBrowser({ existing, routes: () => undefined });
    existing.unsubscribe.mockImplementation(async () => {
      b.events.push('unsubscribe');
      return true;
    });
    await expect(removeDevice(b.env, { id: uid(7), current: true })).resolves.toBe('removed');
    expect(b.events).toEqual([
      `DELETE /push/subscriptions/${uid(7)}`,
      'getSubscription',
      'unsubscribe',
    ]);
  });

  it('leaves the browser alone for another device', async () => {
    const existing = fakeSubscription(VAPID);
    const b = fakeBrowser({ existing, routes: () => undefined });
    await removeDevice(b.env, { id: uid(7), current: false });
    expect(b.pushManager.getSubscription).not.toHaveBeenCalled();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });

  it('reports failed on 500 and keeps the browser subscription', async () => {
    const existing = fakeSubscription(VAPID);
    const b = fakeBrowser({ existing, routes: () => problem(500, 'INTERNAL') });
    await expect(removeDevice(b.env, { id: uid(7), current: true })).resolves.toBe('failed');
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });
});

describe('sendTestPush', () => {
  it.each([
    ['200', () => json({ status: 'accepted' }), { outcome: 'sent', retryAfterS: 30 }],
    [
      '429 with Retry-After 17',
      () => problem(429, 'PUSH_TEST_COOLDOWN', { 'Retry-After': '17' }),
      { outcome: 'cooldown', retryAfterS: 17 },
    ],
    [
      '429 without Retry-After',
      () => problem(429, 'PUSH_TEST_COOLDOWN'),
      { outcome: 'cooldown', retryAfterS: 30 },
    ],
    ['410', () => problem(410, 'PUSH_SUBSCRIPTION_EXPIRED'), { outcome: 'expired' }],
    ['404', () => problem(404, 'NOT_FOUND'), { outcome: 'gone' }],
    [
      '503 not configured',
      () => problem(503, 'PUSH_NOT_CONFIGURED'),
      { outcome: 'not_configured' },
    ],
    [
      '503 cooldown store down',
      () => problem(503, 'PUSH_TEST_UNAVAILABLE'),
      { outcome: 'unavailable' },
    ],
    ['502', () => problem(502, 'PUSH_DELIVERY_FAILED'), { outcome: 'delivery_failed' }],
    ['500', () => problem(500, 'INTERNAL'), { outcome: 'failed' }],
  ])('maps %s', async (_case, response, expected) => {
    const b = fakeBrowser({ routes: response });
    await expect(sendTestPush(b.env, { id: uid(7), current: false })).resolves.toEqual(expected);
    expect(b.calls).toEqual([
      { method: 'POST', path: '/push/test', search: '', body: { subscriptionId: uid(7) } },
    ]);
  });

  it('on 410 unsubscribes this browser when it is the current device', async () => {
    const existing = fakeSubscription(VAPID);
    const b = fakeBrowser({ existing, routes: () => problem(410, 'PUSH_SUBSCRIPTION_EXPIRED') });
    await expect(sendTestPush(b.env, { id: uid(7), current: true })).resolves.toEqual({
      outcome: 'expired',
    });
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('on 410 leaves the browser alone for another device', async () => {
    const existing = fakeSubscription(VAPID);
    const b = fakeBrowser({ existing, routes: () => problem(410, 'PUSH_SUBSCRIPTION_EXPIRED') });
    await sendTestPush(b.env, { id: uid(7), current: false });
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });
});

describe('unsubscribeBrowser', () => {
  it('returns within 2 s when getSubscription hangs, without throwing', async () => {
    vi.useFakeTimers();
    const worker = { pushManager: { getSubscription: () => new Promise(() => undefined) } };
    let settled = false;
    const pending = unsubscribeBrowser(Promise.resolve(worker) as never).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe(true);
  });

  it('swallows an unsubscribe that throws', async () => {
    const subscription = { unsubscribe: vi.fn(async () => Promise.reject(new Error('boom'))) };
    const worker = { pushManager: { getSubscription: async () => subscription } };
    await expect(unsubscribeBrowser(Promise.resolve(worker) as never)).resolves.toBeUndefined();
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('returns at once without a service worker', async () => {
    await expect(unsubscribeBrowser(undefined)).resolves.toBeUndefined();
  });
});
