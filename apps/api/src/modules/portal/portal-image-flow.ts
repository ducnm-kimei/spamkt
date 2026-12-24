// S28-02b: storage steps shared by the product and service image endpoints (the package flow
// of service-packages.service.ts, in one place). No DB access; callers own the transaction.
import { Inject, Injectable } from '@nestjs/common';
import { PORTAL_IMAGE_MAX_BYTES } from '@spamkt/shared';
import { AppException } from '../../platform/errors/problem.filter.js';
import { BrandingKeyError, BrandingStorage } from '../../platform/storage/branding-storage.js';
import { checkPortalImage } from './portal-image.js';

export type CatalogImageKind = 'product' | 'service';
export type CatalogImageCodes = { invalid: string; notUploaded: string };

@Injectable()
export class PortalImageFlow {
  constructor(@Inject(BrandingStorage) private readonly storage: BrandingStorage) {}

  createUpload(
    tenantId: string,
    kind: CatalogImageKind,
    contentType: Parameters<BrandingStorage['createPortalUpload']>[2],
  ) {
    return this.storage.createPortalUpload(tenantId, kind, contentType);
  }

  /** 400 foreign or malformed key, 409 empty slot, 422 (slot deleted) not an accepted image. */
  async readChecked(
    tenantId: string,
    kind: CatalogImageKind,
    uploadKey: string,
    codes: CatalogImageCodes,
  ) {
    try {
      this.storage.assertPortalUploadKey(tenantId, uploadKey);
    } catch (e) {
      if (e instanceof BrandingKeyError) throw new AppException(400, codes.invalid);
      throw e;
    }
    const bytes = await this.storage.readPortalUpload(
      tenantId,
      uploadKey,
      PORTAL_IMAGE_MAX_BYTES[kind],
    );
    if (bytes === undefined) throw new AppException(409, codes.notUploaded);
    const checked = bytes === 'too_large' ? null : await checkPortalImage(kind, bytes);
    if (!checked) {
      await this.discard(tenantId, uploadKey);
      throw new AppException(422, codes.invalid);
    }
    return checked;
  }

  put(
    tenantId: string,
    checked: { bytes: Uint8Array; type: Parameters<BrandingStorage['putPortalAsset']>[2] },
  ) {
    return this.storage.putPortalAsset(tenantId, checked.bytes, checked.type);
  }

  /** Best effort: a failed delete leaves an orphan object, never an error for the caller. */
  async discard(tenantId: string, key: string): Promise<void> {
    await this.storage.deletePortalObject(tenantId, key).catch(() => undefined);
  }

  /** Signed read URL, or null without a key, without storage, or when signing fails. */
  async readUrl(tenantId: string, key: string | null): Promise<string | null> {
    if (key === null || !this.storage.available) return null;
    return this.storage.createPortalReadUrl(tenantId, key).catch(() => null);
  }
}
