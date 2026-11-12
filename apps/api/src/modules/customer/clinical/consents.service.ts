// S3-12d (Q-28 (1a)+(3a); brainstorm §3.1-3.4; permissions.md §7.1 2h; CLAUDE.md invariants 2, 3,
// 7, 8): the clinical_data consent of a customer. Reading needs customer.view only; recording needs
// customer.clinical.note within customer.view ∩ its scope, at a branch that scope covers. One
// tenant transaction per call (spa_app, RLS), permissions reloaded in it; recording locks the kept
// customer row FOR UPDATE so concurrent recordings are ordered, appends one row (staff_attested,
// recorded by the caller) and writes customer.consent_changed in the same transaction.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { cutOf } from '../../chat/content-mask.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { findTenantProfile } from '../../tenant/tenant.repository.js';
import { permissionsOf } from '../customer.service.js';
import { clinicalBranchCovered, clinicalCustomer, effectiveConsent } from './clinical-access.js';
import { type ConsentRow, insertConsent, listConsents } from './consents.repository.js';

type Actor = { tenantId: string; userId: string };
const nameOf = cutOf(200);
const C = shared.CLINICAL_ERROR_CODES;

async function currentTextVersion(tx: Tx, tenantId: string) {
  return shared.effectiveConsentTextVersion((await findTenantProfile(tx, tenantId))?.settings);
}

const entryOf = (r: ConsentRow): shared.ConsentEntry => ({
  id: r.id,
  status: r.status,
  textVersion: r.textVersion,
  method: r.method,
  branchId: r.branchId,
  // Staff names are phone-masked like every timeline name.
  recordedBy: { id: r.recordedById, name: nameOf(r.recordedByName, false) },
  recordedAt: r.recordedAt,
});

/** The answer of both routes, read in the caller's transaction (after a write: the new row). */
async function consentsOf(tx: Tx, tenantId: string, keptId: string) {
  const history = (await listConsents(tx, keptId)).map(entryOf);
  return shared.customerConsentsSchema.parse({
    customerId: keptId,
    effective: history[0] ?? null,
    currentTextVersion: await currentTextVersion(tx, tenantId),
    history,
  });
}

@Injectable()
export class ConsentsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  async list(actor: Actor, id: string): Promise<shared.CustomerConsents> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const keptId = await clinicalCustomer(tx, effective, actor.userId, id, 'consent.view');
      return consentsOf(tx, actor.tenantId, keptId);
    });
  }

  async record(
    actor: Actor,
    id: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerConsents> {
    const parsed = shared.consentRecordBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const { status, branchId } = parsed.data;
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const keptId = await clinicalCustomer(
        tx,
        effective,
        actor.userId,
        id,
        'clinical.note',
        'update',
      );
      if (!(await clinicalBranchCovered(tx, actor.userId, effective, branchId)))
        throw scopedNotFound();
      const current = await effectiveConsent(tx, keptId);
      let textVersion: string;
      if (status === 'granted') {
        const version = await currentTextVersion(tx, actor.tenantId);
        if (version === null) throw new AppException(409, C.CONSENT_TEXT_NOT_CONFIGURED);
        if (current?.status === 'granted' && current.textVersion === version)
          throw new AppException(409, C.CONSENT_UNCHANGED);
        textVersion = version;
      } else {
        if (current?.status !== 'granted') throw new AppException(409, C.CONSENT_UNCHANGED);
        textVersion = current.textVersion; // the version the withdrawn consent was given on
      }
      const method = 'staff_attested' as const;
      const consentId = await insertConsent(tx, {
        customerId: keptId,
        branchId: branchId.toLowerCase(),
        status,
        textVersion,
        method,
        recordedBy: actor.userId,
      });
      await this.audit.record(tx, {
        action: 'customer.consent_changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: keptId,
        after: {
          consentId,
          kind: 'clinical_data',
          status,
          method,
          textVersion,
          branchId: branchId.toLowerCase(),
        },
        ...(context === undefined ? {} : { context }),
      });
      return consentsOf(tx, actor.tenantId, keptId);
    });
  }
}
