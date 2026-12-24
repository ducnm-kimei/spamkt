import { createHash } from 'node:crypto';
import { sniffMediaType } from '@spamkt/shared';
import sharp from 'sharp';

sharp.cache(false);

export const AVATAR_PX = 240;
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_MAX_PIXELS = 4_000_000;
const ACCEPTED = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

export class AvatarImageError extends Error {
  readonly code = 'bad_image';
  constructor() {
    super('bad avatar image');
    this.name = 'AvatarImageError';
  }
}

export function avatarHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 32);
}

/** Any jpeg/png/webp/gif → 240×240 WebP (EXIF dropped, first frame only) plus a content hash. */
export async function makeAvatar(bytes: Uint8Array): Promise<{ bytes: Uint8Array; hash: string }> {
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > AVATAR_MAX_BYTES ||
    !ACCEPTED.includes(sniffMediaType(bytes))
  )
    throw new AvatarImageError();
  let output: Buffer;
  try {
    output = await sharp(bytes, {
      limitInputPixels: AVATAR_MAX_PIXELS,
      failOn: 'warning',
      animated: false,
    })
      .timeout({ seconds: 5 })
      .rotate()
      .resize(AVATAR_PX, AVATAR_PX, { fit: 'cover', position: 'centre' })
      .webp({ quality: 80 })
      .toBuffer();
  } catch {
    throw new AvatarImageError();
  }
  if (sniffMediaType(output) !== 'image/webp') throw new AvatarImageError();
  return { bytes: output, hash: avatarHash(output) };
}
