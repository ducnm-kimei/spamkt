// S0-11d: installable manifest, icons, iOS metadata and the public offline shell. Files are read from
// disk exactly as `next build` copies them into the standalone image (public/ is served at /).
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import manifest from '../app/manifest';
import { metadata } from '../app/layout';
import messages from '../messages/vi.json';

const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url));
const publicFile = (url: string) => fileURLToPath(new URL(`../public${url}`, import.meta.url));

interface Png {
  width: number;
  height: number;
  colourType: number;
  firstPixel: string;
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
  };
}

describe('web app manifest', () => {
  beforeEach(() => {
    // next build and next start run from apps/web; Vitest runs from the repository root.
    vi.spyOn(process, 'cwd').mockReturnValue(WEB_ROOT);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('installs as a standalone app scoped to the whole tenant host', () => {
    const m = manifest();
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

  it('derives theme and background colours from the design tokens as sRGB hex', () => {
    const m = manifest();
    expect(m.theme_color).toMatch(/^#[0-9a-f]{6}$/);
    expect(m.background_color).toMatch(/^#[0-9a-f]{6}$/);
    expect(m.theme_color).not.toBe(m.background_color);
    // The icons are painted with the brand token: the corner pixel matches the theme colour.
    expect(readPng(publicFile('/icons/icon-512.png')).firstPixel).toBe(m.theme_color);
  });

  it('declares 192 and 512 icons, one of them maskable, that exist with those dimensions', () => {
    const icons = manifest().icons ?? [];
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
  it('marks the app as home-screen capable for iOS with a 180×180 opaque apple-touch-icon', () => {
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

  it('is a Vietnamese page with a heading and a same-origin retry link', () => {
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain('<html lang="vi">');
    expect(html).toMatch(/<h1>[^<]+<\/h1>/);
    expect(html).toContain('<a href="/">');
  });

  it('runs no script and makes no external request', () => {
    expect(html).not.toMatch(/<script|<iframe|<object|<embed|<link|<img|<form|@import|url\(/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/https?:|\/\/[a-z0-9]/i);
    for (const [, url] of html.matchAll(/(?:href|src|action)\s*=\s*"([^"]*)"/gi)) {
      expect(url).toMatch(/^\/(?!\/)/);
    }
  });

  it('carries no tenant, user or subscription data or template placeholders', () => {
    expect(html).not.toMatch(/\{\{|\}\}|\$\{|<%|%>|__[A-Z_]+__/);
    // The leading developer comment explains these rules and is the only place the words may occur.
    const content = html.replace(/<!--[\s\S]*?-->/g, '');
    expect(content).not.toMatch(/tenant|endpoint|subscription|p256dh|auth|token|user/i);
  });
});
