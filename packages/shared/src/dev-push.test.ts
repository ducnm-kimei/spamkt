// Development push check contracts (S0-11b): strict, bounded, and unable to name a recipient,
// content, URL or arbitrary endpoint. Synthetic values only.
import { describe, expect, it } from 'vitest';
import {
  DEV_PUSH_ENDPOINT_MAX,
  devPushSubscribeRequestSchema,
  devPushSubscribeResponseSchema,
  devPushSubscriptionSchema,
  devPushTestRequestSchema,
  devPushTestResponseSchema,
  isPushServiceEndpoint,
} from './index.js';

const P256DH = `B${'A'.repeat(86)}`; // 87 base64url characters = 65 bytes
const AUTH = 'a'.repeat(22); // 16 bytes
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
    'https://api.push.apple.com/3/device/x',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAA',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAA',
    'https://fcm.googleapis.com:443/fcm/send/x',
  ])('accepts a push service endpoint %s', (endpoint) => {
    expect(devPushSubscriptionSchema.safeParse(subscription(endpoint)).success).toBe(true);
  });

  it.each([
    'http://fcm.googleapis.com/fcm/send/x',
    'https://fcm.googleapis.com:8443/fcm/send/x',
    'https://user:pw@fcm.googleapis.com/fcm/send/x',
    'https://evil.example/fcm/send/x',
    'https://fcm.googleapis.com.evil.example/x',
    'https://push.apple.com.evil.example/x',
    'https://notify.windows.com/x', // the suffix needs a label before it
    'https://127.0.0.1/x',
    'https://localhost/x',
    'javascript:alert(1)',
    'not a url',
    `https://fcm.googleapis.com/${'x'.repeat(DEV_PUSH_ENDPOINT_MAX)}`,
  ])('refuses endpoint %s', (endpoint) => {
    expect(isPushServiceEndpoint(endpoint) && endpoint.length <= DEV_PUSH_ENDPOINT_MAX).toBe(false);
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
    ['extra key field', { keys: { p256dh: P256DH, auth: AUTH, extra: 'x' } }],
    ['extra field', { userId: '00000000-0000-4000-8000-000000000000' }],
    ['negative expirationTime', { expirationTime: -1 }],
  ])('refuses %s', (_name, change) => {
    expect(devPushSubscriptionSchema.safeParse({ ...subscription(), ...change }).success).toBe(
      false,
    );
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
