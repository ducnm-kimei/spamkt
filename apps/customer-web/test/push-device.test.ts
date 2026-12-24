import { createECDH, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKER_TIMEOUT_MS,
  createPushActions,
  readBrowserSubscribed,
  type PushApiResult,
  type PushEnv,
  type PushWorker,
} from '../lib/push/device';
import { applicationServerKey } from '../lib/push/support';

const keyOf = () => createECDH('prime256v1').generateKeys('base64url');
const VAPID = keyOf();
const OTHER = keyOf();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fakeSub(key: string, over: { json?: unknown; unsubscribeResult?: boolean } = {}) {
  const json = over.json ?? {
    endpoint: `https://push.example/send/${randomBytes(8).toString('hex')}`,
    expirationTime: null,
    keys: { p256dh: keyOf(), auth: randomBytes(16).toString('base64url') },
  };
  return {
    options: { applicationServerKey: applicationServerKey(key)!.buffer },
    toJSON: () => json,
    unsubscribe: vi.fn(async () => over.unsubscribeResult ?? true),
  };
}
type Sub = ReturnType<typeof fakeSub>;

function setup(
  opts: {
    permission?: NotificationPermission;
    answer?: NotificationPermission;
    existing?: Sub | null;
    created?: Sub;
    ready?: Promise<PushWorker>;
    subscribeResult?: PushApiResult;
    subscribeThrows?: boolean;
    removeResult?: PushApiResult;
  } = {},
) {
  const events: string[] = [];
  const created = opts.created ?? fakeSub(VAPID);
  const worker = {
    pushManager: {
      getSubscription: vi.fn(async () => opts.existing ?? null),
      subscribe: vi.fn(async () => {
        events.push('subscribe');
        return created;
      }),
    },
  };
  const requestPermission = vi.fn(async () => {
    events.push('requestPermission');
    return opts.answer ?? 'granted';
  });
  const api = {
    subscribe: vi.fn(async () => {
      events.push('api.subscribe');
      if (opts.subscribeThrows) throw new Error('network');
      return opts.subscribeResult ?? 'ok';
    }),
    remove: vi.fn(async () => opts.removeResult ?? 'ok'),
  };
  const ready =
    opts.ready ??
    Promise.resolve(worker).then((w) => {
      events.push('ready');
      return w as unknown as PushWorker;
    });
  const env = {
    Notification: { permission: opts.permission ?? 'default', requestPermission },
    ready,
    api,
  } as unknown as PushEnv;
  return { env, events, created, worker, requestPermission, api, actions: createPushActions(env) };
}

