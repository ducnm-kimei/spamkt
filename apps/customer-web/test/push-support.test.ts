import { createECDH } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DISMISS_MS } from '../lib/install';
import {
  PUSH_DISMISS_KEY,
  applicationServerKey,
  detectPushSupport,
  pushInviteVisible,
  pushScreen,
  readPushDismissed,
  sameKey,
  writePushDismissed,
  type PushSupportEnv,
} from '../lib/push/support';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/124.0 Mobile Safari/537.36';
const DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/124.0 Safari/537.36';

function env(
  over: Partial<PushSupportEnv> & { nav?: PushSupportEnv['navigator'] } = {},
): PushSupportEnv {
  const { nav, ...rest } = over;
  return {
    navigator: nav ?? { userAgent: DESKTOP, serviceWorker: {} },
    isSecureContext: true,
    PushManager: {},
    Notification: { permission: 'default' },
    ...rest,
  };
}

describe('detectPushSupport', () => {
  it('iPhone Safari in a tab needs install first', () => {
    const e = env({ nav: { userAgent: IPHONE }, PushManager: undefined, Notification: undefined });
    expect(detectPushSupport(e)).toEqual({ ok: false, reason: 'ios_needs_install' });
    expect(pushScreen(e)).toBe('ios_install');
  });
  it.each(['Zalo/23.1', 'FBAN/FBIOS'])('in-app browser (%s) wins over iOS install', (tag) => {
    const e = env({ nav: { userAgent: `${IPHONE} ${tag}` } });
    expect(detectPushSupport(e)).toEqual({ ok: false, reason: 'in_app' });
    expect(pushScreen(e)).toBe('in_app');
  });
  it('iPhone standalone via navigator.standalone or matchMedia is ok', () => {
    const a = env({ nav: { userAgent: IPHONE, standalone: true, serviceWorker: {} } });
    const b = env({
      nav: { userAgent: IPHONE, serviceWorker: {} },
      matchMedia: () => ({ matches: true }),
    });
    for (const e of [a, b]) {
      expect(detectPushSupport(e)).toEqual({ ok: true });
      expect(pushScreen(e)).toBe('ios_installed');
    }
  });
  it('MacIntel with touch 5 is iOS, with touch 0 is desktop', () => {
    const mac = (touch: number) =>
      env({
        nav: { userAgent: DESKTOP, platform: 'MacIntel', maxTouchPoints: touch, serviceWorker: {} },
      });
    expect(detectPushSupport(mac(5))).toEqual({ ok: false, reason: 'ios_needs_install' });
    expect(pushScreen(mac(0))).toBe('desktop');
  });
  it('insecure and unsupported', () => {
    expect(detectPushSupport(env({ isSecureContext: false }))).toEqual({
      ok: false,
      reason: 'insecure',
    });
    expect(detectPushSupport(env({ nav: { userAgent: DESKTOP } }))).toEqual({
      ok: false,
      reason: 'unsupported',
    });
    expect(detectPushSupport(env({ PushManager: undefined }))).toEqual({
      ok: false,
      reason: 'unsupported',
    });
    expect(detectPushSupport(env({ Notification: undefined }))).toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });
  it('denied only counts when everything else is present', () => {
    const denied = { permission: 'denied' as const };
    expect(detectPushSupport(env({ Notification: denied, PushManager: undefined }))).toEqual({
      ok: false,
      reason: 'unsupported',
    });
    expect(detectPushSupport(env({ Notification: denied }))).toEqual({
      ok: false,
      reason: 'denied',
    });
    expect(detectPushSupport(env({ Notification: { permission: 'default' } }))).toEqual({
      ok: true,
    });
    expect(detectPushSupport(env({ Notification: { permission: 'granted' } }))).toEqual({
      ok: true,
    });
  });
  it('picks the android screen', () => {
    expect(pushScreen(env({ nav: { userAgent: ANDROID, serviceWorker: {} } }))).toBe('android');
  });
});

describe('applicationServerKey / sameKey', () => {
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
  it('accepts only a 65-byte 0x04 point', () => {
    const valid = createECDH('prime256v1').generateKeys();
    expect(valid.length).toBe(65);
    expect([...applicationServerKey(b64(valid))!]).toEqual([...valid]);
    expect(applicationServerKey(b64(valid.subarray(0, 64)))).toBeUndefined();
    expect(applicationServerKey(b64(Buffer.concat([valid, Buffer.from([1])])))).toBeUndefined();
    const bad = Buffer.from(valid);
    bad[0] = 3;
    expect(applicationServerKey(b64(bad))).toBeUndefined();
  });
  it('compares bytes', () => {
    const key = new Uint8Array([4, 1, 2, 3]);
    expect(sameKey(new Uint8Array([4, 1, 2, 3]).buffer, key)).toBe(true);
    expect(sameKey(new Uint8Array([4, 1, 2, 4]).buffer, key)).toBe(false);
    expect(sameKey(null, key)).toBe(false);
  });
});

describe('invite and dismissal', () => {
  const NOW = 1_800_000_000_000;
  const base = {
    standalone: true,
    support: { ok: true } as const,
    permission: 'default' as NotificationPermission,
    dismissedAt: null as number | null,
    now: NOW,
  };
  it('respects the dismissal window', () => {
    expect(pushInviteVisible({ ...base, dismissedAt: NOW - DISMISS_MS + 1 })).toBe(false);
    expect(pushInviteVisible({ ...base, dismissedAt: NOW - DISMISS_MS })).toBe(true);
    expect(pushInviteVisible(base)).toBe(true);
  });
  it('hides when not standalone, not ok, or permission decided', () => {
    expect(pushInviteVisible({ ...base, standalone: false })).toBe(false);
    expect(pushInviteVisible({ ...base, support: { ok: false, reason: 'denied' } })).toBe(false);
    expect(pushInviteVisible({ ...base, permission: 'granted' })).toBe(false);
  });
  it('reads and writes the mark safely', () => {
    const get = (v: string | null) => ({ getItem: () => v });
    expect(readPushDismissed(get('abc'), NOW)).toBeNull();
    expect(readPushDismissed(get(String(NOW + 1)), NOW)).toBeNull();
    expect(readPushDismissed(get(String(NOW - 5)), NOW)).toBe(NOW - 5);
    expect(
      readPushDismissed(
        {
          getItem: () => {
            throw new Error('denied');
          },
        },
        NOW,
      ),
    ).toBeNull();
    const seen: string[] = [];
    writePushDismissed({ setItem: (k, v) => void seen.push(k, v) }, NOW);
    expect(seen).toEqual([PUSH_DISMISS_KEY, String(NOW)]);
    expect(() =>
      writePushDismissed(
        {
          setItem: () => {
            throw new Error('full');
          },
        },
        NOW,
      ),
    ).not.toThrow();
  });
});
