// S0-11d: installable manifest, icons, iOS metadata and the public offline shell. Files are read from
// disk exactly as `next build` copies them into the standalone image (public/ is served at /).
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import manifest from '../app/manifest';
import { readTokenCss, tokenHex } from '../tooling/brand-tokens.mjs';
import {
  ICON_SIZES,
  brandColorsModule,
  iconScanlines,
  offlineHtml,
} from '../tooling/generate-pwa-assets.mjs';
import { generateMetadata, generateViewport } from '../app/layout';
import messages from '../messages/vi.json';

// The default brand: no Host header, so no brand lookup is made.
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));

const publicFile = (url: string) => fileURLToPath(new URL(`../public${url}`, import.meta.url));

interface Png {
  width: number;
  height: number;
  colourType: number;
  firstPixel: string;
  scanlines: Buffer;
}

/** Reads the IHDR header and the top-left pixel (always unfiltered in the first row) of a PNG. */
function readPng(path: string): Png {
  const buf = readFileSync(path);
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  expect(buf.toString('latin1', 12, 16)).toBe('IHDR');
  const idat: Buffer[] = [];
  for (let at = 8; at < buf.length;) {
    const length = buf.readUInt32BE(at);
    if (buf.toString('latin1', at + 4, at + 8) === 'IDAT') {
      idat.push(buf.subarray(at + 8, at + 8 + length));
    }
    at += length + 12;
  }
  const pixels = inflateSync(Buffer.concat(idat));
  const hex = [...pixels.subarray(1, 4)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    colourType: buf[25] ?? -1,
    firstPixel: `#${hex}`,
    scanlines: pixels,
  };
}

describe('tokenHex', () => {
  // Synthetic stylesheets are rearrangements of the real one: make web-check scans test files too,
  // so no colour value is written here.
  const css = readTokenCss();
  const lightBlock = /@theme\s*\{[^}]*\}\n*/.exec(css)?.[0] ?? '';
  const darkBlock = /:root\[data-theme=['"]dark['"]\]\s*\{[^}]*\}\n*/.exec(css)?.[0] ?? '';
  const darkRoot = darkBlock;

  it('reads each scheme from its own block, whatever the order of blocks in the file', () => {
    expect(lightBlock).toContain('--color-brand');
    expect(darkRoot).toContain('--color-brand');
    const light = tokenHex(css, 'brand', 'light');
    const dark = tokenHex(css, 'brand', 'dark');
    expect(light).toMatch(/^#[0-9a-f]{6}$/);
    expect(dark).toMatch(/^#[0-9a-f]{6}$/);
    expect(dark).not.toBe(light);
    // Dark block first, plus a stray top-level :root override ahead of @theme.
    const reordered = `${darkBlock}${darkRoot}\n${css.replace(darkBlock, '')}`;
    expect(tokenHex(reordered, 'brand', 'light')).toBe(light);
    expect(tokenHex(reordered, 'brand', 'dark')).toBe(dark);
  });

  it('throws when the token is missing from the block of its scheme', () => {
    // Without @theme the light value must not fall back to the dark override (or vice versa).
    expect(() => tokenHex(css.replace(lightBlock, ''), 'brand', 'light')).toThrow(
      /brand \(light\)/,
    );
    expect(() => tokenHex(css.replace(darkBlock, ''), 'brand', 'dark')).toThrow(/brand \(dark\)/);
    expect(() => tokenHex(css, 'no-such-token', 'light')).toThrow(/not found/);
  });

  it('does not use the media override when the manual dark token is absent', () => {
    const decl = /--color-brand\s*:[^;]*;/.exec(darkRoot)?.[0] ?? '';
    expect(decl).not.toBe('');
    expect(() =>
      tokenHex(css.replace(darkRoot, darkRoot.replace(decl, '')), 'brand', 'dark'),
    ).toThrow(/brand \(dark\)/);
  });

  it('ignores comments and accepts @theme modifiers', () => {
    const light = tokenHex(css, 'brand', 'light');
    const decl = /--color-brand\s*:[^;]*;/.exec(lightBlock)?.[0] ?? '';
    const darkDecl = /--color-brand\s*:[^;]*;/.exec(darkRoot)?.[0] ?? '';
    expect(darkDecl).not.toBe(decl);
    // Stray braces and a commented-out (dark) declaration ahead of the real one change nothing.
    const commented = lightBlock
      .replace('{', `{ /* } ${darkDecl} */`)
      .replace(decl, `/* { */ ${decl}`);
    expect(tokenHex(css.replace(lightBlock, commented), 'brand', 'light')).toBe(light);
    expect(tokenHex(css.replace('@theme {', '@theme inline {'), 'brand', 'light')).toBe(light);
    expect(tokenHex(css.replace('@theme {', '@theme static {'), 'brand', 'light')).toBe(light);
  });

  it('fails loudly on OKLCH forms the converter does not support', () => {
    const decl = /--color-brand\s*:[^;]*;/.exec(lightBlock)?.[0] ?? '';
    const value = /:\s*([^;]*);/.exec(decl)?.[1] ?? '';
    // Lightness as a 0–1 number and a hue in deg are the same colour.
    const asNumber = value.replace(/([\d.]+)%/, (_, l: string) => String(Number(l) / 100));
    const withDeg = value.replace(/\)$/, 'deg)');
    for (const same of [asNumber, withDeg]) {
      expect(tokenHex(css.replace(decl, `--color-brand: ${same};`), 'brand', 'light')).toBe(
        tokenHex(css, 'brand', 'light'),
      );
    }
    for (const bad of [value.replace(/\)$/, ' / 50%)'), value.replace(/[\d.]+\)$/, 'none)')]) {
      expect(() => tokenHex(css.replace(decl, `--color-brand: ${bad};`), 'brand', 'light')).toThrow(
        /not supported/,
      );
    }
  });
});

