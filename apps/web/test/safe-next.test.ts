import { describe, expect, it } from 'vitest';
import { HOME_PATH, loginUrl, safeNextPath } from '../lib/auth/safe-next';

describe('safeNextPath', () => {
  it.each([
    ['/khach-hang', '/khach-hang'],
    ['/khach-hang?trang=2#x', '/khach-hang?trang=2'],
    ['/a/b/c', '/a/b/c'],
    ['/', '/'],
  ])('keeps the in-app path %s', (input, expected) => {
    expect(safeNextPath(input)).toBe(expected);
  });

  it.each([
    ['https://evil.example/x'],
    ['http://evil.example'],
    ['//evil.example'],
    ['///evil.example'],
    ['/\\evil.example'],
    ['\\\\evil.example'],
    ['/\t/evil.example'],
    ['/a/..//evil.example'],
    ['/.//evil.example'],
    ['/%2e%2e//evil.example'],
    ['/%2E%2E/%2e%2e//evil.example'],
    ['/a/./..//evil.example/x'],
    ['/%0d%0a'.replace('%0d%0a', '\r\n')],
    ['javascript:alert(1)'],
    ['evil.example'],
    ['dang-nhap'],
    [''],
    [null],
    [undefined],
  ])('falls back to home for %j', (input) => {
    expect(safeNextPath(input as string | null | undefined)).toBe(HOME_PATH);
  });

  it('never returns to the login flow', () => {
    for (const path of ['/dang-nhap', '/dang-nhap?next=%2F', '/kich-hoat/x', '/dat-lai-mat-khau']) {
      expect(safeNextPath(path)).toBe(HOME_PATH);
    }
  });
});

describe('loginUrl', () => {
  it('encodes the way back and omits it for home', () => {
    expect(loginUrl('/khach-hang?a=1')).toBe('/dang-nhap?next=%2Fkhach-hang%3Fa%3D1');
    expect(loginUrl('/')).toBe('/dang-nhap');
    expect(loginUrl('//evil.example')).toBe('/dang-nhap');
  });
});
