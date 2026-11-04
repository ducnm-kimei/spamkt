import sharp from 'sharp';

sharp.cache(false);

export const THUMBNAIL_MAX_PX = 320;
export const THUMBNAIL_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;

export async function makeThumbnail(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
  if (!THUMBNAIL_TYPES.some((type) => type === mimeType)) return null;
  try {
    const image = sharp(bytes, {
      limitInputPixels: 24_000_000,
      failOn: 'error',
      animated: false,
    }).timeout({ seconds: 5 });
    const metadata = await image.metadata();
    if (!metadata.width || !metadata.height) return null;
    const swap =
      metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8;
    const width = swap ? metadata.height : metadata.width;
    const height = swap ? metadata.width : metadata.height;
    const output = await image
      .rotate()
      .resize(THUMBNAIL_MAX_PX, THUMBNAIL_MAX_PX, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 70 })
      .toBuffer();
    return { bytes: output, width, height };
  } catch {
    return null;
  }
}
