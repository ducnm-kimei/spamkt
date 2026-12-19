// What the root layout and the web app manifest say about the brand (S23-02d). Pure: `info` is the
// API's answer for the host (lib/brand/brand-info.server.ts) or null for the default spamkt brand,
// and null gives exactly the metadata the app had before tenants could brand it. Strings are plain
// data; React and Next escape them where they are rendered.
import type { Metadata, MetadataRoute, Viewport } from 'next';
import {
  brandDisplayName,
  brandIconPath,
  brandPalette,
  brandShortName,
  type BrandInfo,
  type BrandPalette,
} from '@spamkt/shared';
import { brandColors } from '../generated/brand-colors';
import { DEFAULT_LOCALE } from '../i18n';
import { translator as t } from '../i18n.server';

interface BrandView {
  name: string;
  shortName: string;
  iconVersion: string;
  palette: BrandPalette | null;
}

function paletteOf(color: string | null): BrandPalette | null {
  if (color === null) return null;
  try {
    return brandPalette(color);
  } catch {
    return null;
  }
}

/** The branded values, or null when the default brand applies (no info, no name or no icon set). */
export function brandViewOf(info: BrandInfo | null): BrandView | null {
  if (info === null || info.name === null || info.iconVersion === null) return null;
  const name = brandDisplayName(info.name);
  if (name === null) return null;
  const shortName = brandShortName(name);
  if (shortName === null) return null;
  return { name, shortName, iconVersion: info.iconVersion, palette: paletteOf(info.brandColor) };
}

// app/manifest.ts is linked automatically. iOS reads the home-screen name and icon from these
// tags, not from the manifest, and only an installed (standalone) PWA may receive Web Push there.
export function brandMetadata(info: BrandInfo | null): Metadata {
  const view = brandViewOf(info);
  // Next emits only the standard `mobile-web-app-capable` for appleWebApp.capable; older iOS
  // versions still look for the Apple-prefixed name.
  const other = { 'apple-mobile-web-app-capable': 'yes' };
  if (view === null) {
    const title = t('meta.title');
    return {
      title,
      description: t('meta.description'),
      applicationName: title,
      appleWebApp: { capable: true, title, statusBarStyle: 'default' },
      icons: {
        icon: [{ url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
        apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
      },
      other,
    };
  }
  const v = view.iconVersion;
  return {
    title: view.name,
    description: t('meta.description'),
    applicationName: view.name,
    appleWebApp: { capable: true, title: view.name, statusBarStyle: 'default' },
    icons: {
      icon: [
        { url: brandIconPath('favicon-32', v), sizes: '32x32', type: 'image/png' },
        { url: brandIconPath('icon-192', v), sizes: '192x192', type: 'image/png' },
      ],
      apple: [
        { url: brandIconPath('apple-touch-icon-180', v), sizes: '180x180', type: 'image/png' },
      ],
    },
    other,
  };
}

// Browser chrome colour per scheme, from the brand colour of the host; the default brand token
// when there is none. Generated hex, so nothing is read at runtime.
export function brandViewport(info: BrandInfo | null): Viewport {
  const palette = brandViewOf(info)?.palette ?? null;
  return {
    themeColor: [
      {
        media: '(prefers-color-scheme: light)',
        color: palette?.light.brand ?? brandColors.light.brand,
      },
      {
        media: '(prefers-color-scheme: dark)',
        color: palette?.dark.brand ?? brandColors.dark.brand,
      },
    ],
  };
}

/** The Web App Manifest. Scope and start_url stay at the root: one install covers the whole host. */
export function brandManifest(info: BrandInfo | null): MetadataRoute.Manifest {
  const view = brandViewOf(info);
  if (view === null) {
    const title = t('meta.title');
    return {
      id: '/',
      name: title,
      short_name: title,
      description: t('meta.description'),
      lang: DEFAULT_LOCALE,
      dir: 'ltr',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      // A manifest field holds one value and has no media queries, so it carries the light scheme.
      // Dark mode gets its own media-specific <meta name="theme-color"> from the viewport.
      theme_color: brandColors.light.brand,
      background_color: brandColors.light.surface,
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        // Full-bleed background with the mark inside the central 80% safe zone, so the same file
        // also works when Android crops it to a circle or squircle.
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    };
  }
  const v = view.iconVersion;
  return {
    id: '/',
    name: view.name,
    short_name: view.shortName,
    description: t('meta.description'),
    lang: DEFAULT_LOCALE,
    dir: 'ltr',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    theme_color: view.palette?.light.brand ?? brandColors.light.brand,
    background_color: brandColors.light.surface,
    icons: [
      { src: brandIconPath('icon-192', v), sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: brandIconPath('icon-512', v), sizes: '512x512', type: 'image/png', purpose: 'any' },
      {
        src: brandIconPath('icon-512-maskable', v),
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
