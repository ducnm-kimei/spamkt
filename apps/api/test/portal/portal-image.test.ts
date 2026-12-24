import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  PORTAL_ASSET_MAX_BYTES,
  PORTAL_IMAGE_MAX_BYTES,
  SERVICE_PACKAGE_IMAGE_MAX_BYTES,
} from '@spamkt/shared';
import { checkPortalImage } from '../../src/modules/portal/portal-image.js';

const image = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#b6457f' } });

const noise = (width: number, height: number, palette = false) => {
  let seed = 123456789;
  const randomByte = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed & 255;
  };
  const colors = Buffer.from(Array.from({ length: 256 * 3 }, randomByte));
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < pixels.length; i += 3) {
    const color = randomByte() * 3;
    for (let channel = 0; channel < 3; channel += 1)
      pixels[i + channel] = palette ? colors[color + channel]! : randomByte();
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } });
};

it('keeps a palette PNG cover that grows past the cap on truecolor encoding', async () => {
  const width = 2048;
  const height = 1024;
  const cap = PORTAL_ASSET_MAX_BYTES.cover;
  const input = await noise(width, height, true).png({ palette: true }).toBuffer();
  expect(input.byteLength).toBeLessThanOrEqual(cap);
  expect((await sharp(input).rotate().png().toBuffer()).byteLength).toBeGreaterThan(cap);
  const checked = await checkPortalImage('cover', input);
  expect(checked).not.toBeNull();
  expect(checked!.type).toBe('image/png');
  expect(checked!.bytes.byteLength).toBeLessThanOrEqual(cap);
  expect(await sharp(checked!.bytes).metadata()).toMatchObject({ width, height });
}, 30_000);

it('keeps a low-quality JPEG cover that grows past the cap at quality 90', async () => {
  const width = 4096;
  const height = 3072;
  const cap = PORTAL_ASSET_MAX_BYTES.cover;
  const input = await noise(width, height).jpeg({ quality: 20 }).toBuffer();
  expect(input.byteLength).toBeLessThanOrEqual(cap);
  expect((await sharp(input).rotate().jpeg({ quality: 90 }).toBuffer()).byteLength).toBeGreaterThan(
    cap,
  );
  const checked = await checkPortalImage('cover', input);
  expect(checked).not.toBeNull();
  expect(checked!.type).toBe('image/jpeg');
  expect(checked!.bytes.byteLength).toBeLessThanOrEqual(cap);
  expect(await sharp(checked!.bytes).metadata()).toMatchObject({ width, height });
}, 30_000);

it.each([
  ['png', 512],
  ['jpeg', 1024],
] as const)('keeps logo %s type and resizes to 512 square', async (format, size) => {
  const checked = await checkPortalImage(
    'logo',
    await image(size, size).toFormat(format).toBuffer(),
  );
  expect(checked?.type).toBe(`image/${format}`);
  expect(await sharp(checked!.bytes).metadata()).toMatchObject({ width: 512, height: 512 });
});

it.each([
  [511, 511],
  [600, 500],
  [5000, 5000],
])('rejects logo %ix%i', async (w, h) => {
  expect(await checkPortalImage('logo', await image(w!, h!).png().toBuffer())).toBeNull();
});

it('keeps cover WebP size and type', async () => {
  const checked = await checkPortalImage('cover', await image(1600, 600).webp().toBuffer());
  expect(checked?.type).toBe('image/webp');
  expect(await sharp(checked!.bytes).metadata()).toMatchObject({ width: 1600, height: 600 });
});

it.each([
  [800, 600],
  [2000, 200],
])('rejects cover %ix%i', async (w, h) => {
  expect(await checkPortalImage('cover', await image(w!, h!).png().toBuffer())).toBeNull();
});

it.each([
  Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  Buffer.from('GIF89a'),
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]),
])('rejects unsupported or corrupt bytes %#', async (bytes) => {
  expect(await checkPortalImage('logo', bytes)).toBeNull();
});

