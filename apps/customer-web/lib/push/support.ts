// Web Push capability detection for the customer app (S12-05a). Pure: it reads only the browser
// objects it is given. Only browserSupportEnv() touches globals (call it from an effect).
import { decodeBase64Url } from '@spamkt/shared';
import { DISMISS_MS, isInAppBrowser, isIos } from '../install';
import { storageKey } from '../pwa-registration';

export type PushSupportReason =
  'in_app' | 'ios_needs_install' | 'insecure' | 'unsupported' | 'denied';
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

/** Opened from the home screen (installed PWA) rather than in a browser tab. */
export function isStandalone(env: PushSupportEnv): boolean {
  return (
    env.matchMedia?.('(display-mode: standalone)').matches === true ||
    env.navigator.standalone === true
  );
}

/** The order of the checks is the contract: web views cannot install or push at all, and iOS needs
 * the install step before any capability exists. */
export function detectPushSupport(env: PushSupportEnv): PushSupport {
  if (isInAppBrowser(env.navigator.userAgent ?? '')) return { ok: false, reason: 'in_app' };
  if (isIos(env.navigator) && !isStandalone(env)) return { ok: false, reason: 'ios_needs_install' };
  if (env.isSecureContext !== true) return { ok: false, reason: 'insecure' };
  if (!env.navigator.serviceWorker || !env.PushManager || !env.Notification) {
    return { ok: false, reason: 'unsupported' };
  }
  if (env.Notification.permission === 'denied') return { ok: false, reason: 'denied' };
  return { ok: true };
}

export type PushScreen =
  | 'android'
  | 'ios_installed'
  | 'desktop'
  | 'ios_install'
  | 'in_app'
  | 'denied'
  | 'unsupported'
  | 'insecure';

export function pushScreen(env: PushSupportEnv): PushScreen {
  const support = detectPushSupport(env);
  if (!support.ok) return support.reason === 'ios_needs_install' ? 'ios_install' : support.reason;
  if (isIos(env.navigator)) return 'ios_installed';
  return /Android/i.test(env.navigator.userAgent ?? '') ? 'android' : 'desktop';
}

/** The VAPID public key as pushManager.subscribe wants it: a 65-byte uncompressed P-256 point. */
export function applicationServerKey(publicKey: string): Uint8Array<ArrayBuffer> | undefined {
  const bytes = decodeBase64Url(publicKey);
  if (bytes?.length !== 65 || bytes[0] !== 0x04) return undefined;
  return new Uint8Array(bytes);
}

/** True when an existing subscription was made with this key. */
export function sameKey(existing: ArrayBuffer | null | undefined, key: Uint8Array): boolean {
  if (!existing || existing.byteLength !== key.length) return false;
  const bytes = new Uint8Array(existing);
  return bytes.every((byte, i) => byte === key[i]);
}

export const PUSH_DISMISS_KEY = storageKey('push-dismissed');

/** The stored "Để sau" mark, or null when absent, malformed, in the future or unreadable. */
export function readPushDismissed(storage: Pick<Storage, 'getItem'>, now: number): number | null {
  try {
    const raw = storage.getItem(PUSH_DISMISS_KEY);
    if (raw === null || !/^\d+$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value <= now ? value : null;
  } catch {
    return null;
  }
}

export function writePushDismissed(storage: Pick<Storage, 'setItem'>, now: number): void {
  try {
    storage.setItem(PUSH_DISMISS_KEY, String(now));
  } catch {
    // Private mode or a full quota: the invitation simply shows again.
  }
}

export function pushInviteVisible(input: {
  standalone: boolean;
  support: PushSupport;
  permission: NotificationPermission;
  dismissedAt: number | null;
  now: number;
}): boolean {
  return (
    input.standalone &&
    input.support.ok &&
    input.permission === 'default' &&
    (input.dismissedAt === null || input.now - input.dismissedAt >= DISMISS_MS)
  );
}

/** The one place that reads browser globals. */
export function browserSupportEnv(): PushSupportEnv {
  if (typeof window === 'undefined') return { navigator: {} };
  const g = globalThis as { PushManager?: unknown; Notification?: PushSupportEnv['Notification'] };
  return {
    navigator: window.navigator as PushSupportEnv['navigator'],
    isSecureContext: window.isSecureContext,
    matchMedia: window.matchMedia?.bind(window),
    PushManager: g.PushManager,
    Notification: g.Notification,
  };
}
