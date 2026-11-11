import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEV_PUSH_ERROR_CODES } from './dev-push.ts';
import {
  PUSH_ERROR_CODES,
  PUSH_PLATFORM_VALUES,
  PUSH_TEST_COOLDOWN_S,
  pushDeviceSchema,
  pushSubscribeRequestSchema,
  pushTestRequestSchema,
  pushTestResponseSchema,
} from './push.ts';

const ecdh = createECDH('prime256v1');
ecdh.generateKeys();
const keys = {
  p256dh: ecdh.getPublicKey().toString('base64url'),
  auth: randomBytes(16).toString('base64url'),
};
const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic', keys };
describe('per-user push contracts', () => {
  it.each([
    'fcm.googleapis.com',
    'web.push.apple.com',
    'updates.push.services.mozilla.com',
    'foo.notify.windows.com',
  ])('accepts %s', (host) => {
    expect(
      pushSubscribeRequestSchema.safeParse({
        subscription: { ...subscription, endpoint: `https://${host}/synthetic` },
      }).success,
    ).toBe(true);
  });
  it.each([
    { subscription, userId: randomUUID() },
    { subscription: { ...subscription, extra: true } },
    { subscription: { ...subscription, keys: { ...keys, extra: true } } },
    ...[
      'http://fcm.googleapis.com/x',
      'https://evil.example/x',
      'https://fcm.googleapis.com.evil.com/x',
      `https://fcm.googleapis.com/${'x'.repeat(998)}`,
    ].map((endpoint) => ({ subscription: { ...subscription, endpoint } })),
    {
      subscription: {
        ...subscription,
        keys: { ...keys, p256dh: Buffer.alloc(65, 4).toString('base64url') },
      },
    },
    {
      subscription: {
        ...subscription,
        keys: { ...keys, auth: randomBytes(15).toString('base64url') },
      },
    },
  ])('rejects invalid input %#', (input) => {
    expect(pushSubscribeRequestSchema.safeParse(input).success).toBe(false);
  });
  it('refuses secrets in a device and has unique platforms', () => {
    const device = {
      id: randomUUID(),
      platform: 'other',
      deviceLabel: null,
      createdAt: new Date().toISOString(),
      lastSuccessAt: null,
      current: true,
    };
    expect(pushDeviceSchema.safeParse(device).success).toBe(true);
    expect(pushDeviceSchema.safeParse({ ...device, endpoint: subscription.endpoint }).success).toBe(
      false,
    );
    expect(new Set(PUSH_PLATFORM_VALUES).size).toBe(PUSH_PLATFORM_VALUES.length);
  });
});

describe('push test contracts (S3-14b)', () => {
  it('accepts only a subscription id, never an identity or extra key', () => {
    const subscriptionId = randomUUID();
    expect(pushTestRequestSchema.parse({ subscriptionId })).toEqual({ subscriptionId });
    for (const input of [
      {},
      { subscriptionId: 'not-a-uuid' },
      { subscriptionId, userId: randomUUID() },
      { subscriptionId, sessionId: randomUUID() },
      { subscriptionId, tenantId: randomUUID() },
    ])
      expect(pushTestRequestSchema.safeParse(input).success).toBe(false);
    expect(pushTestResponseSchema.parse({ status: 'accepted' })).toEqual({ status: 'accepted' });
    expect(pushTestResponseSchema.safeParse({ status: 'accepted', statusCode: 201 }).success).toBe(
      false,
    );
  });
  it('shares the dev push error strings and cools down for 30 seconds', () => {
    expect(PUSH_TEST_COOLDOWN_S).toBe(30);
    for (const key of [
      'NOT_CONFIGURED',
      'SUBSCRIPTION_EXPIRED',
      'AUTH_REJECTED',
      'DELIVERY_FAILED',
      'TEST_COOLDOWN',
    ] as const)
      expect(PUSH_ERROR_CODES[key]).toBe(DEV_PUSH_ERROR_CODES[key]);
    expect(PUSH_ERROR_CODES.TEST_UNAVAILABLE).toBe('PUSH_TEST_UNAVAILABLE');
  });
});
