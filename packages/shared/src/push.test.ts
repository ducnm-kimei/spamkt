import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PUSH_PLATFORM_VALUES, pushDeviceSchema, pushSubscribeRequestSchema } from './push.ts';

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
