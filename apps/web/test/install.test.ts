import { describe, expect, it } from 'vitest';
import { installMode, type InstallEnv } from '../lib/install';

const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const IPAD_DESKTOP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const FIREFOX_DESKTOP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0';

function env(overrides: Partial<InstallEnv>): InstallEnv {
  return {
    userAgent: ANDROID_CHROME,
    platform: 'Linux armv8l',
    maxTouchPoints: 5,
    standalone: false,
    hasPrompt: false,
    ...overrides,
  };
}

describe('installMode', () => {
  it.each([
    ['already standalone', env({ standalone: true, hasPrompt: true }), 'installed'],
    ['iPhone Safari', env({ userAgent: IPHONE_SAFARI, platform: 'iPhone' }), 'ios'],
    ['iPadOS as a Mac with touch', env({ userAgent: IPAD_DESKTOP, platform: 'MacIntel' }), 'ios'],
    [
      'iPhone Zalo',
      env({ userAgent: `${IPHONE_SAFARI} ZaloTheme/light ZaloLanguage/vn`, platform: 'iPhone' }),
      'in-app',
    ],
    [
      'Android Zalo',
      env({ userAgent: `${ANDROID_CHROME} Zalo android/12345`, hasPrompt: true }),
      'in-app',
    ],
    ['Facebook FBAN', env({ userAgent: `${IPHONE_SAFARI} [FBAN/FBIOS;FBAV/470.0]` }), 'in-app'],
    [
      'Facebook FBAV',
      env({ userAgent: `${ANDROID_CHROME} [FB_IAB/FB4A;FBAV/470.0.0.0;]` }),
      'in-app',
    ],
    ['Messenger', env({ userAgent: `${ANDROID_CHROME} Messenger/450.0` }), 'in-app'],
    ['Android Chrome with a prompt', env({ hasPrompt: true }), 'prompt'],
    ['Android Chrome without a prompt', env({ hasPrompt: false }), 'unavailable'],
    [
      'Firefox desktop',
      env({ userAgent: FIREFOX_DESKTOP, platform: 'Win32', maxTouchPoints: 0 }),
      'unavailable',
    ],
  ] as const)('%s → %s', (_name, input, expected) => {
    expect(installMode(input)).toBe(expected);
  });
});
