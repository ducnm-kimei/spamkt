import { expect, it } from 'vitest';
import nextConfig, { BASE_PATH } from '../next.config.mjs';

it('serves a standalone customer app under /khach without forcing trailing slashes', () => {
  expect(BASE_PATH).toBe('/khach');
  expect(nextConfig.basePath).toBe(BASE_PATH);
  expect(nextConfig.output).toBe('standalone');
  expect(nextConfig.poweredByHeader).toBe(false);
  expect(nextConfig).not.toHaveProperty('trailingSlash', true);
});
