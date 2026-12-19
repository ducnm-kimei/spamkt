import { describe, expect, it } from 'vitest';
import { normalizeZaloAvatarUrl, zaloAvatarUrlField, ZALO_AVATAR_URL_MAX } from './zalo-avatar.ts';

describe('normalizeZaloAvatarUrl', () => {
  it('drops the fragment and keeps the rest', () => {
    expect(normalizeZaloAvatarUrl('https://s120-ava-talk.zadn.vn/a/b.jpg#x')).toBe(
      'https://s120-ava-talk.zadn.vn/a/b.jpg',
    );
  });
  it('accepts the apex of a CDN suffix', () => {
    expect(normalizeZaloAvatarUrl('https://zdn.vn/a.png')).toBe('https://zdn.vn/a.png');
  });
  it('lower-cases the host', () => {
    expect(normalizeZaloAvatarUrl('https://S120-AVA.ZADN.VN/A.jpg')).toBe(
      'https://s120-ava.zadn.vn/A.jpg',
    );
  });
  it('is idempotent', () => {
    const u = 'https://s1.dlmd.me/a/b?x=1&y=2#frag';
    const once = normalizeZaloAvatarUrl(u);
    expect(once).not.toBeNull();
    expect(normalizeZaloAvatarUrl(once)).toBe(once);
  });
  it('accepts a URL of exactly the maximum length', () => {
    const prefix = 'https://zdn.vn/';
    const u = prefix + 'a'.repeat(ZALO_AVATAR_URL_MAX - prefix.length);
    expect(normalizeZaloAvatarUrl(u)).toBe(u);
  });

  const throwing = new Proxy(
    {},
    {
      get() {
        throw new Error('boom');
      },
    },
  );
  const getter = {
    get length(): number {
      throw new Error('boom');
    },
  };
  it.each<[string, unknown]>([
    ['http scheme', 'http://zdn.vn/a.jpg'],
    ['scheme-relative', '//zdn.vn/a.jpg'],
    ['look-alike suffix', 'https://evilzdn.vn/a.jpg'],
    ['suffix as a subdomain of another host', 'https://zdn.vn.evil.com/a.jpg'],
    ['userinfo', 'https://user:pw@zdn.vn/a.jpg'],
    ['username only', 'https://user@zdn.vn/a.jpg'],
    ['custom port', 'https://zdn.vn:8443/a.jpg'],
    ['explicit default port', 'https://zdn.vn:443/a.jpg'],
    ['empty port', 'https://zdn.vn:/a.jpg'],
    ['too long', 'https://zdn.vn/' + 'a'.repeat(ZALO_AVATAR_URL_MAX)],
    ['NUL inside', 'https://zdn.vn/a\u0000.jpg'],
    ['newline inside', 'https://zdn.vn/a\n.jpg'],
    ['undefined', undefined],
    ['null', null],
    ['object', {}],
    ['number', 123],
    ['throwing proxy', throwing],
    ['throwing getter', getter],
    ['garbage', 'not a url'],
    ['empty', ''],
  ])('returns null for %s', (_name, input) => {
    expect(normalizeZaloAvatarUrl(input)).toBeNull();
  });
});

describe('zaloAvatarUrlField', () => {
  it('maps valid input to the normalized URL and anything else to null', () => {
    expect(zaloAvatarUrlField.parse('https://zdn.vn/a.jpg#x')).toBe('https://zdn.vn/a.jpg');
    expect(zaloAvatarUrlField.parse('http://zdn.vn/a.jpg')).toBeNull();
    expect(zaloAvatarUrlField.parse(undefined)).toBeNull();
  });
});
