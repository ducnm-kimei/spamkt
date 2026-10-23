import type { MetadataRoute } from 'next';
import { readTokenCss, tokenHex } from '../lib/brand-tokens.mjs';
import messages from '../messages/vi.json';

// Web App Manifest, served at /manifest.webmanifest and linked by Next from every page. Installing
// the PWA ("Thêm vào Màn hình chính") is what lets iOS 16.4+ receive Web Push at all
// (docs/research/web-push-wsm/REPORT.md §12), so scope and start_url stay at the root: one install
// covers every screen of the tenant host it was added from. Prerendered at build time. Colours
// come from the theme tokens (lib/brand-tokens.mjs), the same ones the icons are painted with.

export default function manifest(): MetadataRoute.Manifest {
  const css = readTokenCss();
  const t = messages.meta;
  return {
    id: '/',
    name: t.title,
    short_name: t.title,
    description: t.description,
    lang: 'vi',
    dir: 'ltr',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    // A manifest field holds one value and has no media queries, so it carries the light scheme.
    // Dark mode gets its own media-specific <meta name="theme-color"> from layout.tsx (viewport).
    theme_color: tokenHex(css, 'brand', 'light'),
    background_color: tokenHex(css, 'surface', 'light'),
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      // Full-bleed background with the mark inside the central 80% safe zone, so the same file
      // also works when Android crops it to a circle or squircle.
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
