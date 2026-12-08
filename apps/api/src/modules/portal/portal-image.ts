import { PORTAL_ASSET_MAX_BYTES, type PortalAssetKind } from '@spamkt/shared';
import sharp from 'sharp';
import {
  detectLogoContentType,
  type LogoContentType,
} from '../../platform/storage/branding-storage.js';

export async function checkPortalImage(
  kind: PortalAssetKind,
  bytes: Uint8Array,
): Promise<{ bytes: Uint8Array; type: LogoContentType } | null> {
  const type = detectLogoContentType(bytes.subarray(0, 16));
  if (!type || bytes.byteLength > PORTAL_ASSET_MAX_BYTES[kind]) return null;
  try {
    const input = () =>
      sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'error' }).timeout({ seconds: 10 });
    const image = input();
    const meta = await image.metadata();
    const [w, h] =
      (meta.orientation ?? 1) >= 5 ? [meta.height, meta.width] : [meta.width, meta.height];
    if (!w || !h || w > 4096 || h > 4096) return null;
    if (kind === 'logo' ? w !== h || w < 512 : w < 1024 || h < 256) return null;
    image.rotate();
    if (kind === 'logo') image.resize(512, 512);
    const output = await (
      type === 'image/png'
        ? image.png()
        : type === 'image/jpeg'
          ? image.jpeg({ quality: 90 })
          : image.webp({ quality: 90 })
    ).toBuffer();
    const cap = PORTAL_ASSET_MAX_BYTES[kind];
    if (output.byteLength <= cap) return { bytes: output, type };
    // Retry from the original bytes, never from an already lossy re-encode.
    for (const quality of type === 'image/png' ? [80] : [80, 70, 60, 40]) {
      const retry = input().rotate();
      if (kind === 'logo') retry.resize(512, 512);
      const smaller = await (
        type === 'image/png'
          ? retry.png({ palette: true, compressionLevel: 9 })
          : type === 'image/jpeg'
            ? retry.jpeg({ quality })
            : retry.webp({ quality })
      ).toBuffer();
      if (smaller.byteLength <= cap) return { bytes: smaller, type };
    }
    return null;
  } catch {
    return null;
  }
}
