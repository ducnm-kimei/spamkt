// Development-only push check contracts (S0-11): POST /api/dev/push/subscribe registers one browser
// subscription and returns an opaque handle; POST /api/dev/push/test sends one fixed synthetic
// notification to the registration that handle selects. Nothing here names a user, tenant,
// recipient, URL or message text: these diagnostics can never target or broadcast to anyone else.
// Real push (S3) gets its own authenticated, permission-filtered contracts; never reuse these.
import { z } from 'zod';

/** Longest accepted endpoint. Real ones (FCM, Apple, Mozilla, WNS) stay well under 1 KiB. */
export const DEV_PUSH_ENDPOINT_MAX = 2048;

// Hosts of the browser push services (Chrome/Edge-Android/Samsung: FCM; Safari/iOS: Apple;
// Firefox: Mozilla; Edge desktop: WNS). The API POSTs to the endpoint, so any other host is refused
// rather than letting a request make the API call an arbitrary server.
const PUSH_SERVICE_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'web.push.apple.com'];
const PUSH_SERVICE_SUFFIXES = [
  '.push.apple.com',
  '.push.services.mozilla.com',
  '.notify.windows.com',
];

/** True for an `https:` URL on a known push service host, default port, without credentials. */
export function isPushServiceEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') {
    return false;
  }
  const host = url.hostname;
  return (
    PUSH_SERVICE_HOSTS.includes(host) || PUSH_SERVICE_SUFFIXES.some((end) => host.endsWith(end))
  );
}

/** base64url of `bytes` bytes, unpadded as browsers send it (padding tolerated). */
const base64Url = (chars: number, pad: number) =>
  z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${chars}}={0,${pad}}$`));

/** PushSubscription.toJSON() as browsers send it; every other field is refused. */
export const devPushSubscriptionSchema = z.strictObject({
  endpoint: z.string().max(DEV_PUSH_ENDPOINT_MAX).refine(isPushServiceEndpoint),
  expirationTime: z.number().nonnegative().nullable().optional(),
  keys: z.strictObject({
    /** Uncompressed P-256 public key: 65 bytes. */
    p256dh: base64Url(87, 1),
    /** Authentication secret: 16 bytes. */
    auth: base64Url(22, 2),
  }),
});
export type DevPushSubscription = z.infer<typeof devPushSubscriptionSchema>;

/** Opaque registration handle: 32 random bytes in unpadded base64url. */
export const devPushHandleSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const devPushSubscribeRequestSchema = z.strictObject({
  subscription: devPushSubscriptionSchema,
});
export type DevPushSubscribeRequest = z.infer<typeof devPushSubscribeRequestSchema>;

export const devPushSubscribeResponseSchema = z.strictObject({
  handle: devPushHandleSchema,
  /** When the registration is forgotten (also lost on any API restart): register again. */
  expiresAt: z.iso.datetime(),
  /** The VAPID public key the subscription must have been created with (applicationServerKey). */
  vapidPublicKey: base64Url(87, 0),
});
export type DevPushSubscribeResponse = z.infer<typeof devPushSubscribeResponseSchema>;

/** The handle only: no recipient, content, URL or endpoint can be supplied. */
export const devPushTestRequestSchema = z.strictObject({ handle: devPushHandleSchema });
export type DevPushTestRequest = z.infer<typeof devPushTestRequestSchema>;

/** The push service accepted the notification (delivery to the device is not observable). */
export const devPushTestResponseSchema = z.strictObject({ status: z.literal('accepted') });
export type DevPushTestResponse = z.infer<typeof devPushTestResponseSchema>;

/** Business codes of the diagnostic endpoints' problems (apps/web translates them). */
export const DEV_PUSH_ERROR_CODES = {
  /** Push is not configured (no PUSH_VAPID_* in development): 503. */
  NOT_CONFIGURED: 'PUSH_NOT_CONFIGURED',
  /** Unknown, expired or replaced handle, or the API restarted: 404, register again. */
  REGISTRATION_NOT_FOUND: 'PUSH_REGISTRATION_NOT_FOUND',
  /** The push service reported the subscription gone (404/410); it was removed: 410. */
  SUBSCRIPTION_EXPIRED: 'PUSH_SUBSCRIPTION_EXPIRED',
  /** A test was sent to this handle moments ago: 429 with Retry-After. */
  TEST_COOLDOWN: 'PUSH_TEST_COOLDOWN',
  /** The push service refused or did not answer; the registration is kept: 502. */
  DELIVERY_FAILED: 'PUSH_DELIVERY_FAILED',
} as const;
