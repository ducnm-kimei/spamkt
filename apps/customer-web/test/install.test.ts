import { describe, expect, it } from 'vitest';
import {
  DISMISS_MS,
  INSTALL_DISMISS_KEY,
  installMode,
  readDismissed,
  writeDismissed,
  type InstallEnv,
} from '../lib/install';

const NOW = 1_800_000_000_000;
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
    dismissedAt: null,
    now: NOW,
    ...overrides,
  };
}

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe('installMode', () => {
  it.each([
    ['standalone', env({ standalone: true, hasPrompt: true }), 'none'],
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
    ['Android Chrome with a prompt', env({ hasPrompt: true }), 'chromium'],
    ['Android Chrome without a prompt', env({ hasPrompt: false }), 'none'],
    [
      'Firefox desktop',
      env({ userAgent: FIREFOX_DESKTOP, platform: 'Win32', maxTouchPoints: 0 }),
      'none',
    ],
  ] as const)('%s → %s', (_name, input, expected) => {
    expect(installMode(input)).toBe(expected);
  });

  it('stays hidden until seven days after "Để sau"', () => {
    expect(DISMISS_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(installMode(env({ hasPrompt: true, dismissedAt: NOW - (DISMISS_MS - 1) }))).toBe('none');
    expect(installMode(env({ hasPrompt: true, dismissedAt: NOW - DISMISS_MS }))).toBe('chromium');
  });
});

describe('dismissal storage', () => {
  it('uses the customer storage namespace', () => {
    expect(INSTALL_DISMISS_KEY).toBe('khach:install-dismissed');
  });

  it('reads a valid past mark', () => {
    expect(readDismissed(memoryStorage({ [INSTALL_DISMISS_KEY]: String(NOW - 5) }), NOW)).toBe(
      NOW - 5,
    );
    expect(readDismissed(memoryStorage(), NOW)).toBeNull();
  });

  it.each(['abc', '-1', String(NOW + 1), '1.5', '', '1e3', 'Infinity'])('ignores %j', (raw) => {
    expect(readDismissed(memoryStorage({ [INSTALL_DISMISS_KEY]: raw }), NOW)).toBeNull();
  });

  it('treats a throwing storage as no mark and never throws when writing', () => {
    const broken = {
      getItem: (): string | null => {
        throw new Error('denied');
      },
      setItem: (): void => {
        throw new Error('quota');
      },
    };
    expect(readDismissed(broken, NOW)).toBeNull();
    expect(() => writeDismissed(broken, NOW)).not.toThrow();
  });

  it('writes the mark as a decimal string', () => {
    const storage = memoryStorage();
    writeDismissed(storage, NOW);
    expect(storage.data.get(INSTALL_DISMISS_KEY)).toBe(String(NOW));
  });
});
