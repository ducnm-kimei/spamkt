// Outbound image validation ported from workshopman-crm (S14-14): the bytes decide the type, and a
// header-only metadata read bounds dimensions without decoding every pixel (no decompression bomb).
import {
  API_ERROR_CODES,
  CHAT_IMAGE_ERROR_CODES,
  MAX_SEND_IMAGE_BYTES,
  SEND_IMAGE_MIME_TYPES,
  sniffMediaType,
  type SendImageMimeType,
} from '@spamkt/shared';
import type { Request } from 'express';
import sharp from 'sharp';
import { AppException } from '../../../platform/errors/problem.filter.js';

export const REPLY_IMAGE_MAX_DIMENSION = 16_384;
const FORMATS: Record<SendImageMimeType, string> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** The accepted image type of these bytes, or null (unsupported / not an image). */
export function replyImageType(bytes: Uint8Array): SendImageMimeType | null {
  const type = sniffMediaType(bytes);
  return (SEND_IMAGE_MIME_TYPES as readonly string[]).includes(type)
    ? (type as SendImageMimeType)
    : null;
}

/** Dimensions from the image header; null when unreadable or outside 1..16384 per side. */
export async function replyImageDimensions(
  bytes: Uint8Array,
  mimeType: SendImageMimeType,
): Promise<{ width: number; height: number } | null> {
  try {
    const image = sharp(bytes, {
      limitInputPixels: REPLY_IMAGE_MAX_DIMENSION * REPLY_IMAGE_MAX_DIMENSION,
      failOn: 'error',
      animated: false,
    }).timeout({ seconds: 5 });
    const metadata = await image.metadata();
    if (metadata.format !== FORMATS[mimeType]) return null;
    const { width, height } = metadata;
    if (
      width === undefined ||
      height === undefined ||
      width < 1 ||
      height < 1 ||
      width > REPLY_IMAGE_MAX_DIMENSION ||
      height > REPLY_IMAGE_MAX_DIMENSION
    )
      return null;
    return { width, height };
  } catch {
    return null;
  }
}

export function validReplyImageBytes(length: number): boolean {
  return length > 0 && length <= MAX_SEND_IMAGE_BYTES;
}

const tooLarge = () => new AppException(413, CHAT_IMAGE_ERROR_CODES.IMAGE_TOO_LARGE);
const invalid = () => new AppException(400, CHAT_IMAGE_ERROR_CODES.IMAGE_INVALID);

/**
 * Raw request body at most `max` bytes (default 25 MiB): a declared or streamed size over the
 * cap is IMAGE_TOO_LARGE, an empty body IMAGE_INVALID. On refusal the rest of the body is
 * discarded and the caller answers with `Connection: close`.
 */
export function readReplyImageBody(
  req: Request,
  types: readonly string[] = SEND_IMAGE_MIME_TYPES,
  max: number = MAX_SEND_IMAGE_BYTES,
): Promise<Uint8Array> {
  const type = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (type === undefined || !types.includes(type))
    return Promise.reject(new AppException(415, CHAT_IMAGE_ERROR_CODES.IMAGE_UNSUPPORTED));
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > max) return Promise.reject(tooLarge());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const stop = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onError);
    };
    const onData = (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += bytes.byteLength;
      if (total > max) {
        stop();
        chunks.length = 0;
        req.resume();
        reject(tooLarge());
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = () => {
      stop();
      if (total === 0) reject(invalid());
      else resolve(new Uint8Array(Buffer.concat(chunks, total)));
    };
    const onError = () => {
      stop();
      reject(new AppException(400, API_ERROR_CODES.BAD_REQUEST));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
  });
}
