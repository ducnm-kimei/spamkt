// Development-only push check contracts (S0-11): subscribe registers one browser subscription and
// returns an opaque handle; test sends one fixed synthetic notification to the registration that
// handle selects. No user, tenant, recipient, URL or text can be named: nothing can be targeted or
// broadcast. Real push (S3) gets its own authenticated, permission-filtered contracts.
import { z } from 'zod';

/** Longest accepted endpoint. Real ones (FCM, Apple, Mozilla, WNS) stay well under 1 KiB. */
export const DEV_PUSH_ENDPOINT_MAX = 2048;

// Browser push services (FCM: Chrome, Android, Samsung; Safari; Mozilla; WNS: Edge desktop). The
// API POSTs to the endpoint, so any other host is refused (no request makes it call a server). Not
// android.googleapis.com (web-push sends its legacy /gcm/send without VAPID) nor APNs api hosts.
const PUSH_HOSTS = ['fcm.googleapis.com', 'web.push.apple.com'];
const PUSH_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com'];
/** Lower-case DNS labels, no trailing dot. */
const DNS_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Where WHATWG URL and Node's legacy url.parse (web-push sends with it) split hosts differently. */
const AMBIGUOUS = /[\s;{}\\|^`<>]/;

/**
 * An `https:` URL on a push service host, in canonical form: the string equals its WHATWG
 * serialisation and its authority is the bare DNS host (no port, credentials or ambiguous
 * character), so every URL parser, web-push's included, connects to the host checked here.
 */
export function isPushServiceEndpoint(value: string): boolean {
  if (value.length > DEV_PUSH_ENDPOINT_MAX || !value.startsWith('https://')) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const authority = value.slice('https://'.length).split(/[/?#]/, 1)[0] ?? '';
  const host = url.hostname;
  if (url.href !== value || AMBIGUOUS.test(authority) || authority !== host) return false;
  return (
    host.length <= 253 && // longer: url.parse (web-push) yields '' and https.request dials localhost
    DNS_HOST.test(host) &&
    (PUSH_HOSTS.includes(host) || PUSH_SUFFIXES.some((end) => host.endsWith(end)))
  );
}

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Canonical base64url (unpadded or exactly padded, unused bits zero) as bytes; else undefined.
 * No Buffer: apps/web uses this file too. */
export function decodeBase64Url(text: string): Uint8Array | undefined {
  const body = text.replace(/={1,2}$/, '');
  if (body !== text && text.length % 4 !== 0) return undefined;
  if (!/^[A-Za-z0-9_-]*$/.test(body) || body.length % 4 === 1) return undefined;
  const bytes = new Uint8Array(Math.floor((body.length * 6) / 8));
  let acc = 0;
  let bits = 0;
  let i = 0;
  for (const ch of body) {
    acc = (acc << 6) | BASE64URL.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[i++] = (acc >> bits) & 0xff;
    }
    acc &= (1 << bits) - 1;
  }
  return acc === 0 ? bytes : undefined;
}

/** An uncompressed P-256 public point: 65 bytes, 0x04 first. */
function isP256Point(value: string): boolean {
  const bytes = decodeBase64Url(value);
  return bytes?.length === 65 && bytes[0] === 0x04;
}

/** PushSubscription.toJSON() as browsers send it; every other field is refused. */
export const devPushSubscriptionSchema = z.strictObject({
  endpoint: z.string().refine(isPushServiceEndpoint),
  expirationTime: z.number().nonnegative().nullable().optional(),
  keys: z.strictObject({
    p256dh: z.string().max(100).refine(isP256Point),
    /** Authentication secret: 16 bytes. */
    auth: z
      .string()
      .max(30)
      .refine((v) => decodeBase64Url(v)?.length === 16),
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
  vapidPublicKey: z.string().length(87).refine(isP256Point), // unpadded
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
  /** 401/403, VAPID JWT refused (key, server clock): kept, 502; resubscribe if the key changed. */
  AUTH_REJECTED: 'PUSH_AUTH_REJECTED',
  /** subscribe() got a subscription the contract refuses (direct callers): 400. */
  INVALID_SUBSCRIPTION: 'PUSH_SUBSCRIPTION_INVALID',
  /** A test was sent to this endpoint moments ago (any handle): 429 with Retry-After. */
  TEST_COOLDOWN: 'PUSH_TEST_COOLDOWN',
  /** The push service refused or did not answer; the registration is kept: 502. */
  DELIVERY_FAILED: 'PUSH_DELIVERY_FAILED',
} as const;
