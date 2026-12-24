// S23-02d: the pure brand metadata (lib/brand/brand-meta.ts). No info (or a name of null) is
// exactly the metadata the app had before tenants could brand it. No raw colours in this file
// (make web-check): colours come from shared helpers and the generated tokens.
import {
  BRAND_SHORT_NAME_MAX,
  brandIconPath,
  brandPalette,
  LEGACY_BRAND_COLOR_HEX as HEX,
  type BrandInfo,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { brandManifest, brandMetadata, brandViewOf, brandViewport } from '../lib/brand/brand-meta';
import { brandColors } from '../lib/generated/brand-colors';
import messages from '../messages/vi.json';

const VERSION = 'abcdef0123456789abcd';
const NAME = 'Đẹp Spa <A&B>';
const info = (over: Partial<BrandInfo> = {}): BrandInfo => ({
  name: NAME,
  brandColor: HEX.teal,
  iconVersion: VERSION,
  ...over,
});
const NULL_INFO: BrandInfo = { name: null, brandColor: null, iconVersion: null };

const DEFAULT_METADATA = {
  title: messages.meta.title,
  description: messages.meta.description,
  applicationName: messages.meta.title,
  appleWebApp: { capable: true, title: messages.meta.title, statusBarStyle: 'default' },
  icons: {
    icon: [{ url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  other: { 'apple-mobile-web-app-capable': 'yes' },
};
const DEFAULT_VIEWPORT = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: brandColors.light.brand },
    { media: '(prefers-color-scheme: dark)', color: brandColors.dark.brand },
  ],
};
const DEFAULT_MANIFEST = {
  id: '/',
  name: messages.meta.title,
  short_name: messages.meta.title,
  description: messages.meta.description,
  lang: 'vi',
  dir: 'ltr',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  theme_color: brandColors.light.brand,
  background_color: brandColors.light.surface,
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
};

describe('default brand', () => {
  it('is today’s metadata, viewport and manifest for null, a null name or no icon set', () => {
    for (const none of [null, NULL_INFO, info({ name: null }), info({ iconVersion: null })]) {
      expect(brandMetadata(none)).toEqual(DEFAULT_METADATA);
      expect(brandViewport(none)).toEqual(DEFAULT_VIEWPORT);
      expect(brandManifest(none)).toEqual(DEFAULT_MANIFEST);
    }
  });

  it('is the default for a name made only of control characters', () => {
    const blank = info({ name: '\u0000\u200b\u0007' });
    expect(brandViewOf(blank)).toBeNull();
    expect(brandMetadata(blank)).toEqual(DEFAULT_METADATA);
    expect(brandManifest(blank)).toEqual(DEFAULT_MANIFEST);
  });
});

describe('branded metadata', () => {
  it('names the tab, the app and the iOS home-screen label after the spa, as plain strings', () => {
    const m = brandMetadata(info());
    expect(m.title).toBe(NAME);
    expect(m.applicationName).toBe(NAME);
    expect(m.appleWebApp).toEqual({ capable: true, title: NAME, statusBarStyle: 'default' });
    expect(m.description).toBe(messages.meta.description);
    expect(m.other).toEqual({ 'apple-mobile-web-app-capable': 'yes' });
  });

  it('points every icon at the versioned brand routes', () => {
    const m = brandMetadata(info());
    expect(m.icons).toEqual({
      icon: [
        { url: brandIconPath('favicon-32', VERSION), sizes: '32x32', type: 'image/png' },
        { url: brandIconPath('icon-192', VERSION), sizes: '192x192', type: 'image/png' },
      ],
      apple: [
        {
          url: brandIconPath('apple-touch-icon-180', VERSION),
          sizes: '180x180',
          type: 'image/png',
        },
      ],
    });
    expect(brandIconPath('favicon-32', VERSION)).toContain(`?v=${VERSION}`);
  });
});

describe('branded viewport', () => {
  it('takes the browser chrome colour per scheme from the brand colour', () => {
    const palette = brandPalette(HEX.teal);
    expect(brandViewport(info())).toEqual({
      themeColor: [
        { media: '(prefers-color-scheme: light)', color: palette.light.brand },
        { media: '(prefers-color-scheme: dark)', color: palette.dark.brand },
      ],
    });
  });

  it('keeps the default colours without a brand colour or with an invalid one', () => {
    expect(brandViewport(info({ brandColor: null }))).toEqual(DEFAULT_VIEWPORT);
    expect(brandViewport(info({ brandColor: 'not-a-colour' }))).toEqual(DEFAULT_VIEWPORT);
  });
});

describe('branded manifest', () => {
  it('carries the spa name, short name, colour and exactly three versioned icons', () => {
    const m = brandManifest(info());
    expect(m).toMatchObject({
      id: '/',
      scope: '/',
      start_url: '/',
      display: 'standalone',
      name: NAME,
      short_name: 'Đẹp Spa',
      theme_color: brandPalette(HEX.teal).light.brand,
      background_color: brandColors.light.surface,
    });
    expect(m.icons).toEqual([
      {
        src: brandIconPath('icon-192', VERSION),
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: brandIconPath('icon-512', VERSION),
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: brandIconPath('icon-512-maskable', VERSION),
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ]);
  });

  it('keeps the default theme colour without a valid brand colour', () => {
    expect(brandManifest(info({ brandColor: null })).theme_color).toBe(brandColors.light.brand);
    expect(brandManifest(info({ brandColor: 'nope' })).theme_color).toBe(brandColors.light.brand);
  });

  it('shortens a very long name to at most 12 graphemes', () => {
    const long = 'Spa '.repeat(30).trim();
    const m = brandManifest(info({ name: long.slice(0, 120) }));
    expect(
      Array.from(new Intl.Segmenter('vi').segment(m.short_name ?? '')).length,
    ).toBeLessThanOrEqual(BRAND_SHORT_NAME_MAX);
    expect(m.short_name).not.toBe('');
  });

  it('survives a JSON round trip unchanged (the route serialises it)', () => {
    for (const value of [info(), NULL_INFO, null]) {
      const m = brandManifest(value);
      expect(JSON.parse(JSON.stringify(m))).toEqual(m);
      const md = brandMetadata(value);
      expect(JSON.parse(JSON.stringify(md))).toEqual(md);
    }
  });
});
