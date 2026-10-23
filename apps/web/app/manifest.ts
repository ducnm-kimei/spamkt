import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MetadataRoute } from 'next';
import messages from '../messages/vi.json';

// Web App Manifest, served at /manifest.webmanifest and linked by Next from every page. Installing
// the PWA ("Thêm vào Màn hình chính") is what lets iOS 16.4+ receive Web Push at all
// (docs/research/web-push-wsm/REPORT.md §12), so scope and start_url stay at the root: one install
// covers every screen of the tenant host it was added from. Prerendered at build time.

// Next builds and serves apps/web from the workspace directory (npm run build -w apps/web).
const TOKEN_FILE = join('app', 'globals.css');

/**
 * Reads the light-theme OKLCH token `--color-<name>` from app/globals.css and returns it as
 * sRGB hex. Manifest colours are parsed by the browser and the Android WebAPK minting service, which
 * do not all understand OKLCH, while make web-check forbids writing a raw colour anywhere but the
 * token file. Converting here keeps the token file the only source of colour.
 */
function tokenHex(css: string, name: string): string {
  const match = new RegExp(
    String.raw`--color-${name}\s*:\s*oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)`,
  ).exec(css);
  if (!match) throw new Error(`Colour token --color-${name} not found in ${TOKEN_FILE}`);
  const [lightness, chroma, hue] = match.slice(1, 4).map(Number) as [number, number, number];
  return `#${oklchToSrgb(lightness / 100, chroma, hue)
    .map((channel) => channel.toString(16).padStart(2, '0'))
    .join('')}`;
}

/** OKLCH → gamma-encoded sRGB bytes (Björn Ottosson's OKLab matrices), clamped to the sRGB gamut. */
function oklchToSrgb(lightness: number, chroma: number, hueDegrees: number): number[] {
  const hue = (hueDegrees * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return linear.map((value) => {
    const x = Math.min(1, Math.max(0, value));
    const encoded = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
    return Math.round(encoded * 255);
  });
}

export default function manifest(): MetadataRoute.Manifest {
  const css = readFileSync(join(process.cwd(), TOKEN_FILE), 'utf8');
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
    theme_color: tokenHex(css, 'brand'),
    background_color: tokenHex(css, 'surface'),
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      // Full-bleed background with the mark inside the central 80% safe zone, so the same file
      // also works when Android crops it to a circle or squircle.
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
