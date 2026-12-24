// S3-14a/b; US-PUSH-02, -09; brainstorm §3.1, §3.8; CLAUDE.md invariants 1, 7.
import { z } from 'zod';
import { DEV_PUSH_ERROR_CODES, decodeBase64Url, devPushSubscriptionSchema } from './dev-push.ts';
import type { ErrorCode } from './errors.ts';

export const PUSH_DEVICE_MAX = 10;
/** API blind-index limit; real push endpoints are shorter than 1 KiB. */
export const PUSH_ENDPOINT_MAX = 1024;
export const PUSH_PLATFORM_VALUES = ['android', 'ios', 'desktop', 'other'] as const;
// The reused browser contract checks encoding/shape; this API also checks curve membership.
function isCurvePoint(value: string): boolean {
  const bytes = decodeBase64Url(value);
  if (bytes?.length !== 65 || bytes[0] !== 4) return false;
  const integer = (part: Uint8Array) =>
    BigInt(`0x${Array.from(part, (b) => b.toString(16).padStart(2, '0')).join('')}`);
  const x = integer(bytes.slice(1, 33));
  const y = integer(bytes.slice(33));
  const p = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
  const b = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
  const rhs = (x * x * x - 3n * x + b) % p;
  return x < p && y < p && (y * y) % p === (rhs + p) % p;
}
export const pushSubscribeRequestSchema = z.strictObject({
  subscription: devPushSubscriptionSchema.refine(
    (s) =>
      new TextEncoder().encode(s.endpoint).length <= PUSH_ENDPOINT_MAX &&
      isCurvePoint(s.keys.p256dh),
  ),
});
export const pushDeviceSchema = z.strictObject({
  id: z.uuid(),
  platform: z.enum(PUSH_PLATFORM_VALUES),
  deviceLabel: z.string().min(1).max(60).nullable(),
  createdAt: z.iso.datetime(),
  lastSuccessAt: z.iso.datetime().nullable(),
  current: z.boolean(),
});
export const pushDeviceListSchema = z.strictObject({
  items: z.array(pushDeviceSchema).max(PUSH_DEVICE_MAX),
  vapidPublicKey: z.string().length(87).nullable(),
});
// S12-03b: the customer portal's push state: the VAPID public key and whether THIS session has a device.
export const customerPushStatusSchema = z.strictObject({
  vapidPublicKey: z.string().length(87).nullable(),
  subscribed: z.boolean(),
});
export type CustomerPushStatus = z.infer<typeof customerPushStatusSchema>;
export type PushDevice = z.infer<typeof pushDeviceSchema>;
export type PushDeviceList = z.infer<typeof pushDeviceListSchema>;
export type PushSubscribeRequest = z.infer<typeof pushSubscribeRequestSchema>;
/** Seconds between two test pushes to one device (US-PUSH-09). */
export const PUSH_TEST_COOLDOWN_S = 30;
export const pushTestRequestSchema = z.strictObject({ subscriptionId: z.uuid() });
export const pushTestResponseSchema = z.strictObject({ status: z.literal('accepted') });
export type PushTestRequest = z.infer<typeof pushTestRequestSchema>;
export type PushTestResponse = z.infer<typeof pushTestResponseSchema>;
export const PUSH_ERROR_CODES = {
  INVALID_SUBSCRIPTION: DEV_PUSH_ERROR_CODES.INVALID_SUBSCRIPTION,
  NOT_CONFIGURED: DEV_PUSH_ERROR_CODES.NOT_CONFIGURED,
  SUBSCRIPTION_EXPIRED: DEV_PUSH_ERROR_CODES.SUBSCRIPTION_EXPIRED,
  AUTH_REJECTED: DEV_PUSH_ERROR_CODES.AUTH_REJECTED,
  DELIVERY_FAILED: DEV_PUSH_ERROR_CODES.DELIVERY_FAILED,
  TEST_COOLDOWN: DEV_PUSH_ERROR_CODES.TEST_COOLDOWN,
  /** The cooldown store (Redis) failed: refused, never sent without the limit (503). */
  TEST_UNAVAILABLE: 'PUSH_TEST_UNAVAILABLE',
  // S3-15e2; US-PUSH-05, -07; brainstorm §3.9; invariants 1, 7, 10.
  METRIC_UNAVAILABLE: 'PUSH_METRIC_UNAVAILABLE',
} as const satisfies Record<string, ErrorCode>;

