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
  PORTAL_AUTH_ERROR_CODES,
  PORTAL_CLINICAL_ERROR_CODES,
  portalConsentBodySchema,
  portalConsentsSchema,
  portalConsentTextVersion,
  type PortalConsents,
} from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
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

/** The label a grant must carry now (null: the tenant's stored label is malformed). */
async function currentLabel(tx: Tx): Promise<string | null> {
  return portalConsentTextVersion((await findSettings(tx, false))?.consentTextVersion ?? null);
}

@Injectable()
export class PortalClinicalService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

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
}
