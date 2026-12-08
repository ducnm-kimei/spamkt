import sharp from 'sharp';
import { expect, it } from 'vitest';
import { checkPortalImage } from '../../src/modules/portal/portal-image.js';

const image = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#b6457f' } });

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
