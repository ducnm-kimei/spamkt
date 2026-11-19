import { expect, it } from 'vitest';
import config from '../next.config.mjs';
import { SW_URL } from '../tooling/build-sw.mjs';

it('prevents referrers, indexing and caching for public booking pages', async () => {
  const nextConfig = await config('phase-test');
  const rules = await nextConfig.headers?.();
  expect(rules?.find(({ source }) => source === '/dat-lich/:path*')?.headers).toEqual([
    { key: 'Referrer-Policy', value: 'no-referrer' },
    { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
    { key: 'Cache-Control', value: 'no-store' },
  ]);
  expect(rules?.find(({ source }) => source === SW_URL)?.headers).toEqual([
    { key: 'Cache-Control', value: 'no-cache, max-age=0, must-revalidate' },
    { key: 'Content-Type', value: 'text/javascript; charset=utf-8' },
    { key: 'Content-Security-Policy', value: "default-src 'self'" },
  ]);
});
