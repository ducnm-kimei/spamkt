// Brand icon renderer (S23-01a): pure, no I/O. One verified logo -> the five installed-app icons, the
// background colour of the opaque ones, and the quality warnings. Any input that is not a decodable
// png/jpeg/webp logo (<= 4096 px a side, some visible pixel) yields null; this module never throws.
import { createHash } from 'node:crypto';
import { contrastRatio } from '@spamkt/shared';
import sharp from 'sharp';
import {
  type BrandIconName,
  detectLogoContentType,
  ICON_VERSION_PATTERN,
} from '../../platform/storage/branding-storage.js';

export type LogoIconWarning = 'LOGO_TOO_SMALL' | 'LOGO_NOT_SQUARE' | 'LOGO_LOW_CONTRAST';

export interface IconSet {
  files: Record<BrandIconName, Buffer>;
  /** `#rrggbb` behind the logo on the opaque (maskable and Apple) icons. */
  background: string;
  warnings: LogoIconWarning[];
}

const MIN_BACKGROUND_CONTRAST = 3;
const MAX_SIDE = 4096;
const MIN_GOOD_SIDE = 512;
const FORMAT_OF = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' } as const;
const HEX = /^#[0-9a-f]{6}$/;
const hex2 = (n: number) => Math.round(n).toString(16).padStart(2, '0');

/**
 * The first of [brand colour, white] that keeps a 3:1 contrast with the logo's mean colour; when
 * neither does, the one with the larger ratio and `lowContrast: true`.
 */
export function chooseBackground(
  mean: string,
  brand: string | null,
): { color: string; lowContrast: boolean } {
  const candidates = [...(brand !== null && HEX.test(brand) ? [brand] : []), '#ffffff'];
  let best = { color: '#ffffff', ratio: -1 };
  for (const color of candidates) {
    const ratio = contrastRatio(mean, color);
    if (ratio >= MIN_BACKGROUND_CONTRAST) return { color, lowContrast: false };
    if (ratio > best.ratio) best = { color, ratio };
  }
  return { color: best.color, lowContrast: true };
}

/** The set for a stored logo, or null when the bytes are not a usable logo. Never throws. */
export async function renderIconSet(
  bytes: Uint8Array,
  brand: string | null,
): Promise<IconSet | null> {
  try {
    const type = detectLogoContentType(bytes.subarray(0, 16));
    if (type === undefined) return null;
    const open = () =>
      sharp(bytes, { limitInputPixels: 16_777_216, failOn: 'error', pages: 1 }).timeout({
        seconds: 10,
      });
    const meta = await open().metadata();
    if (meta.format !== FORMAT_OF[type]) return null;
    const [w, h] =
      (meta.orientation ?? 1) >= 5 ? [meta.height, meta.width] : [meta.width, meta.height];
    if (!w || !h || w > MAX_SIDE || h > MAX_SIDE) return null;
    const warnings: LogoIconWarning[] = [];
    if (Math.max(w, h) < MIN_GOOD_SIDE) warnings.push('LOGO_TOO_SMALL');
    if (w !== h) warnings.push('LOGO_NOT_SQUARE');

    const small = await open()
      .rotate()
      .ensureAlpha()
      .resize(64, 64, { fit: 'inside' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { channels } = small.info;
    let red = 0;
    let green = 0;
    let blue = 0;
    let count = 0;
    for (let at = 0; at + channels <= small.data.length; at += channels) {
      if (small.data[at + 3]! < 128) continue;
      red += small.data[at]!;
      green += small.data[at + 1]!;
      blue += small.data[at + 2]!;
      count += 1;
    }
    if (count === 0) return null;
    const mean = `#${hex2(red / count)}${hex2(green / count)}${hex2(blue / count)}`;
    const chosen = chooseBackground(mean, brand);
    if (chosen.lowContrast) warnings.push('LOGO_LOW_CONTRAST');

    const fitted = (n: number) =>
      open()
        .rotate()
        .ensureAlpha()
        .resize(n, n, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png()
        .toBuffer();
    // Opaque icons scale the logo to the frame edge; a transparent logo keeps the chosen colour
    // behind it. `contain` never distorts a non-square logo.
    const onBackground = async (size: number) =>
      sharp({ create: { width: size, height: size, channels: 3, background: chosen.color } })
        .composite([{ input: await fitted(size), left: 0, top: 0 }])
        .removeAlpha()
        .png()
        .toBuffer();

    const files: Record<BrandIconName, Buffer> = {
      'favicon-32': await fitted(32),
      'icon-192': await fitted(192),
      'icon-512': await fitted(512),
      'icon-512-maskable': await onBackground(512),
      'apple-touch-icon-180': await onBackground(180),
    };
    return { files, background: chosen.color, warnings };
  } catch {
    return null;
  }
}

/** 20 hex chars that change with the logo bytes, the background colour or the logo object key. */
export function iconVersionOf(bytes: Uint8Array, background: string, logoKey: string): string {
  const digest = createHash('sha256').update(bytes).digest('hex');
  // Bump the suffix when the rendered geometry changes; existing stored sets refresh through
  // BrandIconService.refresh (attach, brand-colour change or the operational refresh after deploy).
  return createHash('sha256')
    .update(`icons-r2\0${digest}\0${background}\0${logoKey}`)
    .digest('hex')
    .slice(0, 20);
}

/** The logo key and a well-formed icon version from a tenant's stored settings; nothing else. */
export function storedLogoState(settings: unknown): { logoKey?: string; iconVersion?: string } {
  if (typeof settings !== 'object' || settings === null) return {};
  const { logoKey, logoIconVersion } = settings as Record<string, unknown>;
  return {
    ...(typeof logoKey === 'string' ? { logoKey } : {}),
    ...(typeof logoIconVersion === 'string' && ICON_VERSION_PATTERN.test(logoIconVersion)
      ? { iconVersion: logoIconVersion }
      : {}),
  };
}
