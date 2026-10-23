// Development push check contracts (S0-11b): strict, bounded, and unable to name a recipient,
// content, URL or arbitrary endpoint. Synthetic values only.
import { describe, expect, it } from 'vitest';
import {
  decodeBase64Url,
  DEV_PUSH_ENDPOINT_MAX,
  devPushSubscribeRequestSchema,
  devPushSubscribeResponseSchema,
  devPushSubscriptionSchema,
  devPushTestRequestSchema,
  devPushTestResponseSchema,
  isPushServiceEndpoint,
} from './index.ts';

const P256DH = `B${'A'.repeat(86)}`; // 87 base64url characters = 65 bytes
const AUTH = `${'x'.repeat(21)}A`; // 22 characters = 16 bytes, unused low bits zero
const HANDLE = 'h'.repeat(43);
const subscription = (endpoint = 'https://fcm.googleapis.com/fcm/send/abc:def') => ({
  endpoint,
  expirationTime: null,
  keys: { p256dh: P256DH, auth: AUTH },
});

describe('devPushSubscriptionSchema', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc:def',
    'https://web.push.apple.com/QGx1',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAA',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAA',
  ])('accepts a push service endpoint %s', (endpoint) => {
    expect(devPushSubscriptionSchema.safeParse(subscription(endpoint)).success).toBe(true);
  });

  it.each([
    'http://fcm.googleapis.com/fcm/send/x',
    'https://fcm.googleapis.com:8443/fcm/send/x',
    // Parser differentials: WHATWG URL and web-push's legacy url.parse would pick different hosts.
    'https://127.0.0.1;.push.services.mozilla.com/x',
    'https://redis{.push.services.mozilla.com/',
    'https://redis}.push.services.mozilla.com/',
    'https://redis|.push.services.mozilla.com/',
    'https://redis^.push.services.mozilla.com/',
    'https://redis`.push.services.mozilla.com/',
    'https://redis<.push.services.mozilla.com/',
    'https://redis\\.push.services.mozilla.com/',
    'https://redis%2f.push.services.mozilla.com/',
    'https://redis .push.services.mozilla.com/',
    'https://redis\t.push.services.mozilla.com/',
    'https://a_b.push.services.mozilla.com/', // not a DNS label
    // Non-canonical forms: the raw string must equal its serialisation.
    'https://fcm.googleapis.com:443/fcm/send/x',
    'https://FCM.googleapis.com/fcm/send/x',
    'https://fcm.googleapis.com./fcm/send/x',
    'https:fcm.googleapis.com/fcm/send/x',
    'https:\\\\fcm.googleapis.com/fcm/send/x',
    'https://fcm.googleapis.com/a/../fcm/send/x',
    'https://fcm.googleapis.com/fcm send/x',
    ' https://fcm.googleapis.com/fcm/send/x',
    'https://user:pw@fcm.googleapis.com/fcm/send/x',
    'https://evil.example/fcm/send/x',
    'https://fcm.googleapis.com.evil.example/x',
    'https://push.apple.com.evil.example/x',
    'https://notify.windows.com/x', // the suffix needs a label before it
    'https://api.push.apple.com/3/device/x', // APNs provider API, not Web Push
    'https://api.sandbox.push.apple.com/3/device/x',
    'https://android.googleapis.com/gcm/send/abc', // legacy GCM: web-push sends it without VAPID
    // A host over 253 characters: url.parse (web-push) yields '' and https.request dials localhost.
    `https://${Array(5).fill('a'.repeat(60)).join('.')}.push.services.mozilla.com/x`,
    'https://127.0.0.1/x',
    'https://localhost/x',
    'javascript:alert(1)',
    'not a url',
    `https://fcm.googleapis.com/${'x'.repeat(DEV_PUSH_ENDPOINT_MAX)}`,
  ])('refuses endpoint %s', (endpoint) => {
    expect(isPushServiceEndpoint(endpoint)).toBe(false);
    expect(devPushSubscriptionSchema.safeParse(subscription(endpoint)).success).toBe(false);
  });

  it('tolerates base64 padding and an absent expirationTime', () => {
    const padded = {
      endpoint: subscription().endpoint,
      keys: { p256dh: `${P256DH}=`, auth: `${AUTH}==` },
    };
    expect(devPushSubscriptionSchema.safeParse(padded).success).toBe(true);
  });

  it.each([
    ['short p256dh', { keys: { p256dh: P256DH.slice(1), auth: AUTH } }],
    ['long auth', { keys: { p256dh: P256DH, auth: `${AUTH}a` } }],
    ['non base64url key', { keys: { p256dh: `${P256DH.slice(1)}+`, auth: AUTH } }],
    ['p256dh not starting 0x04', { keys: { p256dh: `C${P256DH.slice(1)}`, auth: AUTH } }],
    [
      'p256dh with non-zero unused bits',
      { keys: { p256dh: `${P256DH.slice(0, -1)}B`, auth: AUTH } },
    ],
    ['auth with one padding character', { keys: { p256dh: P256DH, auth: `${AUTH}=` } }],
    ['auth with non-zero unused bits', { keys: { p256dh: P256DH, auth: 'x'.repeat(22) } }],
    ['extra key field', { keys: { p256dh: P256DH, auth: AUTH, extra: 'x' } }],
    ['extra field', { userId: '00000000-0000-4000-8000-000000000000' }],
    ['negative expirationTime', { expirationTime: -1 }],
  ])('refuses %s', (_name, change) => {
    expect(devPushSubscriptionSchema.safeParse({ ...subscription(), ...change }).success).toBe(
      false,
    );
  });
});

