import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  AVATAR_MAX_BYTES,
  AvatarImageError,
  avatarHash,
  makeAvatar,
} from '../../../src/modules/chat/media/avatar-image.js';

const base = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#226688' } });
const fixtures = {
  jpeg: () => base(600, 300).jpeg().toBuffer(),
  png: () => base(600, 300).png().toBuffer(),
  webp: () => base(600, 300).webp().toBuffer(),
  gif: () => base(600, 300).gif().toBuffer(),
};
const rejected = async (bytes: Uint8Array) => {
  const error = await makeAvatar(bytes).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AvatarImageError);
  expect(error).toMatchObject({ code: 'bad_image' });
  return error as AvatarImageError;
};

describe('makeAvatar', () => {
  it.each(Object.keys(fixtures) as (keyof typeof fixtures)[])(
    'normalizes %s to a 240x240 webp',
    async (type) => {
      const out = await makeAvatar(await fixtures[type]());
      const buffer = Buffer.from(out.bytes);
      expect(buffer.toString('ascii', 0, 4)).toBe('RIFF');
      expect(buffer.toString('ascii', 8, 12)).toBe('WEBP');
      expect(await sharp(buffer).metadata()).toMatchObject({ width: 240, height: 240 });
      expect(out.hash).toMatch(/^[0-9a-f]{32}$/);
      expect(out.hash).toBe(avatarHash(out.bytes));
    },
  );

  it('is deterministic for the same input', async () => {
    const input = await fixtures.png();
    const [a, b] = [await makeAvatar(input), await makeAvatar(input)];
    expect(a.hash).toBe(b.hash);
  });

  it('applies EXIF orientation and strips metadata', async () => {
    const bytes = await base(100, 50).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const out = await makeAvatar(bytes);
    const meta = await sharp(out.bytes).metadata();
    expect(meta).toMatchObject({ width: 240, height: 240 });
    expect(meta.exif).toBeUndefined();
  });

  it('keeps one still frame of an animated gif', async () => {
    const frames = await Promise.all(
      ['#ff0000', '#00ff00'].map((background) =>
        sharp({ create: { width: 20, height: 20, channels: 3, background } })
          .raw()
          .toBuffer(),
      ),
    );
    const gif = await sharp(Buffer.concat(frames), {
      raw: { width: 20, height: 40, channels: 3 },
    })
      .gif({ loop: 0, delay: [100, 100] })
      .toBuffer();
    const out = await makeAvatar(gif);
    const meta = await sharp(out.bytes).metadata();
    expect(meta.pages ?? 1).toBe(1);
    expect(meta).toMatchObject({ width: 240, height: 240 });
  });

  it('rejects non-image and unsupported bytes without leaking them', async () => {
    const enc = (text: string) => new TextEncoder().encode(text);
    for (const bytes of [
      enc('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      enc('<!doctype html><html><body>hi</body></html>'),
      enc('just plain text'),
      new Uint8Array(0),
      Uint8Array.of(1, 2, 3),
      Uint8Array.of(0xff, 0xd8),
    ]) {
      const error = await rejected(bytes);
      expect(error.message).not.toContain('svg');
      expect(error.message).not.toContain('html');
    }
  });

  it('rejects a truncated png', async () => {
    const png = await fixtures.png();
    await rejected(png.subarray(0, Math.floor(png.length / 2)));
  });

  it('rejects images over the pixel budget', async () => {
    await rejected(await base(2100, 2100).png().toBuffer());
  });

  it('rejects inputs over the byte budget', async () => {
    const big = new Uint8Array(AVATAR_MAX_BYTES + 1);
    big.set([0xff, 0xd8, 0xff]);
    await rejected(big);
  });
});
