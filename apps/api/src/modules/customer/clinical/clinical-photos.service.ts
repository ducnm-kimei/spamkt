// S3-12h (Q-28 (3a); brainstorm §3.1-3.12; US-CUS-09/10; invariants 1, 2, 7, 8): photos, 403 -> 404
// -> 409 as every clinical route. No store call inside a transaction but offline URL signing. The
// confirm checks and scrubs the upload, stores the photo, then commits row + audit (else deletes the
// photo); the upload key is never stored nor signed, always deleted. One audited view per URL. A
// delete commits row + audit, then removes the object best effort. Audit rows carry ids only.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import {
  CLINICAL_READ_EXPIRY_SECONDS,
  ClinicalStorage,
  ClinicalUploadTooLargeError,
} from '../../../platform/storage/clinical-storage.js';
import type { AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { cutOf } from '../../chat/content-mask.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { customerLineage } from '../customer-merge.repository.js';
import { permissionsOf } from '../customer.service.js';
import {
  clinicalCustomer,
  effectiveConsent,
  requireConsent,
  sessionAppointment,
} from './clinical-access.js';
import { scrubClinicalImage, sniffClinicalImage } from './clinical-image.js';
import * as repo from './clinical-photos.repository.js';
import { insertDefaultVisibility } from './clinical.repository.js';

type Actor = { tenantId: string; userId: string };
const C = shared.CLINICAL_ERROR_CODES;
const invalid = () => new AppException(415, C.PHOTO_INVALID);
const nameOf = cutOf(200);
const uuid = z.uuid();
const lineageOf = (keptId: string) => customerLineage(sql`${keptId}::uuid`);
type Need = 'clinical.view' | 'clinical.note';
const CHANGED = 'customer.clinical_changed';
/** Who wrote an audit row about which kept customer (ids only). */
const byOf = (actor: Actor, objectId: string, context?: AuditContext) => ({
  actor: { kind: 'user', id: actor.userId } as const,
  objectId,
  ...(context === undefined ? {} : { context }),
});
const tooLarge = (e: unknown): never => {
  throw e instanceof ClinicalUploadTooLargeError ? invalid() : e;
};
const quietly = (work: Promise<void>) => work.catch(() => undefined);

@Injectable()
export class ClinicalPhotosService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(ClinicalStorage) private readonly storage: ClinicalStorage,
  ) {}

  /** A presigned POST slot, issued after the access, consent and cap checks commit. */
  async slot(actor: Actor, id: string, rawBody: unknown): Promise<shared.ClinicalPhotoUpload> {
    const parsed = shared.clinicalPhotoUploadRequestSchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const { keptId, refusal } = await withTenant(actor.tenantId, (tx) => this.gate(tx, actor, id));
    if (refusal !== undefined) throw refusal;
    const upload = await this.storage.createUpload(actor.tenantId, keptId, parsed.data.contentType);
    const expiresAt = upload.expiresAt.toISOString();
    const fields = { ...upload.fields };
    return shared.clinicalPhotoUploadSchema.parse({ ...upload, fields, expiresAt });
  }

  /** Stores the uploaded photo (type from the bytes, metadata removed) and records it. */
  async create(actor: Actor, id: string, rawBody: unknown, context?: AuditContext) {
    const parsed = shared.clinicalPhotoCreateSchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const { kind, takenOn } = parsed.data;
    const appointmentId = parsed.data.appointmentId?.toLowerCase() ?? null;
    const uploadId = parsed.data.uploadId.toLowerCase();
    // 403/404 leave the upload alone; past them it is always deleted.
    const { keptId, refusal } = await withTenant(actor.tenantId, (tx) =>
      this.gate(tx, actor, id, undefined, appointmentId),
    );
    const { tenantId } = actor;
    try {
      if (refusal !== undefined) throw refusal;
      const bytes = await this.storage.readUpload(tenantId, keptId, uploadId).catch(tooLarge);
      if (bytes === undefined) throw new AppException(409, C.PHOTO_NOT_UPLOADED);
      const mime = sniffClinicalImage(bytes);
      const clean = mime && (await scrubClinicalImage(bytes, mime));
      if (!mime || !clean || clean.byteLength > shared.CLINICAL_PHOTO_MAX_BYTES) throw invalid();
      const photoId = uuidv7();
      const storageKey = await this.storage.putPhoto(tenantId, keptId, photoId, mime, clean);
      const row = { id: photoId, kind, storageKey, mimeType: mime, sizeBytes: clean.byteLength };
      const by = { takenOn: takenOn ?? null, uploadedBy: actor.userId, appointmentId };
      const meta = await withTenant(tenantId, async (tx) => {
        const gate = await this.gate(tx, actor, id, 'update', appointmentId);
        if (gate.refusal !== undefined) throw gate.refusal;
        const made = await repo.insertPhoto(tx, { ...row, ...by, customerId: gate.keptId });
        const item = { itemKind: 'photo', itemId: photoId, customerId: gate.keptId } as const;
        const visibility = await insertDefaultVisibility(tx, { ...item, userId: actor.userId });
        const after = { section: 'photo', action: 'created', itemId: photoId } as const;
        const audit = byOf(actor, gate.keptId, context);
        await this.audit.record(tx, { action: CHANGED, after, ...audit });
        return { ...made, visibility };
      }).catch(async (error: unknown) => {
        await quietly(this.storage.deleteObject(tenantId, storageKey));
        throw error;
      });
      const uploadedBy = { id: meta.uploadedBy.id, name: nameOf(meta.uploadedBy.name, false) };
      return shared.clinicalPhotoMetaSchema.parse({ ...meta, uploadedBy });
    } finally {
      const uploadKey = this.storage.uploadKey(tenantId, keptId, uploadId);
      await quietly(this.storage.deleteObject(tenantId, uploadKey));
    }
  }

  /** A signed URL (≤ 300 s) of one photo of the lineage; one audited view per URL. */
  async url(actor: Actor, id: string, photoId: string, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const { keptId, photo, itemId } = await this.photoOf(tx, actor, id, photoId, 'clinical.view');
      const after = { sections: ['photo'], itemIds: [itemId] };
      const by = byOf(actor, keptId, context);
      await this.audit.record(tx, { action: 'customer.clinical_viewed', after, ...by });
      const expiresAt = new Date(Date.now() + CLINICAL_READ_EXPIRY_SECONDS * 1000).toISOString();
      const { storageKey, mimeType } = photo;
      const url = await this.storage.createReadUrl(actor.tenantId, storageKey, mimeType);
      return shared.clinicalPhotoUrlSchema.parse({ photoId: itemId, url, expiresAt });
    });
  }

  /** Deletes row + audit in one transaction; the object best effort after COMMIT. */
  async remove(actor: Actor, id: string, photoId: string, context?: AuditContext): Promise<void> {
    const key = await withTenant(actor.tenantId, async (tx) => {
      const { keptId, photo, itemId } = await this.photoOf(tx, actor, id, photoId, 'clinical.note');
      if (!(await repo.deletePhoto(tx, itemId))) throw scopedNotFound();
      const after = { section: 'photo', action: 'deleted', itemId } as const;
      await this.audit.record(tx, { action: CHANGED, after, ...byOf(actor, keptId, context) });
      return photo.storageKey;
    });
    await quietly(this.storage.deleteObject(actor.tenantId, key));
  }

  /** 403 -> 404 (customer.clinical.note), then the 409 to answer, if any: consent, then the cap. */
  private async gate(
    tx: Tx,
    actor: Actor,
    id: string,
    lock?: 'update',
    appointmentId?: string | null,
  ) {
    const effective = await permissionsOf(tx, actor.userId);
    const keptId = await clinicalCustomer(tx, effective, actor.userId, id, 'clinical.note', lock);
    // requireConsent's rule (clinical-access.ts), answered instead of thrown.
    if ((await effectiveConsent(tx, keptId))?.status !== 'granted')
      return { keptId, refusal: new AppException(409, C.CONSENT_REQUIRED) };
    const full = (await repo.countPhotos(tx, lineageOf(keptId))) >= shared.CLINICAL_PHOTO_MAX;
    if (full) return { keptId, refusal: new AppException(409, C.PHOTO_LIMIT_REACHED) };
    // The session of a photo: scoped 404 for a foreign appointment, 409 before check-in.
    // Answered as a refusal like the others, so the upload is still deleted.
    const session =
      appointmentId == null
        ? undefined
        : await sessionAppointment(tx, keptId, appointmentId).then(
            () => undefined,
            (e: unknown) => (e instanceof AppException ? e : Promise.reject(e)),
          );
    return { keptId, refusal: session };
  }

  /** 403 -> 404 -> 409 CONSENT_REQUIRED -> the photo of the lineage, else the scoped 404. */
  private async photoOf(tx: Tx, actor: Actor, id: string, photoId: string, need: Need) {
    const effective = await permissionsOf(tx, actor.userId);
    const lock = need === 'clinical.note' ? 'share' : undefined;
    const keptId = await clinicalCustomer(tx, effective, actor.userId, id, need, lock);
    await requireConsent(tx, keptId);
    const itemId = photoId.toLowerCase();
    const photo = uuid.safeParse(itemId).success
      ? await repo.findPhoto(tx, lineageOf(keptId), itemId)
      : undefined;
    if (photo === undefined) throw scopedNotFound();
    return { keptId, photo, itemId };
  }
}
