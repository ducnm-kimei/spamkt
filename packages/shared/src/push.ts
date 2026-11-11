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
} as const satisfies Record<string, ErrorCode>;
