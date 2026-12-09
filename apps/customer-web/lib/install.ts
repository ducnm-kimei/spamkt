// Which install invitation the home page shows (S10-05h). Pure: the banner reads the browser in an
// effect and passes plain values here, so server rendering and tests never touch a global. The only
// thing stored is the "Để sau" time mark: a number, no personal data.
import { storageKey } from './pwa-registration';

export const INSTALL_DISMISS_KEY = storageKey('install-dismissed');
/** "Để sau" hides the invitation for seven days. */
export const DISMISS_MS = 7 * 24 * 60 * 60 * 1000;

export type InstallMode = 'none' | 'chromium' | 'ios' | 'in-app';

export interface InstallEnv {
  readonly userAgent: string;
  readonly platform: string;
  readonly maxTouchPoints: number;
  /** Already opened from the home screen (installed). */
  readonly standalone: boolean;
  /** A deferred `beforeinstallprompt` event is held. */
  readonly hasPrompt: boolean;
  readonly dismissedAt: number | null;
  readonly now: number;
}

type DismissStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** Zalo and Facebook/Messenger open links in their own web view, which cannot install a PWA. */
export function isInAppBrowser(userAgent: string): boolean {
  return /Zalo/i.test(userAgent) || /FBAN|FBAV|FB_IAB|FBIOS|Messenger/.test(userAgent);
}

/** iPhone, iPod, iPad, and iPadOS 13+ that reports itself as a Mac but has a touch screen. */
export function isIos(navigator: {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
}): boolean {
  return (
    /iP(?:hone|ad|od)/.test(navigator.userAgent ?? '') ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1)
  );
}

export function installMode(env: InstallEnv): InstallMode {
  if (env.standalone) return 'none';
  if (env.dismissedAt !== null && env.now - env.dismissedAt < DISMISS_MS) return 'none';
  if (isInAppBrowser(env.userAgent)) return 'in-app';
  if (isIos(env)) return 'ios';
  if (env.hasPrompt) return 'chromium';
  return 'none';
}

/** The stored "Để sau" mark, or null when absent, malformed, in the future or unreadable. */
export function readDismissed(storage: DismissStorage, now: number): number | null {
  try {
    const raw = storage.getItem(INSTALL_DISMISS_KEY);
    if (raw === null || !/^\d+$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value <= now ? value : null;
  } catch {
    return null;
  }
}

export function writeDismissed(storage: DismissStorage, now: number): void {
  try {
    storage.setItem(INSTALL_DISMISS_KEY, String(now));
  } catch {
    // Private mode or a full quota: the invitation simply shows again next time.
  }
}