it('removes EXIF metadata', async () => {
  const input = await image(1024, 1024).jpeg().withMetadata().toBuffer();
  expect((await sharp(input).metadata()).exif).toBeDefined();
  const checked = await checkPortalImage('logo', input);
  expect((await sharp(checked!.bytes).metadata()).exif).toBeUndefined();
});

it('checks oriented dimensions and rotates the output', async () => {
  const input = await image(600, 1600).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const checked = await checkPortalImage('cover', input);
  expect(await sharp(checked!.bytes).metadata()).toMatchObject({ width: 1600, height: 600 });
  const invalid = await image(1600, 600).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  expect(await checkPortalImage('cover', invalid)).toBeNull();
});

it.each([
  [599, 400, false],
  [600, 399, false],
  [600, 400, true],
  [4097, 600, false],
] as const)('package image %i x %i accepted: %s', async (width, height, ok) => {
  const checked = await checkPortalImage('package', await image(width, height).png().toBuffer());
  expect(checked === null).toBe(!ok);
  // Re-encoded only, never resized.
  if (checked) expect(await sharp(checked.bytes).metadata()).toMatchObject({ width, height });
});

it('keeps the package image type and refuses gif, text and over 3 MB', async () => {
  for (const [format, type] of [
    ['png', 'image/png'],
    ['jpeg', 'image/jpeg'],
    ['webp', 'image/webp'],
  ] as const) {
    const checked = await checkPortalImage('package', await image(800, 600)[format]().toBuffer());
    expect(checked?.type).toBe(type);
  }
  expect(await checkPortalImage('package', await image(800, 600).gif().toBuffer())).toBeNull();
  expect(await checkPortalImage('package', Buffer.from('not an image'))).toBeNull();
  const big = Buffer.concat([
    await image(800, 600).png().toBuffer(),
    Buffer.alloc(SERVICE_PACKAGE_IMAGE_MAX_BYTES),
  ]);
  expect(await checkPortalImage('package', big)).toBeNull();
});

describe.each(['product', 'service'] as const)('%s image (S28-02a)', (kind) => {
  it.each(['png', 'jpeg', 'webp'] as const)(
    'accepts a 600 x 400 %s, re-encoded only',
    async (format) => {
      const checked = await checkPortalImage(kind, await image(600, 400)[format]().toBuffer());
      expect(checked?.type).toBe(`image/${format}`);
      expect(await sharp(checked!.bytes).metadata()).toMatchObject({ width: 600, height: 400 });
    },
  );

  it.each([
    [599, 400],
    [600, 399],
    [4097, 600],
  ])('rejects %i x %i', async (w, h) => {
    expect(await checkPortalImage(kind, await image(w!, h!).png().toBuffer())).toBeNull();
  });

  it('rejects bytes over 3 MB and spoofed bytes', async () => {
    const big = Buffer.concat([
      await image(800, 600).png().toBuffer(),
      Buffer.alloc(PORTAL_IMAGE_MAX_BYTES[kind]),
    ]);
    expect(await checkPortalImage(kind, big)).toBeNull();
    expect(await checkPortalImage(kind, Buffer.from('this is plain text, not a png'))).toBeNull();
    expect(await checkPortalImage(kind, await image(800, 600).gif().toBuffer())).toBeNull();
  });

  it('checks oriented dimensions and rotates the output', async () => {
    const input = await image(400, 600).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const checked = await checkPortalImage(kind, input);
    expect(await sharp(checked!.bytes).metadata()).toMatchObject({ width: 600, height: 400 });
    const small = await image(600, 400).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    expect(await checkPortalImage(kind, small)).toBeNull();
  });
});

it('keeps the cover and logo rules when the catalog kinds share the 600 x 400 gate', async () => {
  expect(await checkPortalImage('cover', await image(600, 400).png().toBuffer())).toBeNull();
  expect(await checkPortalImage('logo', await image(600, 400).png().toBuffer())).toBeNull();
  expect(await checkPortalImage('logo', await image(512, 512).png().toBuffer())).not.toBeNull();
});
