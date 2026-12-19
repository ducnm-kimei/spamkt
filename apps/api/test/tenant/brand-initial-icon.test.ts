// S23-02a: default and initial-letter brand icons. sharp needs the DejaVu font of the tools image for
// the glyph tests; no DB, no network.
import { existsSync } from 'node:fs';
import { LEGACY_BRAND_COLOR_HEX } from '@spamkt/shared';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BRAND_HEX,
  DEFAULT_ICON_VERSION,
  ICON_PIXELS,
  INITIAL_FONT_FILE,
  initialIconVersion,
  renderDefaultIcon,
  renderInitialIcon,
} from '../../src/modules/tenant/brand-initial-icon.js';
import { BRAND_ICON_NAMES } from '../../src/platform/storage/branding-storage.js';

const raw = async (bytes: Buffer) => {
  const out = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  return { data: out.data, ...out.info };
};
type Raw = Awaited<ReturnType<typeof raw>>;
const hexAt = (img: Raw, x: number, y: number) => {
  const at = (y * img.width + x) * img.channels;
  return `#${[0, 1, 2].map((i) => img.data[at + i]!.toString(16).padStart(2, '0')).join('')}`;
};
const isBg = (img: Raw, x: number, y: number, bg: string) => hexAt(img, x, y) === bg;
/** Pixels that differ from the background colour. */
const nonBg = (img: Raw, bg: string) => {
  const pixels: [number, number][] = [];
  for (let y = 0; y < img.height; y++)
    for (let x = 0; x < img.width; x++) if (!isBg(img, x, y, bg)) pixels.push([x, y]);
  return pixels;
};

describe('renderDefaultIcon', () => {
  it.each(BRAND_ICON_NAMES)('%s is an opaque png of the right size', async (name) => {
    const bytes = await renderDefaultIcon(name);
    const meta = await sharp(bytes).metadata();
    expect(meta.format).toBe('png');
    expect([meta.width, meta.height]).toEqual([ICON_PIXELS[name], ICON_PIXELS[name]]);
    expect(meta.hasAlpha).toBe(false);
  });

  it('draws the colour in the corner, the colour in the centre and a white ring', async () => {
    for (const name of BRAND_ICON_NAMES) {
      const s = ICON_PIXELS[name];
      const img = await raw(await renderDefaultIcon(name));
      expect(hexAt(img, 0, 0)).toBe(DEFAULT_BRAND_HEX);
      expect(hexAt(img, Math.floor(s / 2), Math.floor(s / 2))).toBe(DEFAULT_BRAND_HEX);
      const x = Math.round(s / 2 + 0.26 * s);
      const at = (Math.floor(s / 2) * s + x) * img.channels;
      for (let i = 0; i < 3; i++) expect(img.data[at + i]).toBeGreaterThan(240);
    }
  });

  it('uses the pink legacy shade and a 20-hex version', () => {
    expect(DEFAULT_BRAND_HEX).toBe(LEGACY_BRAND_COLOR_HEX.pink);
    expect(DEFAULT_ICON_VERSION).toMatch(/^[0-9a-f]{20}$/);
  });
});

describe('initialIconVersion', () => {
  it('is 20 hex and stable', () => {
    const v = initialIconVersion('Đ', '#087970');
    expect(v).toMatch(/^[0-9a-f]{20}$/);
    expect(initialIconVersion('Đ', '#087970')).toBe(v);
    expect(initialIconVersion('Đ', '#087970'.toUpperCase())).toBe(v);
  });
  it('differs on the letter or the colour', () => {
    const v = initialIconVersion('A', '#087970');
    expect(initialIconVersion('B', '#087970')).not.toBe(v);
    expect(initialIconVersion('A', '#087971')).not.toBe(v);
  });
  it('does not contain its input', () => {
    expect(initialIconVersion('A', '#087970')).not.toContain('087970');
  });
});

