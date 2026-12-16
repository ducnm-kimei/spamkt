// Which install UI Settings shows for the current browser/device. Pure: callers pass plain
// values read in an effect, so server rendering and tests never touch browser globals. The
// deferred install prompt lives in lib/install-prompt.tsx and opens only after the user confirms.
export type InstallMode = 'installed' | 'prompt' | 'ios' | 'in-app' | 'unavailable';

export interface InstallEnv {
  readonly userAgent: string;
  readonly platform: string;
  readonly maxTouchPoints: number;
  /** Already opened from the home screen (installed). */
  readonly standalone: boolean;
  /** A deferred `beforeinstallprompt` event is held. */
  readonly hasPrompt: boolean;
}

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
  if (env.standalone) return 'installed';
  if (isInAppBrowser(env.userAgent)) return 'in-app';
  if (isIos(env)) return 'ios';
  if (env.hasPrompt) return 'prompt';
  return 'unavailable';
}
