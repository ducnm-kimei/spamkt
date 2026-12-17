import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEV_PUSH_ERROR_CODES } from './dev-push.ts';
import { NOTIFICATION_KINDS, PUSH_SETTING_KINDS } from './index.ts';
import {
  APPOINTMENT_PUSH_KINDS,
  CAMPAIGN_PUSH_KINDS,
  CUSTOMER_PUSH_KINDS,
  customerPushStatusSchema,
  PUSH_ERROR_CODES,
  NOTIFICATION_SETTINGS_DEFAULTS,
  notificationSettingsSchema,
  inQuietHours,
  effectivePushPrivacy,
  PUSH_PRIVACY_DEFAULT,
  PUSH_PLATFORM_VALUES,
  PUSH_TEST_COOLDOWN_S,
  pushDeviceSchema,
  pushSubscribeRequestSchema,
  pushOpenedRequestSchema,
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

describe('personal notification settings (S3-14c)', () => {
  it('exports push settings kinds separately from chat notification kinds through the barrel', () => {
    expect(PUSH_SETTING_KINDS).toEqual(['message', 'queue', 'mention', 'assigned', 'sla']);
    expect(NOTIFICATION_KINDS.slice(0, 4)).toEqual(['mention', 'assigned', 'queue', 'sla']);
  });
  const overnight = { quietEnabled: true, quietStart: '22:00', quietEnd: '07:00' };
  it.each([
    ['2026-11-11T14:59:00Z', false], // 21:59 VN
    ['2026-11-11T15:00:00Z', true],
    ['2026-11-11T16:30:00Z', true],
    ['2026-11-11T17:00:00Z', true],
    ['2026-11-11T23:59:00Z', true],
    ['2026-11-12T00:00:00Z', false],
    ['2026-11-12T05:00:00Z', false],
    ['2026-11-11T15:30:00Z', true], // UTC+7, independent of process TZ
  ])('overnight at %s -> %s', (at, expected) => {
    expect(inQuietHours(overnight, new Date(at))).toBe(expected);
    expect(inQuietHours({ ...overnight, quietEnabled: false }, new Date(at))).toBe(false);
  });
  it.each([
    ['2026-11-11T05:59:00Z', false],
    ['2026-11-11T06:00:00Z', true],
    ['2026-11-11T06:59:00Z', true],
    ['2026-11-11T07:00:00Z', false],
  ])('same-day at %s -> %s', (at, expected) => {
    expect(
      inQuietHours({ quietEnabled: true, quietStart: '13:00', quietEnd: '14:00' }, new Date(at)),
    ).toBe(expected);
  });
  it.each([{ quietStart: null }, { quietEnd: null }, { quietStart: null, quietEnd: null }])(
    'missing time is not quiet: %j',
    (times) => {
      expect(inQuietHours({ ...overnight, ...times }, new Date('2026-11-11T15:30:00Z'))).toBe(
        false,
      );
    },
  );
  it.each([
    { quietEnabled: true },
    { quietEnabled: true, quietStart: '22:00' },
    { quietEnabled: true, quietStart: '22:00', quietEnd: '22:00' },
    { quietStart: '24:00' },
    { quietStart: '7:00' },
    { kindsDisabled: ['unknown'] },
    { kindsDisabled: ['message', 'message'] },
    { kindsDisabled: ['shift_changed', 'shift_changed'] },
    { userId: randomUUID() },
    { quietMode: 'shift' },
  ])('refuses invalid settings %j', (change) => {
    expect(
      notificationSettingsSchema.safeParse({ ...NOTIFICATION_SETTINGS_DEFAULTS, ...change })
        .success,
    ).toBe(false);
  });
  const allDisableable = [
    'message',
    'queue',
    'mention',
    'assigned',
    'sla',
    'time_off_requested',
    'time_off_decided',
    'shift_changed',
    'appointments_affected',
    'campaign_pending_approval',
    'campaign_decided',
    'campaign_auto_paused',
    'campaign_ending',
    'campaign_ended',
    'inventory_alert',
  ];
  it('accepts all fifteen disableable kinds', () => {
    const settings = { ...NOTIFICATION_SETTINGS_DEFAULTS, kindsDisabled: allDisableable };
    expect(notificationSettingsSchema.parse(settings)).toEqual(settings);
  });
  it('enforces the fifteen-entry limit', () => {
    const parsed = notificationSettingsSchema.safeParse({
      ...NOTIFICATION_SETTINGS_DEFAULTS,
      kindsDisabled: [...allDisableable, 'message'],
    });
    expect(parsed.error?.issues).toContainEqual(
      expect.objectContaining({ code: 'too_big', maximum: 15, path: ['kindsDisabled'] }),
    );
  });
  it('defaults to push on and quiet hours off, accepting null times', () => {
    expect(notificationSettingsSchema.parse(NOTIFICATION_SETTINGS_DEFAULTS)).toEqual({
      pushEnabled: true,
      kindsDisabled: [],
      quietEnabled: false,
      quietStart: null,
      quietEnd: null,
    });
    expect(
      notificationSettingsSchema.safeParse({
        ...NOTIFICATION_SETTINGS_DEFAULTS,
        quietStart: '22:00',
        quietEnd: '07:00',
      }).success,
    ).toBe(true);
  });
});

describe('tenant push privacy fails closed', () => {
  it.each([undefined, null, {}, { push: 'x' }, { push: { privacyMode: 'false' } }, { push: null }])(
    'defaults to true for %j',
    (settings) => {
      expect(effectivePushPrivacy(settings)).toBe(true);
    },
  );
  it('honors only booleans', () => {
    expect(PUSH_PRIVACY_DEFAULT).toBe(true);
    expect(effectivePushPrivacy({ push: { privacyMode: false } })).toBe(false);
    expect(effectivePushPrivacy({ push: { privacyMode: true } })).toBe(true);
  });
});

// S3-15e2; US-PUSH-05, -07; brainstorm §3.9; invariants 1, 7, 10: counts only.
describe('push opened contract', () => {
  it.each(PUSH_SETTING_KINDS)('accepts %s', (kind) => {
    expect(pushOpenedRequestSchema.parse({ kind })).toEqual({ kind });
  });
  it.each([
    {},
    { kind: 'diagnostic' },
    { kind: 'shift_changed' },
    { kind: 'message', tenantId: randomUUID() },
  ])('rejects missing, unsupported or extra fields: %j', (input) => {
    expect(pushOpenedRequestSchema.safeParse(input).success).toBe(false);
  });
  it('exports a stable unavailable code', () => {
    expect(PUSH_ERROR_CODES.METRIC_UNAVAILABLE).toBe('PUSH_METRIC_UNAVAILABLE');
  });
});

describe('customer push kinds (S12-03a)', () => {
  it('is exactly the six customer appointment kinds', () => {
    expect([...CUSTOMER_PUSH_KINDS]).toEqual([
      'appointment_confirmed',
      'appointment_rescheduled',
      'appointment_proposed',
      'appointment_rejected',
      'appointment_cancelled',
      'appointment_reminder',
    ]);
  });
  it('shares no kind with the staff, setting or campaign lists', () => {
    const others = new Set<string>([
      ...APPOINTMENT_PUSH_KINDS,
      ...PUSH_SETTING_KINDS,
      ...CAMPAIGN_PUSH_KINDS,
    ]);
    expect(CUSTOMER_PUSH_KINDS.filter((kind) => others.has(kind))).toEqual([]);
  });
});

describe('customer push status contract (S12-03b)', () => {
  const key = randomBytes(65).toString('base64url');
  it('accepts a 87-character VAPID key or null with the subscribed flag', () => {
    expect(key).toHaveLength(87);
    expect(customerPushStatusSchema.parse({ vapidPublicKey: key, subscribed: true })).toEqual({
      vapidPublicKey: key,
      subscribed: true,
    });
    expect(
      customerPushStatusSchema.safeParse({ vapidPublicKey: null, subscribed: false }).success,
    ).toBe(true);
  });
  it('refuses an extra key, a wrong key length and a missing field', () => {
    for (const bad of [
      { vapidPublicKey: key, subscribed: true, endpoint: 'https://push.example/x' },
      { vapidPublicKey: key.slice(1), subscribed: true },
      { vapidPublicKey: `${key}A`, subscribed: true },
      { vapidPublicKey: key },
      { subscribed: true },
      { vapidPublicKey: key, subscribed: 'yes' },
    ]) {
      expect(
        customerPushStatusSchema.safeParse(bad).success,
        JSON.stringify(Object.keys(bad)),
      ).toBe(false);
    }
  });
});
