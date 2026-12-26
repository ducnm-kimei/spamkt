// US-CMP-26 (CLAUDE.md invariants 1, 2, 7, 10): the one image of a broadcast campaign. An upload is
// checked by content (JPEG/PNG, at most 5 MB), re-encoded without any metadata and stored under
// tenants/<tenant>/campaign/<branch>/<id>; create/patch attach it by id, so the image changes with
// the text under the same version, permission and approval rules. Objects are never overwritten or
// deleted: sent messages point at them. No key or file name in a log or audit row.
import {
  API_ERROR_CODES,
  CAMPAIGN_ERROR_CODES,
  CAMPAIGN_IMAGE_MIME_TYPES,
  type CampaignImageDto,
  type CampaignImageMimeType,
  CHAT_IMAGE_ERROR_CODES,
  MAX_CAMPAIGN_IMAGE_BYTES,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { AppException } from '../../platform/errors/problem.filter.js';
import { type MediaStorage, MediaStorageError } from '../../platform/storage/media-storage.js';
import { replyImageDimensions } from '../chat/send/image-upload.js';
import { scrubClinicalImage, sniffClinicalImage } from '../customer/clinical/clinical-image.js';

export const CAMPAIGN_IMAGE_STORAGE = 'CAMPAIGN_IMAGE_STORAGE';
export type CampaignImageStorage = Pick<
  MediaStorage,
  'campaignImageKey' | 'putObject' | 'getObject' | 'createReadUrl'
> | null;
/** The campaigns.image_* columns of one stored image. */
export type StoredCampaignImage = CampaignImageDto & { storageKey: string };

const typeOf = (bytes: Uint8Array): CampaignImageMimeType | undefined => {
  const type = sniffClinicalImage(bytes);
  return CAMPAIGN_IMAGE_MIME_TYPES.find((t) => t === type);
};
const unavailable = () => new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE);

async function describe(bytes: Uint8Array, mimeType: CampaignImageMimeType) {
  const size = await replyImageDimensions(bytes, mimeType);
  return size === null ? null : { mimeType, sizeBytes: bytes.byteLength, ...size };
}

/** Checks, strips and stores an uploaded image; the caller has checked the branch scope. */
export async function storeCampaignImage(
  storage: CampaignImageStorage,
  tenantId: string,
  branchId: string,
  bytes: Uint8Array,
): Promise<CampaignImageDto & { imageId: string }> {
  const tooLarge = () => new AppException(413, CHAT_IMAGE_ERROR_CODES.IMAGE_TOO_LARGE);
  const invalid = () => new AppException(400, CHAT_IMAGE_ERROR_CODES.IMAGE_INVALID);
  if (bytes.byteLength > MAX_CAMPAIGN_IMAGE_BYTES) throw tooLarge();
  const mimeType = typeOf(bytes);
  if (mimeType === undefined) throw new AppException(415, CHAT_IMAGE_ERROR_CODES.IMAGE_UNSUPPORTED);
  const clean = await scrubClinicalImage(bytes, mimeType);
  if (clean === null) throw invalid();
  if (clean.byteLength > MAX_CAMPAIGN_IMAGE_BYTES) throw tooLarge();
  const meta = await describe(clean, mimeType);
  if (meta === null) throw invalid();
  if (storage === null) throw unavailable();
  const imageId = uuidv7();
  try {
    const key = storage.campaignImageKey(tenantId, branchId, imageId);
    await storage.putObject(tenantId, key, clean, mimeType);
  } catch (error) {
    if (!(error instanceof MediaStorageError)) throw error;
    throw unavailable();
  }
  return { imageId, ...meta };
}

/** The stored image `imageId` of this tenant and branch, read back from its object; 422 when there
 * is none (another branch's or tenant's id looks the same as a missing one), 503 when the store
 * cannot be read. */
export async function resolveCampaignImage(
  storage: CampaignImageStorage,
  tenantId: string,
  branchId: string,
  imageId: string,
): Promise<StoredCampaignImage> {
  if (storage === null) throw unavailable();
  const gone = () => new AppException(422, CAMPAIGN_ERROR_CODES.CAMPAIGN_IMAGE_UNAVAILABLE);
  const storageKey = storage.campaignImageKey(tenantId, branchId, imageId);
  let bytes: Uint8Array;
  try {
    bytes = await storage.getObject(tenantId, storageKey);
  } catch (error) {
    if (!(error instanceof MediaStorageError)) throw error;
    throw error.missing ? gone() : unavailable();
  }
  const mimeType = typeOf(bytes);
  if (mimeType === undefined || bytes.byteLength > MAX_CAMPAIGN_IMAGE_BYTES) throw gone();
  const meta = await describe(bytes, mimeType);
  if (meta === null) throw gone();
  return { storageKey, ...meta };
}