describe('web app manifest', () => {
  it('installs as a standalone app scoped to the whole tenant host', async () => {
    const m = await manifest();
    expect(m).toMatchObject({
      id: '/',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      lang: 'vi',
      name: messages.meta.title,
      short_name: messages.meta.title,
      description: messages.meta.description,
    });
  });

  it('derives theme and background colours from the design tokens as sRGB hex', async () => {
    const m = await manifest();
    expect(m.theme_color).toMatch(/^#[0-9a-f]{6}$/);
    expect(m.background_color).toMatch(/^#[0-9a-f]{6}$/);
    expect(m.theme_color).not.toBe(m.background_color);
    // The icons are painted with the brand token: the corner pixel matches the theme colour.
    expect(readPng(publicFile('/icons/icon-512.png')).firstPixel).toBe(m.theme_color);
  });

  it('declares 192 and 512 icons, one of them maskable, that exist with those dimensions', async () => {
    const icons = (await manifest()).icons ?? [];
    expect(icons.map((icon) => `${icon.sizes} ${icon.purpose}`).sort()).toEqual([
      '192x192 any',
      '512x512 any',
      '512x512 maskable',
    ]);
    for (const icon of icons) {
      expect(icon.type).toBe('image/png');
      const png = readPng(publicFile(icon.src));
      expect(`${png.width}x${png.height}`).toBe(icon.sizes);
    }
  });
});

describe('root layout metadata', () => {
  it('sets a theme colour per colour scheme from the light and dark brand tokens', async () => {
    const css = readTokenCss();
    expect((await generateViewport()).themeColor).toEqual([
      { media: '(prefers-color-scheme: light)', color: tokenHex(css, 'brand', 'light') },
      { media: '(prefers-color-scheme: dark)', color: tokenHex(css, 'brand', 'dark') },
    ]);
    // The manifest has no media queries and carries the light value.
    expect((await manifest()).theme_color).toBe(tokenHex(css, 'brand', 'light'));
    expect((await manifest()).background_color).toBe(tokenHex(css, 'surface', 'light'));
  });

  it('marks the app as home-screen capable for iOS with a 180×180 opaque apple-touch-icon', async () => {
    const metadata = await generateMetadata();
    expect(metadata.appleWebApp).toMatchObject({ capable: true, title: messages.meta.title });
    expect(metadata.other).toMatchObject({ 'apple-mobile-web-app-capable': 'yes' });
    const icons = metadata.icons as { apple: { url: string; sizes: string }[] };
    expect(icons.apple).toEqual([
      { url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ]);
    const png = readPng(publicFile('/icons/apple-touch-icon.png'));
    expect([png.width, png.height]).toEqual([180, 180]);
    // RGB without alpha: iOS paints transparent icon areas black.
    expect(png.colourType).toBe(2);
  });
});

describe('public offline shell', () => {
  const path = publicFile('/offline.html');
  const html = existsSync(path) ? readFileSync(path, 'utf8') : '';

  it('is a Vietnamese page whose retry link reloads the URL that failed', () => {
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain('<html lang="vi">');
    expect(html).toMatch(/<h1>[^<]+<\/h1>/);
    // The service worker answers a failed navigation (e.g. /chat/<id>) with this page under that
    // URL; an empty href resolves to it, so "Thử lại" retries the same screen, not the home page.
    expect(html).toContain(`<a href="">${messages.offline.retry}</a>`);
    expect(html).not.toContain('href="/"');
  });

  it('keeps content clear of the notch and home indicator', () => {
    expect(html).toContain('viewport-fit=cover');
    for (const side of ['top', 'right', 'bottom', 'left']) {
      expect(html).toMatch(new RegExp(`max\\([^)]*env\\(safe-area-inset-${side}\\)\\)`));
    }
  });

  it('runs no script and makes no external request', () => {
    expect(html).not.toMatch(/<script|<iframe|<object|<embed|<link|<img|<form|@import|url\(/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/https?:|\/\/[a-z0-9]/i);
    for (const [, url] of html.matchAll(/(?:href|src|action)\s*=\s*"([^"]*)"/gi)) {
      // Same-origin only: the current document ("") or a root-relative path.
      expect(url).toMatch(/^(?:|\/(?!\/).*)$/);
    }
  });

  it('carries no tenant, user or subscription data or template placeholders', () => {
    expect(html).not.toMatch(/\{\{|\}\}|\$\{|<%|%>|__[A-Z_]+__/);
    // The leading developer comment explains these rules and is the only place the words may occur.
    const content = html.replace(/<!--[\s\S]*?-->/g, '');
    expect(content).not.toMatch(/tenant|endpoint|subscription|p256dh|auth|token|user/i);
  });
});

describe('generated PWA assets (tooling/generate-pwa-assets.mjs)', () => {
  const css = readTokenCss();

  it.each(Object.entries(ICON_SIZES))(
    '%s is the generator output in the brand token',
    (path, size) => {
      const png = readPng(publicFile(`/${path}`));
      expect(png).toMatchObject({ width: size, height: size, colourType: 2 });
      expect(png.firstPixel).toBe(tokenHex(css, 'brand', 'light'));
      // Pixels, not bytes: deflate output may differ between zlib versions. On failure, rerun
      // `npm run gen:pwa -w apps/web` and commit the icons.
      expect(png.scanlines.equals(iconScanlines(size, css))).toBe(true);
    },
  );

  it('commits lib/generated/brand-colors.ts exactly as generated from the tokens', () => {
    // On failure, rerun `npm run gen:pwa -w apps/web` and commit lib/generated/brand-colors.ts.
    const committed = fileURLToPath(new URL('../lib/generated/brand-colors.ts', import.meta.url));
    expect(readFileSync(committed, 'utf8')).toBe(brandColorsModule(css));
  });

  it('commits offline.html exactly as generated from messages/vi.json', () => {
    // On failure, rerun `npm run gen:pwa -w apps/web` and commit public/offline.html.
    expect(readFileSync(publicFile('/offline.html'), 'utf8')).toBe(offlineHtml());
  });

  it('takes every offline string from the catalogue, the product name from meta.title', () => {
    const renamed = { ...messages, meta: { ...messages.meta, title: 'Spa <A&B>' } };
    const html = offlineHtml(renamed);
    expect(html).toContain(`<title>${messages.offline.title} · Spa &#60;A&#38;B&#62;</title>`);
    expect(html).toContain(`<h1>${messages.offline.heading}</h1>`);
    expect(html).toContain(
      `<p>${messages.offline.body.replace('{product}', 'Spa &#60;A&#38;B&#62;')}</p>`,
    );
    expect(html).toContain(`<p>${messages.offline.note}</p>`);
    expect(html).toContain(`<a href="">${messages.offline.retry}</a>`);
    expect(html).not.toContain('Spa Marketing');
  });
});
