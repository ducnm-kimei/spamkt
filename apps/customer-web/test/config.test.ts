import { expect, it } from 'vitest';
import { buildCustomRoute } from 'next/dist/lib/build-custom-route.js';
import config, { BASE_PATH } from '../next.config.mjs';

const nextConfig = await config('phase-test');

it('serves a standalone customer app under /khach without forcing trailing slashes', () => {
  expect(BASE_PATH).toBe('/khach');
  expect(nextConfig.basePath).toBe(BASE_PATH);
  expect(nextConfig.output).toBe('standalone');
  expect(nextConfig.poweredByHeader).toBe(false);
  expect(nextConfig).not.toHaveProperty('trailingSlash', true);
});

it('redirects only the bare customer root into the service worker scope without a loop', async () => {
  expect(nextConfig.skipTrailingSlashRedirect).toBe(true);
  const redirects = await nextConfig.redirects?.();
  expect(redirects).toHaveLength(1);
  const redirect = redirects?.[0];
  if (!redirect) throw new Error('Missing customer root redirect');
  expect(redirect).toMatchObject({
    destination: '/khach/',
    basePath: false,
    permanent: true,
  });

  // Compile through Next itself, including its optional-slash regex modification.
  // An empty restricted-paths list compiles to (?!) and rejects every path.
  const matcher = new RegExp(buildCustomRoute('redirect', redirect, ['/_next']).regex);
  expect(matcher.test('/khach')).toBe(true);
  expect(matcher.test('/khach/')).toBe(false);
  expect(matcher.test('/khach/lich-hen')).toBe(false);
  expect(matcher.test('/khachxyz')).toBe(false);
});
