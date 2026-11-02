import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, proxy } from '../proxy';
import {
  decidePage,
  hostnameOf,
  publicUrl,
  resetPlatformHostWarning,
  warnIfPlatformHostMissing,
} from '../lib/platform-host';

const ADMIN = 'admin.spa.localhost';

describe('decidePage', () => {
  it.each([
    // [host, path, decision]
    [ADMIN, '/quan-tri', 'allow'],
    [ADMIN, '/quan-tri/dang-nhap', 'allow'],
    [`${ADMIN}:3000`, '/quan-tri', 'allow'],
    ['ADMIN.spa.localhost', '/quan-tri/x', 'allow'],
    [ADMIN, '/', 'to-platform'],
    [ADMIN, '/dang-nhap', 'not-found'],
    [ADMIN, '/nhan-vien', 'not-found'],
    ['hoamai.spa.localhost', '/quan-tri', 'not-found'],
    ['hoamai.spa.localhost', '/quan-tri/dang-nhap', 'not-found'],
    ['hoamai.vn', '/quan-tri/x', 'not-found'],
    ['hoamai.spa.localhost', '/nhan-vien', 'allow'],
    ['hoamai.spa.localhost', '/', 'allow'],
    ['hoamai.spa.localhost', '/quan-trix', 'allow'],
    [null, '/quan-tri', 'not-found'],
    ['admin.spa.localhost.evil.test', '/quan-tri', 'not-found'],
  ] as const)('%s %s -> %s', (host, path, expected) => {
    expect(decidePage(host, path, ADMIN)).toBe(expected);
  });

  it('is closed everywhere when no platform host is configured', () => {
    expect(decidePage(ADMIN, '/quan-tri', undefined)).toBe('not-found');
    expect(decidePage('', '/quan-tri', '')).toBe('not-found');
    expect(decidePage('hoamai.spa.localhost', '/', undefined)).toBe('allow');
  });

  it('strips only a numeric port', () => {
    expect(hostnameOf(' Admin.SPA.localhost:8080 ')).toBe(ADMIN);
    expect(hostnameOf(undefined)).toBe('');
  });
});

describe('proxy', () => {
  afterEach(() => vi.unstubAllEnvs());
  const call = (host: string, path: string) => {
    vi.stubEnv('PLATFORM_HOST', ADMIN);
    return proxy(new NextRequest(`http://${host}${path}`, { headers: { host } }));
  };

  it('answers 404 for the admin area on a tenant host, without loading the page', () => {
    const res = call('hoamai.spa.localhost', '/quan-tri/dang-nhap');
    expect(res.status).toBe(404);
    expect(res.headers.get('x-middleware-rewrite')).toContain('/__not-found');
  });

  it('lets the admin area through on the platform host, and sends "/" there', () => {
    expect(call(ADMIN, '/quan-tri').headers.get('x-middleware-next')).toBe('1');
    const home = call(ADMIN, '/');
    expect(home.status).toBe(307);
    expect(home.headers.get('location')).toBe(`http://${ADMIN}/quan-tri`);
  });

  it('does not touch the tenant app on its own host', () => {
    expect(call('hoamai.spa.localhost', '/nhan-vien').headers.get('x-middleware-next')).toBe('1');
  });

  it('excludes static files and Next internals from the proxy', () => {
    const [pattern] = config.matcher;
    const re = new RegExp(`^${pattern!}$`);
    for (const p of [
      '/_next/static/a.js',
      '/icons/icon-192.png',
      '/sw.js',
      '/manifest.webmanifest',
      '/offline.html',
    ]) {
      expect(re.test(p), p).toBe(false);
    }
    for (const p of ['/quan-tri', '/dang-nhap', '/']) expect(re.test(p), p).toBe(true);
  });
});

describe('public redirect origin', () => {
  it('uses the visitor-facing host and scheme, not the internal origin behind the proxy', () => {
    vi.stubEnv('PLATFORM_HOST', 'admin.spa-co.shop');
    const request = new NextRequest('http://0.0.0.0:3000/', {
      headers: { host: 'admin.spa-co.shop', 'x-forwarded-proto': 'https' },
    });
    const res = proxy(request);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('https://admin.spa-co.shop/quan-tri');
    vi.unstubAllEnvs();
  });

  it('takes the first forwarded scheme, ignores junk, and rejects a malformed Host', () => {
    expect(publicUrl('/quan-tri', 'a.test', 'https, http', 'http:').href).toBe(
      'https://a.test/quan-tri',
    );
    expect(publicUrl('/quan-tri', 'a.test:8080', 'javascript', 'http:').href).toBe(
      'http://a.test:8080/quan-tri',
    );
    expect(publicUrl('/quan-tri', 'evil.test/x@y', 'https', 'http:').hostname).toBe(
      'invalid.invalid',
    );
  });
});

describe('missing PLATFORM_HOST in production', () => {
  it('warns once, only in production', () => {
    resetPlatformHostWarning();
    const warn = vi.fn();
    warnIfPlatformHostMissing({ NODE_ENV: 'development' }, warn);
    warnIfPlatformHostMissing({ NODE_ENV: 'production', PLATFORM_HOST: 'admin.spa-co.shop' }, warn);
    expect(warn).not.toHaveBeenCalled();
    warnIfPlatformHostMissing({ NODE_ENV: 'production' }, warn);
    warnIfPlatformHostMissing({ NODE_ENV: 'production', PLATFORM_HOST: ' ' }, warn);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('PLATFORM_HOST');
    resetPlatformHostWarning();
  });
});
