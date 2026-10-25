import type { MetadataRoute } from 'next';
import { brandColors } from '../lib/generated/brand-colors';
import { DEFAULT_LOCALE } from '../lib/i18n';
import { translator as t } from '../lib/i18n.server';

// Web App Manifest, served at /manifest.webmanifest and linked by Next from every page. Installing
// the PWA ("Thêm vào Màn hình chính") is what lets iOS 16.4+ receive Web Push at all
// (docs/research/web-push-wsm/REPORT.md §1, gate G1), so scope and start_url stay at the root: one
// install covers every screen of the tenant host it was added from. Prerendered at build time.
// Colours are the theme tokens as sRGB hex, generated with the icons (npm run gen:pwa -w apps/web).

export default function manifest(): MetadataRoute.Manifest {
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
    // Dark mode gets its own media-specific <meta name="theme-color"> from layout.tsx (viewport).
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