describe('decodeBase64Url', () => {
  it('decodes canonical base64url only', () => {
    expect(decodeBase64Url('AQID')).toEqual(new Uint8Array([1, 2, 3]));
    expect(decodeBase64Url('_-8')).toEqual(new Uint8Array([0xff, 0xef]));
    expect(decodeBase64Url('AQ')).toEqual(new Uint8Array([1]));
    expect(decodeBase64Url('AQ==')).toEqual(new Uint8Array([1]));
    for (const bad of ['AR', 'AQ=', 'AQ===', 'A', 'AQ+/', 'AQ=A', '!!!!']) {
      expect(decodeBase64Url(bad)).toBeUndefined();
    }
    expect(decodeBase64Url(P256DH)).toHaveLength(65);
    expect(decodeBase64Url(AUTH)).toHaveLength(16);
  });
});

describe('request and response contracts', () => {
  it('subscribe takes exactly one subscription', () => {
    expect(devPushSubscribeRequestSchema.safeParse({ subscription: subscription() }).success).toBe(
      true,
    );
    for (const extra of [{ tenantId: 'x' }, { recipients: ['x'] }, { url: 'https://x.vn' }]) {
      expect(
        devPushSubscribeRequestSchema.safeParse({ subscription: subscription(), ...extra }).success,
      ).toBe(false);
    }
  });

  it('test takes only a well-formed handle: no recipient, content, URL or endpoint', () => {
    expect(devPushTestRequestSchema.safeParse({ handle: HANDLE }).success).toBe(true);
    for (const body of [
      {},
      { handle: HANDLE.slice(1) },
      { handle: `${HANDLE.slice(1)}/` },
      { handle: HANDLE, body: 'xin chào' },
      { handle: HANDLE, title: 'x' },
      { handle: HANDLE, url: 'https://evil.example' },
      { handle: HANDLE, endpoint: subscription().endpoint },
      { handle: HANDLE, userId: 'u', tenantId: 't' },
      { handle: [HANDLE, HANDLE] },
    ]) {
      expect(devPushTestRequestSchema.safeParse(body).success).toBe(false);
    }
  });

  it('responses are strict', () => {
    const registered = {
      handle: HANDLE,
      expiresAt: '2026-10-23T03:00:00.000Z',
      vapidPublicKey: P256DH,
    };
    expect(devPushSubscribeResponseSchema.safeParse(registered).success).toBe(true);
    expect(devPushSubscribeResponseSchema.safeParse({ ...registered, endpoint: 'x' }).success).toBe(
      false,
    );
    expect(devPushTestResponseSchema.safeParse({ status: 'accepted' }).success).toBe(true);
    expect(devPushTestResponseSchema.safeParse({ status: 'delivered' }).success).toBe(false);
  });
});
