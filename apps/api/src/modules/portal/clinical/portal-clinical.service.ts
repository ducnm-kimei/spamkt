// S13-04a: the portal customer's own consent to see their clinical data (CLAUDE.md invariants 1, 2,
// 7, 8). The customer is always the session's (re-read in the write transaction by `gate`), never
// an id from the request. The consent is append-only: a real change appends one `consents` row and
// one audit row (actor `customer`) in the same transaction; repeating the current state writes
// nothing. A grant must carry the label the customer saw; a withdrawal is stamped with the label
// that was granted.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  CLINICAL_ERROR_CODES,
  clinicalMetricsValueSchema,
  type ClinicalMetricsValue,
  PORTAL_AUTH_ERROR_CODES,
  PORTAL_CLINICAL_ERROR_CODES,
  PORTAL_CLINICAL_LIMITS,
  portalClinicalViewSchema,
  portalConsentBodySchema,
  portalConsentsSchema,
  portalConsentTextVersion,
  type PortalClinicalView,
  type PortalConsents,
} from '@spamkt/shared';
import { z } from 'zod';
import { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import {
  CLINICAL_READ_EXPIRY_SECONDS,
  ClinicalStorage,
  type ClinicalPhotoType,
} from '../../../platform/storage/clinical-storage.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { resolveSessionById } from '../auth/customer-session.repository.js';
import type { CustomerPrincipal } from '../auth/customer-session.guard.js';
import { requirePortalAvailable } from '../portal-gate.js';
import { findSettings } from '../portal-settings.repository.js';
import {
  consentBranchId,
  insertPortalConsent,
  latestConsents,
  lockCustomer,
} from './portal-consents.repository.js';
import * as repo from './portal-clinical.repository.js';

const packageIdSchema = z.uuid();

/** The metrics of a decrypted envelope; a malformed one fails without echoing any content. */
function metricsValueOf(text: string): ClinicalMetricsValue {
  try {
    return clinicalMetricsValueSchema.parse(JSON.parse(text));
  } catch {
    throw new Error('CLINICAL_METRICS_UNREADABLE');
  }
}

/** The label a grant must carry now (null: the tenant's stored label is malformed). */
async function currentLabel(tx: Tx): Promise<string | null> {
  return portalConsentTextVersion((await findSettings(tx, false))?.consentTextVersion ?? null);
}

@Injectable()
export class PortalClinicalService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(ClinicalStorage) private readonly storage: ClinicalStorage,
  ) {}

  /** Portal available and the guard's session still live for the same customer, in this tx. */
  private async gate(tx: Tx, p: CustomerPrincipal): Promise<void> {
    await requirePortalAvailable(tx);
    const session = await resolveSessionById(tx, p.sessionId);
    if (!session || session.customerId !== p.customerId)
      throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
  }

  private async consentsOf(tx: Tx, customerId: string): Promise<PortalConsents> {
    const latest = await latestConsents(tx, customerId);
    const clinicalDataGranted = latest.clinical?.status === 'granted';
    const portalGranted = latest.portal?.status === 'granted';
    return portalConsentsSchema.parse({
      portalClinicalView: latest.portal
        ? {
            status: latest.portal.status,
            textVersion: latest.portal.textVersion,
            recordedAt: latest.portal.recordedAt,
          }
        : null,
      clinicalDataGranted,
      clinicalViewAllowed: clinicalDataGranted && portalGranted,
      currentTextVersion: await currentLabel(tx),
    });
  }

  async consents(p: CustomerPrincipal): Promise<PortalConsents> {
    return withTenant(p.tenantId, async (tx) => {
      await this.gate(tx, p);
      return this.consentsOf(tx, p.customerId);
    });
  }

  async recordConsent(p: CustomerPrincipal, raw: unknown): Promise<PortalConsents> {
    const parsed = portalConsentBodySchema.safeParse(raw);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const body = parsed.data;
    return withTenant(p.tenantId, async (tx) => {
      await this.gate(tx, p);
      if (!(await lockCustomer(tx, p.customerId)))
        throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
      const latest = await latestConsents(tx, p.customerId);
      const last = latest.portal;
      let textVersion: string;
      if (body.status === 'granted') {
        const current = await currentLabel(tx);
        if (current === null)
          throw new AppException(409, CLINICAL_ERROR_CODES.CONSENT_TEXT_NOT_CONFIGURED);
        if (body.textVersion !== current)
          throw new AppException(409, PORTAL_CLINICAL_ERROR_CODES.CONSENT_TEXT_CHANGED);
        if (last?.status === 'granted' && last.textVersion === current)
          return this.consentsOf(tx, p.customerId);
        textVersion = current;
      } else {
        if (last?.status !== 'granted') return this.consentsOf(tx, p.customerId);
        textVersion = last.textVersion; // the label the withdrawn consent was given on
      }
      const branchId = await consentBranchId(tx, latest.clinical);
      if (branchId === undefined) throw new AppException(409, API_ERROR_CODES.CONFLICT);
      const consentId = await insertPortalConsent(tx, {
        customerId: p.customerId,
        branchId,
        status: body.status,
        textVersion,
      });
      const entry = {
        actor: { kind: 'customer', id: p.customerId },
        objectId: p.customerId,
        after: {
          consentId,
          kind: 'portal_clinical_view',
          method: 'customer_app',
          textVersion,
        },
      } as const;
      await this.audit.record(
        tx,
        body.status === 'granted'
          ? { action: 'customer.consent_granted', ...entry }
          : { action: 'customer.consent_withdrawn', ...entry },
      );
      return this.consentsOf(tx, p.customerId);
    });
  }

  /** Opens envelopes (AAD = binding) to UTF-8, only while the answer is built. */
  private opener(tx: Tx, tenantId: string) {
    return async (binding: string, envelope: Buffer) => {
      const bytes = (await this.crypto.decrypt(tx, tenantId, binding, envelope)).reveal();
      try {
        return bytes.toString('utf8');
      } finally {
        bytes.fill(0);
      }
    };
  }

  /**
   * One package's clinical view (S13-04b). A package that is not the session customer's (malformed
   * id, cancelled, other customer or tenant) is one identical 404, answered before the consents;
   * without both consents granted nothing is read, signed or audited. One audit row (actor
   * `customer`, ids only) in the same transaction as the reads; its failure rolls everything back.
   */
  async view(p: CustomerPrincipal, packageId: string): Promise<PortalClinicalView> {
    const id = packageIdSchema.safeParse(packageId);
    return withTenant(p.tenantId, async (tx) => {
      await this.gate(tx, p);
      if (!id.success || !(await repo.ownedPackage(tx, p.customerId, id.data)))
        throw scopedNotFound();
      const consents = await latestConsents(tx, p.customerId);
      if (consents.clinical?.status !== 'granted' || consents.portal?.status !== 'granted')
        throw new AppException(403, CLINICAL_ERROR_CODES.CONSENT_REQUIRED);
      const limits = PORTAL_CLINICAL_LIMITS;
      const sessions = await repo.packageSessions(tx, p.customerId, id.data, limits.sessions);
      const ids = sessions.map((s) => s.id);
      const notes = await repo.visibleNotes(tx, p.customerId, ids, limits.notes);
      const photos = await repo.visiblePhotos(tx, p.customerId, ids, limits.photos);
      const metrics = await repo.sessionMetrics(tx, p.customerId, ids, limits.metrics);
      const profile = await repo.keptProfile(tx, p.customerId);
      const open = this.opener(tx, p.tenantId);

      const noteBy = new Map<string, PortalClinicalView['sessions'][number]['notes']>();
      for (const { bodyEnc, appointmentId, ...note } of notes) {
        const body = await open(`customer_clinical_notes.body_enc:${note.id}`, bodyEnc);
        noteBy.set(appointmentId, [...(noteBy.get(appointmentId) ?? []), { ...note, body }]);
      }
      const metricsBy = new Map<string, ClinicalMetricsValue>();
      for (const row of metrics) {
        const text = await open(
          `customer_clinical_session_metrics.metrics_enc:${row.id}`,
          row.metricsEnc,
        );
        metricsBy.set(row.appointmentId, metricsValueOf(text));
      }
      const now = Date.now();
      const expiresAt = new Date(now + CLINICAL_READ_EXPIRY_SECONDS * 1000).toISOString();
      const photoBy = new Map<string, PortalClinicalView['sessions'][number]['photos']>();
      for (const { appointmentId, storageKey, mimeType, ...photo } of photos) {
        const url = await this.storage.createReadUrl(
          p.tenantId,
          storageKey,
          mimeType as ClinicalPhotoType,
        );
        photoBy.set(appointmentId, [
          ...(photoBy.get(appointmentId) ?? []),
          { ...photo, url, expiresAt },
        ]);
      }
      let profileView: PortalClinicalView['profile'] = null;
      if (profile) {
        const field = async (column: string, envelope: Buffer | null) =>
          envelope && open(`customer_clinical_profiles.${column}:${profile.id}`, envelope);
        profileView = {
          skinCondition: await field('skin_condition_enc', profile.skinConditionEnc),
          allergies: await field('allergies_enc', profile.allergiesEnc),
          contraindications: await field('contraindications_enc', profile.contraindicationsEnc),
          updatedAt: profile.updatedAt,
        };
      }
      const view = portalClinicalViewSchema.parse({
        packageId: id.data,
        profile: profileView,
        sessions: sessions
          .map((s) => ({
            appointmentId: s.id,
            startsAt: s.startsAt,
            metrics: metricsBy.get(s.id) ?? null,
            notes: noteBy.get(s.id) ?? [],
            photos: photoBy.get(s.id) ?? [],
          }))
          .filter((s) => s.metrics !== null || s.notes.length > 0 || s.photos.length > 0),
      });
      await this.audit.record(tx, {
        action: 'customer.clinical_viewed',
        actor: { kind: 'customer', id: p.customerId },
        objectId: p.customerId,
        after: {
          sections: ['profile', 'notes', 'photos', 'metrics'],
          itemIds: [...notes, ...photos, ...metrics].map((item) => item.id),
        },
      });
      return view;
    });
  }
}
