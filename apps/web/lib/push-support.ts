// Web Push capability detection (S0-11f), ported from WSM ref/push-support.ts. It reads only the
// browser objects it is given, never globals: server rendering has none, and tests inject them.
import { decodeBase64Url, devPushSubscribeResponseSchema } from '@spamkt/shared';

export type PushSupportReason = 'ios_needs_install' | 'insecure' | 'unsupported' | 'denied';
export type PushSupport = { ok: true } | { ok: false; reason: PushSupportReason };

/** The parts of `window` the check reads. */
export interface PushSupportEnv {
  readonly navigator: {
    readonly userAgent?: string;
    readonly platform?: string;
    readonly maxTouchPoints?: number;
    readonly standalone?: boolean; // iOS Safari only
    readonly serviceWorker?: unknown;
  };
  readonly isSecureContext?: boolean;
  readonly matchMedia?: (query: string) => { readonly matches: boolean };
  readonly PushManager?: unknown;
  readonly Notification?: { readonly permission: NotificationPermission };
}

/** iPhone, iPod, iPad, and iPadOS 13+ that reports itself as a Mac but has a touch screen. */
export function isIos(navigator: PushSupportEnv['navigator']): boolean {
  return (
    /iP(?:hone|ad|od)/.test(navigator.userAgent ?? '') ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1)
  );
}

/** Opened from the home screen (installed PWA) rather than in a browser tab. */
export function isStandalone(env: PushSupportEnv): boolean {
  return (
    env.matchMedia?.('(display-mode: standalone)').matches === true ||
    env.navigator.standalone === true
  );
}

/**
 * iOS (16.4+) exposes Web Push only to a PWA added to the home screen; in Safari the APIs are
 * simply absent. So the install condition is checked BEFORE any capability: capability-first
 * would say "unsupported" and send the user to another browser instead of installing the app.
 */
export function detectPushSupport(env: PushSupportEnv): PushSupport {
  if (isIos(env.navigator) && !isStandalone(env)) return { ok: false, reason: 'ios_needs_install' };
  // Push needs https (http://*.localhost counts as secure in browsers).
  if (env.isSecureContext !== true) return { ok: false, reason: 'insecure' };
  if (!env.navigator.serviceWorker || !env.PushManager || !env.Notification) {
    return { ok: false, reason: 'unsupported' };
  }
  if (env.Notification.permission === 'denied') return { ok: false, reason: 'denied' };
  return { ok: true };
}

/** The VAPID public key as pushManager.subscribe wants it: a 65-byte uncompressed P-256 point. */
export function applicationServerKey(publicKey: string): Uint8Array<ArrayBuffer> | undefined {
  const bytes = decodeBase64Url(publicKey);
  if (bytes?.length !== 65 || bytes[0] !== 0x04) return undefined;
  return new Uint8Array(bytes);
}

/** The API's form of the key (shared contract): canonical unpadded base64url, 87 characters, of a
 * P-256 point. A padded key the API would refuse is refused here too. */
const vapidKeySchema = devPushSubscribeResponseSchema.shape.vapidPublicKey;

/** PUSH_VAPID_PUBLIC_KEY when it is a usable key (unset or malformed: push not configured). Server
 * only: the page passes this public value, and nothing else, to the browser. */
export function vapidPublicKeyFrom(env: Record<string, string | undefined>): string | undefined {
  const value = env.PUSH_VAPID_PUBLIC_KEY?.trim();
  return value && vapidKeySchema.safeParse(value).success ? value : undefined;
}

/** True when an existing subscription was made with this key (a new key needs a new one). */
export function sameKey(existing: ArrayBuffer | null | undefined, key: Uint8Array): boolean {
  if (!existing || existing.byteLength !== key.length) return false;
  const bytes = new Uint8Array(existing);
  return bytes.every((byte, i) => byte === key[i]);
}

// S3-19c (US-PUSH-01, -02; brainstorm §3.4; invariant 10): the platform and onboarding screen the
// push guide shows, from the same injected browser objects (never globals).
export type PushPlatform = 'ios' | 'android' | 'desktop';

export function pushPlatform(navigator: PushSupportEnv['navigator']): PushPlatform {
  if (isIos(navigator)) return 'ios';
  return /Android/i.test(navigator.userAgent ?? '') ? 'android' : 'desktop';
}

export type OnboardingScreen =
  'android' | 'ios_installed' | 'desktop' | 'ios_install' | 'denied' | 'unsupported' | 'insecure';

/** The wireframe screen for this browser, in detectPushSupport's order (install first on iOS). */
export function onboardingScreen(env: PushSupportEnv): OnboardingScreen {
  const support = detectPushSupport(env);
  if (!support.ok) return support.reason === 'ios_needs_install' ? 'ios_install' : support.reason;
  const platform = pushPlatform(env.navigator);
  return platform === 'ios' ? 'ios_installed' : platform;
}