describe('renderInitialIcon', () => {
  const TEAL = '#087970';

  it('finds the font file of the image', () => {
    expect(existsSync(INITIAL_FONT_FILE)).toBe(true);
  });

  it.each(BRAND_ICON_NAMES)('%s: right size, opaque, corner is the colour', async (name) => {
    const bytes = await renderInitialIcon(name, 'S', TEAL);
    const meta = await sharp(bytes).metadata();
    expect(meta.format).toBe('png');
    expect([meta.width, meta.height]).toEqual([ICON_PIXELS[name], ICON_PIXELS[name]]);
    expect(meta.hasAlpha).toBe(false);
    expect(hexAt(await raw(bytes), 0, 0)).toBe(TEAL);
  });

  it('draws different glyphs for Đ/D and Á/A, each covering more than 1 % at 512', async () => {
    const draw = async (letter: string) => raw(await renderInitialIcon('icon-512', letter, TEAL));
    const dBar = await draw('Đ');
    const d = await draw('D');
    const aAcute = await draw('Á');
    const a = await draw('A');
    expect(Buffer.compare(dBar.data, d.data)).not.toBe(0);
    expect(Buffer.compare(aAcute.data, a.data)).not.toBe(0);
    for (const img of [dBar, aAcute])
      expect(nonBg(img, TEAL).length).toBeGreaterThan(512 * 512 * 0.01);
  });

  it('keeps the glyph inside the maskable and Apple safe areas', async () => {
    const maskableImg = await raw(await renderInitialIcon('icon-512-maskable', 'W', TEAL));
    const maskable = nonBg(maskableImg, TEAL);
    expect(maskable.length).toBeGreaterThan(0);
    for (const [x, y] of maskable) {
      expect(x >= 51 && x < 461).toBe(true);
      expect(y >= 51 && y < 461).toBe(true);
    }
    const appleImg = await raw(await renderInitialIcon('apple-touch-icon-180', 'W', TEAL));
    const apple = nonBg(appleImg, TEAL);
    expect(apple.length).toBeGreaterThan(0);
    for (const [x, y] of apple) {
      expect(x >= 18 && x < 162).toBe(true);
      expect(y >= 18 && y < 162).toBe(true);
    }
  });

  it('picks a dark glyph on a light colour and a white one on a dark colour', async () => {
    const light = '#ffe4e1';
    const lightImg = await raw(await renderInitialIcon('icon-512', 'H', light));
    const dark = await raw(await renderInitialIcon('icon-512', 'H', '#102030'));
    const mostExtreme = (img: Raw, bg: string, pick: (sum: number) => boolean) =>
      nonBg(img, bg).some(([x, y]) => {
        const at = (y * img.width + x) * img.channels;
        return pick(img.data[at]! + img.data[at + 1]! + img.data[at + 2]!);
      });
    expect(mostExtreme(lightImg, light, (sum) => sum < 150)).toBe(true);
    expect(mostExtreme(lightImg, light, (sum) => sum > 740)).toBe(false);
    expect(mostExtreme(dark, '#102030', (sum) => sum > 600)).toBe(true);
  });

  it('falls back to the default colour for a bad colour', async () => {
    for (const bad of ['teal', '#ABCDEF', '#12345', '']) {
      expect(hexAt(await raw(await renderInitialIcon('icon-192', 'S', bad)), 0, 0)).toBe(
        DEFAULT_BRAND_HEX,
      );
    }
  });

  it.each(['<', '&', '"', "'", '', '   '])('never throws for %j', async (letter) => {
    const bytes = await renderInitialIcon('icon-192', letter, TEAL);
    const meta = await sharp(bytes).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['png', 192, 192]);
  });

  it('stays correct across 300 distinct letters and a repeat', async () => {
    const first = await renderInitialIcon('favicon-32', 'Đ', TEAL);
    for (let i = 0; i < 300; i++)
      await renderInitialIcon('favicon-32', String.fromCodePoint(0x4e00 + i), TEAL);
    const again = await renderInitialIcon('favicon-32', 'Đ', TEAL);
    expect(Buffer.compare(first, again)).toBe(0);
    const img = await raw(again);
    expect(hexAt(img, 0, 0)).toBe(TEAL);
    expect(nonBg(img, TEAL).length).toBeGreaterThan(0);
  });
});
