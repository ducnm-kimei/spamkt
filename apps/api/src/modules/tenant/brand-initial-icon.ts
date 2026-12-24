// Default and initial-letter brand icons (S23-02a): the five installed-app icons drawn by the API for
// a tenant without a logo (a flat tile with the first letter of the name) and for the default spamkt
// brand (a ring on the brand colour). Pure rendering, no I/O besides the font file; never throws.
import { createHash } from 'node:crypto';
import { type BrandIconName, contrastRatio, LEGACY_BRAND_COLOR_HEX } from '@spamkt/shared';
import sharp from 'sharp';

export const DEFAULT_BRAND_HEX: string = LEGACY_BRAND_COLOR_HEX.pink;
const sha20 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 20);
/** Version of the default spamkt icon set (bump the suffix when the drawing changes). */
export const DEFAULT_ICON_VERSION = sha20('default-r1');
export const ICON_PIXELS: Record<BrandIconName, number> = {
  'favicon-32': 32,
  'icon-192': 192,
  'icon-512': 512,
  'icon-512-maskable': 512,
  'apple-touch-icon-180': 180,
};
/** Installed by `fonts-dejavu-core` in the api and tools images. */
export const INITIAL_FONT_FILE = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

const CACHE_MAX = 256;
const HEX = /^#[0-9a-f]{6}$/;

/** Version of the initial-letter set: depends on the letter and colour only, not on tenant or name. */
export function initialIconVersion(letter: string, colour: string): string {
  return sha20(`initial-r1\0${letter.normalize('NFC')}\0${colour.toLowerCase()}`);
}

const defaults = new Map<BrandIconName, Promise<Buffer>>();

/** The default spamkt icon: a white ring on the default brand colour. */
export function renderDefaultIcon(name: BrandIconName): Promise<Buffer> {
  let pending = defaults.get(name);
  if (pending === undefined) {
    const s = ICON_PIXELS[name];
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" ` +
      `viewBox="0 0 ${s} ${s}">` +
      `<rect width="${s}" height="${s}" fill="${DEFAULT_BRAND_HEX}"/>` +
      `<circle cx="${s / 2}" cy="${s / 2}" r="${0.26 * s}" fill="none" stroke="#ffffff" stroke-width="${0.08 * s}"/>` +
      '</svg>';
    pending = sharp(Buffer.from(svg)).removeAlpha().png().toBuffer();
    defaults.set(name, pending);
    pending.catch(() => defaults.delete(name));
  }
  return pending;
}

const xmlEscape = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const tile = (size: number, colour: string) =>
  sharp({ create: { width: size, height: size, channels: 3, background: colour } })
    .png()
    .toBuffer();

const cache = new Map<string, Buffer>();

/**
 * The icon `name` with `letter` centred on `colour` (`#rrggbb`, else the default brand colour). The
 * glyph is white or near-black, whichever contrasts more. A blank letter or any failure gives the
 * plain colour tile.
 */
export async function renderInitialIcon(
  name: BrandIconName,
  letter: string,
  colour: string,
): Promise<Buffer> {
  const bg = HEX.test(colour) ? colour : DEFAULT_BRAND_HEX;
  const size = ICON_PIXELS[name];
  const key = `${name}|${letter}|${bg}`;
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  let out: Buffer;
  try {
    if (letter.trim() === '') {
      out = await tile(size, bg);
    } else {
      const light = contrastRatio(bg, '#ffffff') >= contrastRatio(bg, '#111111');
      const fg = light ? '#ffffff' : '#111111';
      const box = Math.round(size * (name === 'favicon-32' ? 0.62 : 0.5));
      const glyph = await sharp({
        text: {
          text: `<span foreground="${fg}" weight="bold">${xmlEscape(letter)}</span>`,
          fontfile: INITIAL_FONT_FILE,
          font: 'DejaVu Sans',
          rgba: true,
          width: box,
          height: box,
        },
      })
        .png()
        .trim()
        .resize(box, box, { fit: 'inside' })
        .toBuffer();
      const placed = await sharp(glyph).metadata();
      const left = Math.round((size - (placed.width ?? box)) / 2);
      const top = Math.round((size - (placed.height ?? box)) / 2);
      out = await sharp({ create: { width: size, height: size, channels: 3, background: bg } })
        .composite([{ input: glyph, left, top }])
        .removeAlpha()
        .png()
        .toBuffer();
    }
  } catch {
    try {
      out = await tile(size, bg);
    } catch {
      out = Buffer.alloc(0);
    }
  }
  if (out.length > 0) {
    cache.set(key, out);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  }
  return out;
}
