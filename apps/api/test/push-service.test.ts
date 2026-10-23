// Development push check service and payload builder (S0-11b). Every send goes to a mocked
// transport or a mocked web-push module: no test contacts Apple, FCM, Mozilla or any other service.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { DEV_PUSH_ERROR_CODES, type DevPushSubscription } from '@spamkt/shared';
import type { ApiPushConfig } from '../src/platform/config/config.module.js';
import { AppException } from '../src/platform/errors/problem.filter.js';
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
const sub = (n: number): DevPushSubscription => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
  expirationTime: null,
  keys: { p256dh: `B${String(n).padStart(86, 'K')}`, auth: 'A'.repeat(22) },
});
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
  return { status: app.getStatus(), code: app.code, retryAfter: app.retry.retryAfter };
}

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
    expect(await rejection(svc.test('h'.repeat(43)))).toMatchObject({
      status: 503,
      code: DEV_PUSH_ERROR_CODES.NOT_CONFIGURED,
    });
  });

  it('sends the diagnostic payload to the one registration a handle selects, TTL 300', async () => {
    const svc = service();
    const first = svc.subscribe(sub(1));
    svc.subscribe(sub(2));
    expect(first.handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.vapidPublicKey).toBe(CONFIG.publicKey);
    expect(first.expiresAt).toBe(new Date(clock + DEV_PUSH_REGISTRATION_TTL_MS).toISOString());

    await expect(svc.test(first.handle)).resolves.toEqual({ status: 'accepted' });
    expect(transport).toHaveBeenCalledTimes(1);
    const [target, payload, options] = transport.mock.calls[0]!;
    expect(target).toEqual(sub(1));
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

  it('keeps a newer registration of the same endpoint made while a 410 send was pending', async () => {
    const svc = service();
    const old = svc.subscribe(sub(1));
    let renewed = '';
    transport.mockImplementationOnce(() => {
      renewed = svc.subscribe(sub(1)).handle;
      return Promise.reject(failure(410));
    });
    expect((await rejection(svc.test(old.handle))).status).toBe(410);
    await expect(svc.test(renewed)).resolves.toEqual({ status: 'accepted' });
  });

  it.each([429, 500, 503, 400, 403, undefined])(
    'keeps the registration on a %s failure and exposes nothing of it',
    async (statusCode) => {
      const svc = service();
      const { handle } = svc.subscribe(sub(1));
      transport.mockRejectedValueOnce(failure(statusCode));
      const error = await svc.test(handle).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AppException);
      expect((error as AppException).getStatus()).toBe(502);
      expect((error as AppException).code).toBe(DEV_PUSH_ERROR_CODES.DELIVERY_FAILED);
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
  ])('%j → %j', (value, expected) => {
    expect(safeText(value, 20, 'fallback')).toBe(expected);
  });

  it('bounds the length without splitting characters', () => {
    expect(Array.from(safeText('😀'.repeat(200), PUSH_TITLE_MAX, '-'))).toHaveLength(
      PUSH_TITLE_MAX,
    );
    const body = safeText('a'.repeat(1000), PUSH_BODY_MAX, '-');
    expect(body).toHaveLength(PUSH_BODY_MAX);
    expect(body.endsWith('…')).toBe(true);
  });
});