export const PUSH_SETTING_KINDS = ['message', 'queue', 'mention', 'assigned', 'sla'] as const;
export const SHIFT_PUSH_KINDS = [
  'time_off_requested',
  'time_off_decided',
  'shift_changed',
  'appointments_affected',
] as const;
// S6-11a: campaign approval and auto-pause notices.
export const CAMPAIGN_PUSH_KINDS = [
  'campaign_pending_approval',
  'campaign_decided',
  'campaign_auto_paused',
  // S7-12: continuous campaigns: 3 days before ends_at (once per ends_at) and when it ended.
  'campaign_ending',
  'campaign_ended',
] as const;
export const INVENTORY_PUSH_KINDS = ['inventory_alert'] as const;
export const PUSH_DISABLEABLE_KINDS = [
  ...PUSH_SETTING_KINDS,
  ...SHIFT_PUSH_KINDS,
  ...CAMPAIGN_PUSH_KINDS,
  ...INVENTORY_PUSH_KINDS,
] as const;
export const APPOINTMENT_PUSH_KINDS = [
  'appointment_pending',
  'appointment_pending_overdue',
  'appointment_assigned',
  'appointment_proposal_failed',
] as const;
// S12-03a: customer-facing appointment push kinds (portal Web Push). Closed list, ids and kind
// only in jobs and payloads; never part of a staff, setting or campaign list.
export const CUSTOMER_PUSH_KINDS = [
  'appointment_confirmed',
  'appointment_rescheduled',
  'appointment_proposed',
  'appointment_rejected',
  'appointment_cancelled',
  'appointment_reminder',
] as const;
export type CustomerPushKind = (typeof CUSTOMER_PUSH_KINDS)[number];
// S3-15e2; US-PUSH-05, -07; brainstorm §3.9; invariants 1, 7, 10: no identity fields.
export const pushOpenedRequestSchema = z.strictObject({ kind: z.enum(PUSH_SETTING_KINDS) });
export type PushOpenedRequest = z.infer<typeof pushOpenedRequestSchema>;
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const notificationSettingsSchema = z
  .strictObject({
    pushEnabled: z.boolean(),
    kindsDisabled: z
      .array(z.enum(PUSH_DISABLEABLE_KINDS))
      .max(PUSH_DISABLEABLE_KINDS.length)
      .refine((values) => new Set(values).size === values.length),
    quietEnabled: z.boolean(),
    quietStart: hhmm.nullable(),
    quietEnd: hhmm.nullable(),
  })
  .refine(
    (v) =>
      !v.quietEnabled ||
      (v.quietStart !== null && v.quietEnd !== null && v.quietStart !== v.quietEnd),
  );
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;
export const NOTIFICATION_SETTINGS_DEFAULTS: NotificationSettings = {
  pushEnabled: true,
  kindsDisabled: [],
  quietEnabled: false, // Q-06 safe proposal, not settled.
  quietStart: null,
  quietEnd: null,
};
/** Fixed UTC+7 wall-clock minutes in Asia/Ho_Chi_Minh (no DST), start inclusive, end exclusive. */
export function inQuietHours(
  s: Pick<NotificationSettings, 'quietEnabled' | 'quietStart' | 'quietEnd'>,
  at: Date,
): boolean {
  if (!s.quietEnabled || s.quietStart === null || s.quietEnd === null) return false;
  const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
  const m = ((at.getUTCHours() + 7) % 24) * 60 + at.getUTCMinutes();
  const start = minutes(s.quietStart);
  const end = minutes(s.quietEnd);
  return start < end ? start <= m && m < end : start > end && (m >= start || m < end);
}
export const PUSH_PRIVACY_DEFAULT = true; // Q-13 safe proposal, not settled.
/** Missing or malformed stored privacy fails closed. */
export function effectivePushPrivacy(settings: unknown): boolean {
  const parsed = z.object({ push: z.object({ privacyMode: z.boolean() }) }).safeParse(settings);
  return parsed.success ? parsed.data.push.privacyMode : PUSH_PRIVACY_DEFAULT;
}
