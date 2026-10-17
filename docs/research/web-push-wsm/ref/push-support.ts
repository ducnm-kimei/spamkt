export type PushSupport =
  | { ok: true }
  | { ok: false; reason: 'unsupported' | 'ios_needs_install' | 'denied' };

/**
 * Why this is a function taking `w` rather than reading globals: vitest runs
 * `environment: "node"` here, where `window`, `navigator` and `Notification` are all
 * undefined. A version that read the globals would test nothing at all — it would return
 * the same answer no matter what the branch logic said.
 *
 * iOS gates Web Push behind "Add to Home Screen": PushManager is absent in Safari on iOS
 * and present once the same page runs as a standalone web app. Measured on iPhone 14 Pro /
 * iOS 27, 2026-09-18: tapping a naive toggle in Safari threw
 * `ReferenceError: Can't find variable: Notification`, which says nothing about the cause.
 * Saying it plainly is the whole point — a silent no-op button is how this feature dies in
 * the field.
 */
export function detectPushSupport(w: Window & typeof globalThis): PushSupport {
  const ua = w.navigator?.userAgent || '';
  const isIOS =
    /iP(hone|ad|od)/.test(ua) ||
    // iPadOS 13+ reports itself as a Mac; the touch-point count is the usual tell.
    (w.navigator?.platform === 'MacIntel' && (w.navigator as any)?.maxTouchPoints > 1);

  const standalone =
    w.matchMedia?.('(display-mode: standalone)')?.matches === true ||
    (w.navigator as any)?.standalone === true;

  // Checked BEFORE the capability probe: on iOS-in-Safari the capabilities are genuinely
  // absent, so a capability-first order would report 'unsupported' and send the user
  // looking for a different browser instead of installing the app.
  if (isIOS && !standalone) return { ok: false, reason: 'ios_needs_install' };

  if (!('serviceWorker' in (w.navigator || {})) || !('PushManager' in w)) {
    return { ok: false, reason: 'unsupported' };
  }

  // (w as any).Notification, not the global: see the note above about environment: node.
  const N = (w as any).Notification;
  if (!N) return { ok: false, reason: 'unsupported' };
  if (N.permission === 'denied') return { ok: false, reason: 'denied' };
  return { ok: true };
}
