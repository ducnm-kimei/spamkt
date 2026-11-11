// Coarse device/platform from real User-Agent strings; no DB.
import { describe, expect, it } from 'vitest';
import { deviceOf } from '../../src/modules/auth/auth.controller.js';

const ANDROID_PHONE =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36';
const ANDROID_TABLET =
  'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';
const LINUX_DESKTOP =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD =
  'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';
const MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

describe('deviceOf', () => {
  it.each([
    ['Android phone (Linux appears first)', ANDROID_PHONE, { device: 'mobile', label: 'Android' }],
    ['Android tablet (no Mobile token)', ANDROID_TABLET, { device: 'tablet', label: 'Android' }],
    ['Linux desktop', LINUX_DESKTOP, { device: 'desktop', label: 'Linux' }],
    ['iPhone', IPHONE, { device: 'mobile', label: 'iPhone' }],
    ['iPad', IPAD, { device: 'tablet', label: 'iPad' }],
    ['Windows', WINDOWS, { device: 'desktop', label: 'Windows' }],
    ['macOS', MAC, { device: 'desktop', label: 'macOS' }],
    ['unknown', 'curl/8.0', { device: 'other' }],
    ['missing', undefined, { device: 'other' }],
  ] as const)('%s', (_name, ua, expected) => {
    expect(deviceOf(ua)).toEqual(expected);
  });
});
