// S3-19c (US-PUSH-01, -02; brainstorm §3.4; invariant 10): which onboarding screen a browser gets.
// Every browser object is a plain fake; nothing reaches a push service.
import { describe, expect, it } from 'vitest';
import {
  onboardingScreen,
  pushPlatform,
  type OnboardingScreen,
  type PushSupportEnv,
} from '../lib/push-support';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140 Mobile';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140';

function browser(overrides: Partial<PushSupportEnv> = {}, nav: object = {}): PushSupportEnv {
  return {
    isSecureContext: true,
    matchMedia: () => ({ matches: false }),
    PushManager: class {},
    Notification: { permission: 'default' },
    ...overrides,
    navigator: { userAgent: ANDROID, serviceWorker: {}, ...nav },
  };
}

describe('onboardingScreen', () => {
  it.each<[string, PushSupportEnv, OnboardingScreen]>([
    [
      'iPhone Safari, not installed',
      browser(
        { PushManager: undefined, Notification: undefined },
        { userAgent: IPHONE, serviceWorker: undefined },
      ),
      'ios_install',
    ],
    [
      'iPhone home-screen app with the push APIs',
      browser({ matchMedia: () => ({ matches: true }) }, { userAgent: IPHONE }),
      'ios_installed',
    ],
    [
      'iPadOS reporting MacIntel with touch, not installed',
      browser({}, { userAgent: MAC, platform: 'MacIntel', maxTouchPoints: 5 }),
      'ios_install',
    ],
    ['Android Chrome with the push APIs', browser(), 'android'],
    ['desktop Chrome with the push APIs', browser({}, { userAgent: WINDOWS }), 'desktop'],
    ['notifications denied', browser({ Notification: { permission: 'denied' } }), 'denied'],
    ['no PushManager', browser({ PushManager: undefined }), 'unsupported'],
    ['insecure page (not iOS)', browser({ isSecureContext: false }), 'insecure'],
  ])('%s -> %s', (_case, env, screen) => {
    expect(onboardingScreen(env)).toBe(screen);
  });
});

describe('pushPlatform', () => {
  it.each([
    [{ userAgent: IPHONE }, 'ios'],
    [{ userAgent: MAC, platform: 'MacIntel', maxTouchPoints: 5 }, 'ios'],
    [{ userAgent: ANDROID }, 'android'],
    [{ userAgent: MAC, platform: 'MacIntel', maxTouchPoints: 0 }, 'desktop'],
    [{ userAgent: WINDOWS }, 'desktop'],
    [{}, 'desktop'],
  ] as const)('%o -> %s', (navigator, platform) => {
    expect(pushPlatform(navigator)).toBe(platform);
  });
});
