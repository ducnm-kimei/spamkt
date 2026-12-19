// S23-01a: the pure brand icon renderer (logo bytes -> five PNG icons, background, warnings). No DB.
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  chooseBackground,
  iconVersionOf,
  renderIconSet,
  storedLogoState,
} from '../../src/modules/tenant/brand-icons.js';
import { BRAND_ICON_NAMES } from '../../src/platform/storage/branding-storage.js';

type Rgba = { r: number; g: number; b: number; alpha: number };
const RED: Rgba = { r: 255, g: 0, b: 0, alpha: 1 };
const solid = (width: number, height: number, background: Rgba = RED) =>
  sharp({ create: { width, height, channels: 4, background } });
const png = (width: number, height: number, background?: Rgba) =>
  solid(width, height, background).png().toBuffer();
const squareOnTransparent = async () =>
  solid(600, 600, { r: 0, g: 0, b: 0, alpha: 0 })
    .composite([{ input: await png(300, 300), left: 150, top: 150 }])
    .png()
    .toBuffer();
const rawOf = async (bytes: Buffer) => {
  const out = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: out.data, width: out.info.width, height: out.info.height };
};

describe('renderIconSet', () => {
  it('renders five png icons of the right sizes from a square red logo', async () => {
    const set = await renderIconSet(await png(600, 600), null);
    expect(set).not.toBeNull();
    expect(set!.background).toBe('#ffffff');
    expect(set!.warnings).toEqual([]);
    const sizes: Record<string, number> = {
      'favicon-32': 32,
      'icon-192': 192,
      'icon-512': 512,
      'icon-512-maskable': 512,
      'apple-touch-icon-180': 180,
    };
    expect(Object.keys(set!.files).sort()).toEqual([...BRAND_ICON_NAMES].sort());
    for (const name of BRAND_ICON_NAMES) {
      const meta = await sharp(set!.files[name]).metadata();
      expect(meta).toMatchObject({ format: 'png', width: sizes[name], height: sizes[name] });
    }
  });

  it('keeps alpha on the any icons and flattens the maskable and Apple ones', async () => {
    const set = await renderIconSet(await squareOnTransparent(), '#1f68bc');
    expect(set).not.toBeNull();
    for (const name of ['favicon-32', 'icon-192', 'icon-512'] as const)
      expect((await sharp(set!.files[name]).metadata()).hasAlpha).toBe(true);
    for (const name of ['icon-512-maskable', 'apple-touch-icon-180'] as const) {
      expect((await sharp(set!.files[name]).metadata()).hasAlpha).toBe(false);
      const { data } = await rawOf(set!.files[name]);
      expect([data[0], data[1], data[2]]).toEqual([255, 255, 255]);
      const center = (name === 'apple-touch-icon-180' ? 90 * 180 + 90 : 256 * 512 + 256) * 4;
      expect([data[center], data[center + 1], data[center + 2]]).toEqual([255, 0, 0]);
    }
  });

  it('scales the logo to fill the maskable and Apple icon frames', async () => {
    const set = await renderIconSet(await png(600, 600), null);
    for (const name of ['icon-512-maskable', 'apple-touch-icon-180'] as const) {
      const { data, width, height } = await rawOf(set!.files[name]);
      for (const [x, y] of [
        [0, 0],
        [width - 1, 0],
        [0, height - 1],
        [width - 1, height - 1],
        [Math.floor(width / 2), Math.floor(height / 2)],
      ]) {
        const at = (y! * width + x!) * 4;
        expect([data[at], data[at + 1], data[at + 2]]).toEqual([255, 0, 0]);
      }
    }
  });

  it('letterboxes a wide logo and warns it is not square', async () => {
    const set = await renderIconSet(await png(600, 300), null);
    expect(set!.warnings).toContain('LOGO_NOT_SQUARE');
    expect(set!.warnings).not.toContain('LOGO_TOO_SMALL');
    const { data, width } = await rawOf(set!.files['icon-512']);
    for (const y of [0, 64, 127, 384, 448, 511])
      for (let x = 0; x < width; x += 1) expect(data[(y * width + x) * 4 + 3]).toBe(0);
    expect(data[(256 * width + 256) * 4 + 3]).toBe(255);
  });

  it('warns that a 400 px logo is too small, in every accepted format', async () => {
    const small = await renderIconSet(await png(400, 400), null);
    expect(small!.warnings).toEqual(['LOGO_TOO_SMALL']);
    const jpeg = await solid(400, 400).jpeg().toBuffer();
    expect((await renderIconSet(jpeg, null))!.warnings).toEqual(['LOGO_TOO_SMALL']);
    const webp = await solid(400, 400).webp().toBuffer();
    expect((await renderIconSet(webp, null))!.warnings).toEqual(['LOGO_TOO_SMALL']);
  });

  it('renders jpeg and webp logos', async () => {
    for (const bytes of [
      await solid(600, 600).jpeg().toBuffer(),
      await solid(600, 600).webp().toBuffer(),
    ]) {
      const set = await renderIconSet(bytes, null);
      expect(set).not.toBeNull();
      expect(set!.warnings).toEqual([]);
      expect((await sharp(set!.files['icon-192']).metadata()).width).toBe(192);
      expect((await sharp(set!.files['apple-touch-icon-180']).metadata()).width).toBe(180);
    }
  });

  it('warns about low contrast and falls back to white', async () => {
    const grey = await png(600, 600, { r: 170, g: 170, b: 170, alpha: 1 });
    const set = await renderIconSet(grey, '#b6457f');
    expect(set!.warnings).toEqual(['LOGO_LOW_CONTRAST']);
    expect(set!.background).toBe('#ffffff');
  });

  it('returns null for anything that is not a usable logo', async () => {
    const real = await sharp({
      create: {
        width: 600,
        height: 600,
        channels: 3,
        background: '#888888',
        noise: { type: 'gaussian', mean: 128, sigma: 40 },
      },
    })
      .png()
      .toBuffer();
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const bad: Uint8Array[] = [
      Buffer.concat([signature, Buffer.from('not really a png, just junk bytes')]),
      real.subarray(0, Math.floor(real.byteLength / 2)),
      Buffer.from('<html><script>alert(1)</script></html>'),
      await png(5000, 100),
      await png(600, 600, { r: 255, g: 0, b: 0, alpha: 0 }),
      new Uint8Array(),
    ];
    for (const bytes of bad) expect(await renderIconSet(bytes, null)).toBeNull();
  });
});

