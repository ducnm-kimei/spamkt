import { headers } from 'next/headers';
import type { MetadataRoute } from 'next';
import { getBrandInfo } from '../lib/brand/brand-info.server';
import { brandManifest } from '../lib/brand/brand-meta';

// Web App Manifest, served at /manifest.webmanifest and linked by Next from every page. Installing
// the PWA ("Thêm vào Màn hình chính") is what lets iOS 16.4+ receive Web Push at all
// (docs/research/web-push-wsm/REPORT.md §1, gate G1), so scope and start_url stay at the root: one
// install covers every screen of the tenant host it was added from. Built per request from the
// Host header (not prerendered): the name, colour and icons are the spa's own (S23-02d), the default
// spamkt values on the platform host, an unknown host or when the API does not answer. The values
// live in lib/brand/brand-meta.ts; the default colours are the theme tokens as sRGB hex, generated
// with the icons (npm run gen:pwa -w apps/web).

export default async function manifest(): Promise<MetadataRoute.Manifest> {
  return brandManifest(await getBrandInfo((await headers()).get('host')));
}
