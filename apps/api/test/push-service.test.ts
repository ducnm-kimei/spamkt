// Development push check service and payload builder (S0-11b). Every send goes to a mocked
// transport or a mocked web-push module: no test contacts Apple, FCM, Mozilla or any other service.
import { createECDH } from 'node:crypto';
import { parse as legacyParse } from 'node:url';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { createLogger } from '@spamkt/logger';
import {
  DEV_PUSH_ERROR_CODES,
  type DevPushSubscription,
  isPushServiceEndpoint,
} from '@spamkt/shared';
import type { ApiPushConfig } from '../src/platform/config/config.module.js';
import { AppException, sendProblem } from '../src/platform/errors/problem.filter.js';
import {
  DEV_PUSH_REGISTRATION_TTL_MS,
  DEV_PUSH_TEST_COOLDOWN_MS,
  DevPushService,
  type PushTransport,
  webPushTransport,
} from '../src/modules/push/dev-push.service.js';
import {
  buildPushPayload,
  DIAGNOSTIC_PREVIEW,
  GENERIC_PUSH_BODY,
  GENERIC_PUSH_TITLE,
  PUSH_BODY_MAX,
  PUSH_TITLE_MAX,
  safeText,
} from '../src/modules/push/push-payload.js';

vi.mock('web-push', () => ({ default: { sendNotification: vi.fn() } }));

const PRIVATE_KEY = 'synthetic-private-key-material';
const CONFIG: ApiPushConfig = Object.freeze({
  publicKey: `B${'P'.repeat(86)}`,
  subject: 'mailto:dev@spamkt.vn',
  privateKey: () => PRIVATE_KEY,
});
const ID = '0192f0c4-7a3b-7c2d-8e9f-0123456789ab';
/** Real P-256 points (generated locally): subscribe() checks the point is on the curve. */
const POINTS = Array.from({ length: 5 }, () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return ecdh.getPublicKey().toString('base64url');
});
const sub = (n: number): DevPushSubscription => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
  expirationTime: null,
  keys: { p256dh: POINTS[n]!, auth: 'A'.repeat(22) },
});
/** What the service stores and sends: the browser's expirationTime is ignored. */
const stored = (n: number) => ({ endpoint: sub(n).endpoint, keys: sub(n).keys });
const failure = (statusCode?: number) =>
  Object.assign(new Error(`provider body for ${sub(1).endpoint}`), { statusCode, body: 'secret' });

let clock = 1_000_000;
const now = () => clock;
let transport: ReturnType<typeof vi.fn<PushTransport>>;
const service = (options: { maxRegistrations?: number; push?: ApiPushConfig | undefined } = {}) =>
  new DevPushService({ nodeEnv: 'development', push: CONFIG, transport, now, ...options });

/** The AppException `promise` rejects with, as {status, code, retryAfter}. */
async function rejection(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppException);
  const app = error as AppException;
  const { retryAfter, quiet } = app.retry;
  return { status: app.getStatus(), code: app.code, retryAfter, quiet };
}

/** The log lines sendProblem writes for `error` (fake request and response). */
function problemLogLines(error: unknown): string[] {
  const res = { headersSent: false } as Record<string, unknown>;
  for (const name of ['set', 'status', 'type', 'send']) res[name] = () => res;
  const lines: string[] = [];
  const logger = createLogger('info', { write: (line: string) => void lines.push(line) });
  sendProblem(error, { originalUrl: '/x' } as Request, res as unknown as Response, logger);
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  clock = 1_000_000;
  transport = vi.fn<PushTransport>().mockResolvedValue({ statusCode: 201 });
});