describe('chooseBackground', () => {
  it.each([
    ['#ffffff', '#1f68bc', '#1f68bc', false],
    ['#1f68bc', '#1f68bc', '#ffffff', false],
    ['#aaaaaa', '#b6457f', '#ffffff', true],
    ['#d0d0d0', '#a07000', '#a07000', true],
    ['#ffffff', null, '#ffffff', true],
    ['#000000', '#b6457f', '#b6457f', false],
    ['#ffffff', 'red', '#ffffff', true],
    ['#ffffff', '#FFF', '#ffffff', true],
  ])('mean %s brand %s -> %s (lowContrast %s)', (mean, brand, color, lowContrast) => {
    expect(chooseBackground(mean, brand)).toEqual({ color, lowContrast });
  });
});

describe('iconVersionOf', () => {
  const bytes = Buffer.from('logo-bytes');
  const base = iconVersionOf(bytes, '#ffffff', 'tenants/t/branding/abc');

  it('is 20 lowercase hex characters and deterministic', () => {
    expect(base).toMatch(/^[0-9a-f]{20}$/);
    expect(iconVersionOf(bytes, '#ffffff', 'tenants/t/branding/abc')).toBe(base);
  });

  it('changes with the bytes, the background and the logo key', () => {
    expect(iconVersionOf(Buffer.from('other'), '#ffffff', 'tenants/t/branding/abc')).not.toBe(base);
    expect(iconVersionOf(bytes, '#000000', 'tenants/t/branding/abc')).not.toBe(base);
    expect(iconVersionOf(bytes, '#ffffff', 'tenants/t/branding/abd')).not.toBe(base);
  });
});

describe('storedLogoState', () => {
  it('reads a valid key and version', () => {
    expect(storedLogoState({ logoKey: 'k', logoIconVersion: 'a'.repeat(20) })).toEqual({
      logoKey: 'k',
      iconVersion: 'a'.repeat(20),
    });
  });

  it.each(['XYZ', 'a'.repeat(19), 'a'.repeat(21), 'A'.repeat(20)])(
    'drops the malformed version %s',
    (logoIconVersion) => {
      expect(storedLogoState({ logoKey: 'k', logoIconVersion })).toEqual({ logoKey: 'k' });
    },
  );

  it.each([null, 'x', 5, undefined])('gives nothing for %s', (settings) => {
    expect(storedLogoState(settings)).toEqual({});
  });
});
