import { expect, it } from 'vitest';
import manifest from '../app/manifest';
import { t } from '../lib/i18n';

it('identifies an isolated customer PWA without tenant data or hardcoded colors', () => {
  const result = manifest();
  expect(result).toMatchObject({
    id: '/khach/',
    start_url: '/khach/',
    scope: '/khach/',
    name: t('meta.title'),
    short_name: t('meta.title'),
    description: t('meta.description'),
    lang: 'vi',
    dir: 'ltr',
    display: 'standalone',
  });
  expect(result.icons).toEqual([
    { src: '/khach/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/khach/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/khach/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ]);
  expect(result).not.toHaveProperty('theme_color');
  expect(result).not.toHaveProperty('background_color');
  expect(JSON.stringify(result)).not.toMatch(/token|\d{9,}/i);
});
