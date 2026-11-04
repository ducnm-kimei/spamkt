import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { makeThumbnail } from '../../../src/modules/chat/media/thumbnail.js';

const png = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#226688' } })
    .png()
    .toBuffer();

describe('media thumbnails', () => {
  it.each([
    [2000, 1000, 320, 160],
    [100, 50, 100, 50],
  ])('resizes %i×%i without enlargement', async (width, height, expectedWidth, expectedHeight) => {
    const thumbnail = await makeThumbnail(await png(width, height), 'image/png');
    expect(thumbnail).toMatchObject({ width, height });
    const bytes = Buffer.from(thumbnail!.bytes);
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WEBP');
    expect(await sharp(bytes).metadata()).toMatchObject({
      width: expectedWidth,
      height: expectedHeight,
    });
  });
  it('uses dimensions after EXIF rotation', async () => {
    const bytes = await sharp(await png(100, 50))
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const thumbnail = await makeThumbnail(bytes, 'image/jpeg');
    expect(thumbnail).toMatchObject({ width: 50, height: 100 });
    expect(await sharp(thumbnail!.bytes).metadata()).toMatchObject({ width: 50, height: 100 });
  });
  it('rejects garbage image bytes and unsupported types', async () => {
    expect(await makeThumbnail(Uint8Array.of(1, 2, 3), 'image/jpeg')).toBeNull();
    expect(await makeThumbnail(Buffer.from('%PDF-1.7'), 'application/pdf')).toBeNull();
  });
  it('rejects a PNG declaring 25 million pixels (above the 24 million limit)', async () => {
    // A valid PNG signature and IHDR, including CRC, but no pixel allocation.
    const bytes = Buffer.alloc(33);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
    bytes.writeUInt32BE(13, 8);
    bytes.write('IHDR', 12);
    bytes.writeUInt32BE(5000, 16);
    bytes.writeUInt32BE(5000, 20);
    bytes[24] = 8;
    bytes[25] = 2;
    let crc = 0xffffffff;
    for (const byte of bytes.subarray(12, 29)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    bytes.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 29);
    expect(await makeThumbnail(bytes, 'image/png')).toBeNull();
  });
});