describe('enable', () => {
  it('asks for permission before touching ready; granted skips the prompt', async () => {
    const a = setup();
    expect(await a.actions.enable(VAPID)).toBe('enabled');
    expect(a.events.slice(0, 2)).toEqual(['requestPermission', 'ready']);
    const b = setup({ permission: 'granted' });
    expect(await b.actions.enable(VAPID)).toBe('enabled');
    expect(b.requestPermission).not.toHaveBeenCalled();
  });
  it.each([
    ['denied', 'permission_denied'],
    ['default', 'permission_dismissed'],
  ] as const)('answer %s -> %s without subscribing', async (answer, outcome) => {
    const s = setup({ answer });
    expect(await s.actions.enable(VAPID)).toBe(outcome);
    expect(s.worker.pushManager.subscribe).not.toHaveBeenCalled();
    expect(s.api.subscribe).not.toHaveBeenCalled();
  });
  it('bad key is not_configured', async () => {
    expect(await setup().actions.enable('nope')).toBe('not_configured');
  });
  it('a worker that never comes up times out at 10 s', async () => {
    vi.useFakeTimers();
    const s = setup({ ready: new Promise(() => undefined) });
    let outcome: string | undefined;
    void s.actions.enable(VAPID).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(WORKER_TIMEOUT_MS - 1);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe('no_worker');
  });
  it('reuses a same-key subscription', async () => {
    const existing = fakeSub(VAPID);
    const s = setup({ existing });
    expect(await s.actions.enable(VAPID)).toBe('enabled');
    expect(s.worker.pushManager.subscribe).not.toHaveBeenCalled();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });
  it('replaces an other-key subscription, or stops if it cannot', async () => {
    const existing = fakeSub(OTHER);
    const s = setup({ existing });
    expect(await s.actions.enable(VAPID)).toBe('enabled');
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    expect(s.worker.pushManager.subscribe).toHaveBeenCalledTimes(1);
    const stuck = setup({ existing: fakeSub(OTHER, { unsubscribeResult: false }) });
    expect(await stuck.actions.enable(VAPID)).toBe('unsubscribe_failed');
    expect(stuck.worker.pushManager.subscribe).not.toHaveBeenCalled();
  });
  it.each([
    ['no auth', { endpoint: 'https://p.example/x', keys: { p256dh: 'a' } }],
    ['http endpoint', { endpoint: 'http://p.example/x', keys: { p256dh: 'a', auth: 'b' } }],
  ])('invalid toJSON (%s) is compensated', async (_name, json) => {
    const created = fakeSub(VAPID, { json });
    const s = setup({ created });
    expect(await s.actions.enable(VAPID)).toBe('invalid');
    expect(created.unsubscribe).toHaveBeenCalledTimes(1);
    expect(s.api.subscribe).not.toHaveBeenCalled();
  });
  it('api failed: new subscription is unsubscribed once, reused one is kept', async () => {
    const created = fakeSub(VAPID);
    const fresh = setup({ created, subscribeResult: 'failed' });
    expect(await fresh.actions.enable(VAPID)).toBe('failed');
    expect(created.unsubscribe).toHaveBeenCalledTimes(1);
    const existing = fakeSub(VAPID);
    const reused = setup({ existing, subscribeResult: 'failed' });
    expect(await reused.actions.enable(VAPID)).toBe('failed');
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });
  it('api signed_out / throws compensate a new subscription', async () => {
    const a = fakeSub(VAPID);
    expect(await setup({ created: a, subscribeResult: 'signed_out' }).actions.enable(VAPID)).toBe(
      'signed_out',
    );
    expect(a.unsubscribe).toHaveBeenCalledTimes(1);
    const b = fakeSub(VAPID);
    expect(await setup({ created: b, subscribeThrows: true }).actions.enable(VAPID)).toBe('failed');
    expect(b.unsubscribe).toHaveBeenCalledTimes(1);
  });
  it('a double tap shares one flow; the other kind is refused', async () => {
    const s = setup();
    const first = s.actions.enable(VAPID);
    const second = s.actions.enable(VAPID);
    expect(second).toBe(first);
    expect(await s.actions.disable()).toBe('failed');
    expect(s.api.remove).not.toHaveBeenCalled();
    expect(await first).toBe('enabled');
    expect(s.requestPermission).toHaveBeenCalledTimes(1);
    expect(s.worker.pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(s.api.subscribe).toHaveBeenCalledTimes(1);
  });
  it('never exposes the endpoint or keys', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const created = fakeSub(VAPID);
    const json = created.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
    const outcomes = [
      await setup({ created }).actions.enable(VAPID),
      await setup({ created, subscribeResult: 'failed' }).actions.enable(VAPID),
    ];
    const text = JSON.stringify([outcomes, spies.map((s) => s.mock.calls)]);
    for (const secret of [json.endpoint, json.keys.p256dh, json.keys.auth]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('disable', () => {
  it.each([
    ['ok', 'disabled', true],
    ['signed_out', 'signed_out', true],
    ['failed', 'failed', false],
  ] as const)('api %s -> %s', async (removeResult, outcome, unsubscribed) => {
    const existing = fakeSub(VAPID);
    const s = setup({ existing, removeResult });
    expect(await s.actions.disable()).toBe(outcome);
    expect(existing.unsubscribe).toHaveBeenCalledTimes(unsubscribed ? 1 : 0);
  });
});

describe('readBrowserSubscribed', () => {
  it('true only when granted and subscribed', async () => {
    const s = setup({ permission: 'granted', existing: fakeSub(VAPID) });
    expect(await readBrowserSubscribed(s.env)).toBe(true);
    expect(await readBrowserSubscribed(setup({ permission: 'granted' }).env)).toBe(false);
    expect(
      await readBrowserSubscribed(setup({ permission: 'default', existing: fakeSub(VAPID) }).env),
    ).toBe(false);
  });
  it('a hanging worker is false after 2 s', async () => {
    vi.useFakeTimers();
    const s = setup({ permission: 'granted', ready: new Promise(() => undefined) });
    const result = readBrowserSubscribed(s.env);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toBe(false);
  });
});