describe('DevPushService', () => {
  it('cannot be created outside development', () => {
    for (const nodeEnv of ['production', 'test'] as const) {
      expect(() => new DevPushService({ nodeEnv, push: CONFIG, transport })).toThrow(
        'development-only',
      );
    }
  });

  it('answers PUSH_NOT_CONFIGURED without VAPID configuration', async () => {
    const svc = service({ push: undefined });
    expect(() => svc.subscribe(sub(1))).toThrow(AppException);
    const error = await svc.test('h'.repeat(43)).catch((e: unknown) => e);
    expect(await rejection(Promise.reject(error))).toMatchObject({
      status: 503,
      code: DEV_PUSH_ERROR_CODES.NOT_CONFIGURED,
      quiet: true,
    });
    expect(problemLogLines(error)).toEqual([]); // expected: no `request failed` error line
    expect(problemLogLines(new Error('x'))).toHaveLength(1); // the helper does see logged errors
  });

  it('subscribe() enforces the contract itself; the transport, the endpoint allowlist', async () => {
    const svc = service();
    const bad = [
      { ...sub(1), endpoint: 'https://127.0.0.1;.push.apple.com/x' },
      { ...sub(1), endpoint: 'http://169.254.169.254/latest' },
      { ...sub(1), keys: { p256dh: `C${sub(1).keys.p256dh.slice(1)}`, auth: 'A'.repeat(22) } },
      // Right shape (65 bytes, 0x04 first) but not a point on P-256.
      { ...sub(1), keys: { p256dh: `B${'A'.repeat(86)}`, auth: 'A'.repeat(22) } },
      { ...sub(1), extra: 'x' },
    ];
    for (const subscription of bad) {
      let error: unknown;
      try {
        svc.subscribe(subscription as DevPushSubscription);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(AppException);
      expect((error as AppException).getStatus()).toBe(400);
      expect((error as AppException).code).toBe(DEV_PUSH_ERROR_CODES.INVALID_SUBSCRIPTION);
    }
    expect(svc.size).toBe(0);
    const vapidDetails = { subject: '', publicKey: '', privateKey: '' };
    await expect(
      webPushTransport(bad[0]!, '{}', { TTL: 300, timeout: 1, vapidDetails }),
    ).rejects.toThrow('endpoint refused');
    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });

  it('sends the diagnostic payload to the one registration a handle selects, TTL 300', async () => {
    const svc = service();
    const first = svc.subscribe(sub(1));
    svc.subscribe(sub(2));
    expect(first.handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.vapidPublicKey).toBe(CONFIG.publicKey);
    const expiresIn = Date.parse(first.expiresAt) - Date.now();
    expect(expiresIn).toBeGreaterThan(DEV_PUSH_REGISTRATION_TTL_MS - 5_000);
    expect(expiresIn).toBeLessThanOrEqual(DEV_PUSH_REGISTRATION_TTL_MS);

    await expect(svc.test(first.handle)).resolves.toEqual({ status: 'accepted' });
    expect(transport).toHaveBeenCalledTimes(1);
    const [target, payload, options] = transport.mock.calls[0]!;
    expect(target).toEqual(stored(1));
    expect(options).toEqual({
      TTL: 300,
      timeout: 10_000,
      vapidDetails: {
        subject: CONFIG.subject,
        publicKey: CONFIG.publicKey,
        privateKey: PRIVATE_KEY,
      },
    });
    expect(JSON.parse(payload)).toEqual({
      v: 1,
      kind: 'diagnostic',
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      title: DIAGNOSTIC_PREVIEW.sender,
      body: DIAGNOSTIC_PREVIEW.text,
    });
    expect(payload).not.toMatch(/https?:|url/i);
  });

  it('rejects unknown, expired and replaced handles with 404', async () => {
    const svc = service();
    expect(await rejection(svc.test('x'.repeat(43)))).toMatchObject({
      status: 404,
      code: DEV_PUSH_ERROR_CODES.REGISTRATION_NOT_FOUND,
    });
    const old = svc.subscribe(sub(1));
    const renewed = svc.subscribe(sub(1)); // same endpoint: one registration, new handle
    expect(svc.size).toBe(1);
    expect((await rejection(svc.test(old.handle))).status).toBe(404);
    await expect(svc.test(renewed.handle)).resolves.toEqual({ status: 'accepted' });

    clock += DEV_PUSH_REGISTRATION_TTL_MS;
    expect((await rejection(svc.test(renewed.handle))).status).toBe(404);
    expect(svc.size).toBe(0);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('is bounded: the oldest registration goes when full', async () => {
    const svc = service({ maxRegistrations: 3 });
    const handles = [1, 2, 3, 4].map((n) => svc.subscribe(sub(n)).handle);
    expect(svc.size).toBe(3);
    expect((await rejection(svc.test(handles[0]!))).status).toBe(404);
    for (const handle of handles.slice(1)) await svc.test(handle);
    expect(transport.mock.calls.map(([target]) => target.endpoint)).toEqual(
      [2, 3, 4].map((n) => sub(n).endpoint),
    );
  });

  it.each([404, 410])('a %i deletes only the affected registration', async (statusCode) => {
    const svc = service();
    const gone = svc.subscribe(sub(1));
    const kept = svc.subscribe(sub(2));
    transport.mockRejectedValueOnce(failure(statusCode));
    expect(await rejection(svc.test(gone.handle))).toMatchObject({
      status: 410,
      code: DEV_PUSH_ERROR_CODES.SUBSCRIPTION_EXPIRED,
    });
    expect(svc.size).toBe(1);
    clock += DEV_PUSH_TEST_COOLDOWN_MS;
    expect((await rejection(svc.test(gone.handle))).status).toBe(404);
    await expect(svc.test(kept.handle)).resolves.toEqual({ status: 'accepted' });
  });

  it('a stale 410 never removes a registration of the endpoint made during the send', async () => {
    const svc = service();
    const old = svc.subscribe(sub(1));
    let renewed = '';
    transport.mockImplementationOnce(() => {
      renewed = svc.subscribe(sub(1)).handle; // the page re-subscribed while the send was in flight
      return Promise.reject(failure(410));
    });
    expect((await rejection(svc.test(old.handle))).status).toBe(410);
    expect(svc.size).toBe(1);
    expect((await rejection(svc.test(old.handle))).status).toBe(404);
    await expect(svc.test(renewed)).resolves.toEqual({ status: 'accepted' });
  });

  it('a 410 clears the endpoint cooldown: re-subscribe and test again at once', async () => {
    const svc = service();
    transport.mockRejectedValueOnce(failure(410));
    expect((await rejection(svc.test(svc.subscribe(sub(1)).handle))).status).toBe(410);
    await expect(svc.test(svc.subscribe(sub(1)).handle)).resolves.toEqual({ status: 'accepted' });
  });

  it.each([401, 403])('a %i (VAPID JWT refused) keeps the registration', async (statusCode) => {
    const svc = service();
    const { handle } = svc.subscribe(sub(1));
    transport.mockRejectedValueOnce(failure(statusCode));
    const error = await svc.test(handle).catch((e: unknown) => e);
    expect(await rejection(Promise.reject(error))).toMatchObject({
      status: 502,
      code: DEV_PUSH_ERROR_CODES.AUTH_REJECTED,
      quiet: true,
    });
    expect(problemLogLines(error)).toEqual([]);
    expect(svc.size).toBe(1);
    clock += DEV_PUSH_TEST_COOLDOWN_MS;
    await expect(svc.test(handle)).resolves.toEqual({ status: 'accepted' });
  });

  it.each([429, 500, 503, 400, 413, undefined])(
    'keeps the registration on a %s failure and exposes nothing of it',
    async (statusCode) => {
      const svc = service();
      const { handle } = svc.subscribe(sub(1));
      transport.mockRejectedValueOnce(failure(statusCode));
      const error = await svc.test(handle).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AppException);
      expect((error as AppException).getStatus()).toBe(502);
      expect((error as AppException).code).toBe(DEV_PUSH_ERROR_CODES.DELIVERY_FAILED);
      expect((error as AppException).retry.quiet).toBe(true);
      expect(problemLogLines(error)).toEqual([]);
      const exposed = JSON.stringify([error, (error as AppException).getResponse(), String(error)]);
      for (const secret of ['fcm.googleapis', 'device-1', 'secret', 'provider', PRIVATE_KEY]) {
        expect(exposed).not.toContain(secret);
      }
      expect(svc.size).toBe(1);
      clock += DEV_PUSH_TEST_COOLDOWN_MS;
      await expect(svc.test(handle)).resolves.toEqual({ status: 'accepted' });
    },
  );

  it('rate-limits tests of one handle without calling the transport', async () => {
    const svc = service();
    const { handle } = svc.subscribe(sub(1));
    const sends = await Promise.allSettled([svc.test(handle), svc.test(handle)]);
    expect(sends.map((s) => s.status)).toEqual(['fulfilled', 'rejected']);
    clock += 1_200;
    expect(await rejection(svc.test(handle))).toEqual({
      status: 429,
      code: DEV_PUSH_ERROR_CODES.TEST_COOLDOWN,
      retryAfter: 4,
    });
    clock += DEV_PUSH_TEST_COOLDOWN_MS;
    await svc.test(handle);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('the cooldown follows the endpoint: subscribing it again does not reset it', async () => {
    const svc = service();
    await svc.test(svc.subscribe(sub(1)).handle);
    const again = svc.subscribe(sub(1)).handle;
    expect(await rejection(svc.test(again))).toMatchObject({ status: 429, retryAfter: 5 });
    await expect(svc.test(svc.subscribe(sub(2)).handle)).resolves.toEqual({ status: 'accepted' });
    clock += DEV_PUSH_TEST_COOLDOWN_MS;
    await expect(svc.test(again)).resolves.toEqual({ status: 'accepted' });
  });

  it('uses a monotonic clock: a wall-clock step changes neither cooldown nor lifetime', async () => {
    const svc = new DevPushService({ nodeEnv: 'development', push: CONFIG, transport });
    const { handle } = svc.subscribe(sub(1));
    await svc.test(handle);
    const wall = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(wall - 3_600_000);
    const { retryAfter } = await rejection(svc.test(handle));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(5);
    vi.spyOn(Date, 'now').mockReturnValue(wall + 2 * DEV_PUSH_REGISTRATION_TTL_MS);
    expect(svc.size).toBe(1);
  });

  it("the allowlist and web-push's legacy url.parse agree on every accepted host", () => {
    const accepted = [
      'https://fcm.googleapis.com/fcm/send/abc:def',
      'https://web.push.apple.com/QGx1',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAA',
      'https://wns2-par02p.notify.windows.com/w/?token=BQYAAA',
    ];
    for (const endpoint of accepted) {
      expect(isPushServiceEndpoint(endpoint)).toBe(true);
      expect(legacyParse(endpoint).hostname).toBe(new URL(endpoint).hostname);
    }
    // Hosts on which the two parsers disagree (web-push would connect to `127.0.0.1`, `redis`...).
    const differentials = ['127.0.0.1;', 'redis{', 'redis}', 'redis|', 'redis^', 'redis`']
      .concat(['redis<x>', 'redis '])
      .map((prefix) => `https://${prefix}.push.apple.com/x`);
    for (const endpoint of differentials) {
      let whatwg: string | undefined;
      try {
        whatwg = new URL(endpoint).hostname;
      } catch {
        whatwg = undefined;
      }
      expect(whatwg === undefined || legacyParse(endpoint).hostname !== whatwg).toBe(true);
      expect(isPushServiceEndpoint(endpoint)).toBe(false);
    }
    // Both parsers agree on these, but the raw string is not canonical (tab stripped, `\` as `/`).
    for (const endpoint of ['https://redis\t.push.apple.com/x', 'https://x\\.push.apple.com/']) {
      expect(isPushServiceEndpoint(endpoint)).toBe(false);
    }
  });

  it('the default transport is web-push (mocked here), with the given options', async () => {
    vi.mocked(webpush.sendNotification).mockResolvedValueOnce({
      statusCode: 201,
      body: '',
      headers: {},
    });
    const options = {
      TTL: 300,
      timeout: 10_000,
      vapidDetails: { subject: CONFIG.subject, publicKey: CONFIG.publicKey, privateKey: 'k' },
    };
    await webPushTransport(sub(1), '{}', options);
    expect(webpush.sendNotification).toHaveBeenCalledWith(sub(1), '{}', options);
  });
});

describe('buildPushPayload', () => {
  const preview = { sender: 'Chị Lan (synthetic)', text: 'Em muốn đặt lịch chiều nay' };

  it('privacy omits sender and content from the whole serialised payload', () => {
    const payload = buildPushPayload({ kind: 'diagnostic', id: ID, privacy: true, preview });
    expect(payload).toEqual({
      v: 1,
      kind: 'diagnostic',
      id: ID,
      title: GENERIC_PUSH_TITLE,
      body: GENERIC_PUSH_BODY,
    });
    const json = JSON.stringify(payload);
    for (const word of ['Lan', 'synthetic', 'đặt lịch', 'chiều']) expect(json).not.toContain(word);
  });

  it('without privacy shows the cleaned preview, else the generic copy', () => {
    expect(buildPushPayload({ kind: 'diagnostic', id: ID, privacy: false, preview })).toMatchObject(
      { title: preview.sender, body: preview.text },
    );
    expect(buildPushPayload({ kind: 'diagnostic', id: ID, privacy: false })).toMatchObject({
      title: GENERIC_PUSH_TITLE,
      body: GENERIC_PUSH_BODY,
    });
  });

  it('refuses unknown kinds and non-UUID ids with a fixed message', () => {
    for (const input of [
      { kind: 'chat', id: ID },
      { kind: 'diagnostic', id: 'https://evil.example' },
    ]) {
      expect(() =>
        buildPushPayload({ ...(input as { kind: 'diagnostic'; id: string }), privacy: true }),
      ).toThrow(/^invalid push payload input$/);
    }
  });
});

describe('safeText', () => {
  it.each([
    [null, 'fallback'],
    [42, 'fallback'],
    [{ toString: () => 'x' }, 'fallback'],
    ['', 'fallback'],
    [' \n\t\u0000 ', 'fallback'],
    ['  Xin \n\n chào\u0007\tbạn  ', 'Xin chào bạn'],
    ['\u202eabc\u202c Lan\u200b\u2066x\u2069\ufeff', 'abc Lanx'],
    ['\u200b\u200f\u00ad\ufeff', 'fallback'],
    ['Lan \u{1f468}\u200d\u{1f469}\u200d\u{1f467}', 'Lan \u{1f468}\u200d\u{1f469}\u200d\u{1f467}'], // ZWJ kept
    ['Nguye\u0302\u0303n', 'Nguy\u1ec5n'], // NFC
  ])('%j → %j', (value, expected) => {
    expect(safeText(value, 20, 'fallback')).toBe(expected);
  });

  it('bounds the length without splitting characters', () => {
    expect(Array.from(safeText('😀'.repeat(200), PUSH_TITLE_MAX, '-'))).toHaveLength(
      PUSH_TITLE_MAX,
    );
    const family = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
    expect(safeText(family.repeat(5), 3, '-')).toBe(`${family.repeat(2)}…`);
    expect(safeText('Nguye\u0302\u0303n'.repeat(5), 6, '-')).toBe('Nguy\u1ec5…');
    const body = safeText('a'.repeat(1000), PUSH_BODY_MAX, '-');
    expect(body).toHaveLength(PUSH_BODY_MAX);
    expect(body.endsWith('…')).toBe(true);
  });
});
