import { Inject, Injectable } from '@nestjs/common';
import { canTransition } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { ClinicalService } from '../customer/clinical/clinical.service.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { effectiveOf, isUuid } from './booking-access.js';
import {
  cancelTransitionSchema,
  completeTransitionSchema,
  REJECT_REASON_CODES,
  spaVersionSchema,
} from './appointment-transition-dto.js';
import { resolveTransitionAccess, TRANSITION_POLICY } from './appointment-transition-policy.js';
import { applyTransition, loadForTransition } from './appointment-transition.repository.js';
import { transitionScopeWhere } from './appointment-transition.service.js';
import { fail, resultOf } from './appointment-write.repository.js';
type Actor = { tenantId: string; userId: string };
type Route = 'check-in' | 'start' | 'complete' | 'cancel' | 'no-show';
@Injectable()
export class AppointmentSpaTransitionService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(ClinicalService) private readonly clinical: ClinicalService,
  ) {}
  checkIn(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.transition('check-in', actor, id, raw, context);
  }
  start(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.transition('start', actor, id, raw, context);
  }
  complete(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.transition('complete', actor, id, raw, context);
  }
  cancel(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.transition('cancel', actor, id, raw, context);
  }
  noShow(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.transition('no-show', actor, id, raw, context);
  }
  private transition(route: Route, actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const permissions = await effectiveOf(tx, actor.userId);
      const access = resolveTransitionAccess(route, permissions);
      if (!access.allowed) throw fail(403, 'PERMISSION_DENIED');
      if (!isUuid(id)) throw scopedNotFound();
      const scopes = transitionScopeWhere(actor.userId, access);
      const scope = access.performerMay
        ? sql`(${scopes} OR a.performer_user_id=${actor.userId}::uuid)`
        : scopes;
      // Scope the initial lookup with the normal desk policy. An appointment outside the caller's
      // approve/create reach must be indistinguishable from an unknown id and must not be locked.
      let row = await loadForTransition(tx, id, scope);
      if (!row) throw scopedNotFound();
      if (route === 'cancel') {
        if (row.status === 'proposed') {
          const approval = resolveTransitionAccess('confirm', permissions);
          if (!approval.allowed) throw fail(403, 'PERMISSION_DENIED');
          const approvedRow = await loadForTransition(
            tx,
            id,
            transitionScopeWhere(actor.userId, approval),
          );
          if (!approvedRow) throw fail(403, 'PERMISSION_DENIED');
          row = approvedRow;
        }
      }
      const parsed =
        route === 'cancel'
          ? cancelTransitionSchema.safeParse(raw)
          : route === 'complete'
            ? completeTransitionSchema.safeParse(raw)
            : spaVersionSchema.safeParse(raw);
      if (!parsed.success) throw fail(422, 'BAD_REQUEST');
      const b: {
        version: number;
        reasonCode?: (typeof REJECT_REASON_CODES)[number];
        note?: string | undefined;
        notifyCustomer?: boolean;
        clinicalNote?: z.infer<typeof completeTransitionSchema>['clinicalNote'];
      } = parsed.data;
      if (row.version !== b.version) throw fail(409, 'VERSION_CONFLICT');
      if (b.clinicalNote?.branchId && b.clinicalNote.branchId.toLowerCase() !== row.branchId)
        throw fail(422, 'BAD_REQUEST');
      const to = TRANSITION_POLICY[route].to;
      if (!canTransition(row.status, to)) throw fail(409, 'INVALID_TRANSITION');
      if (route === 'no-show' && Date.now() < new Date(row.startsAt).getTime())
        throw fail(409, 'NOT_STARTED');
      const result = resultOf(
        await applyTransition(tx, this.audit, {
          row,
          to,
          version: b.version,
          actor: { kind: 'user', id: actor.userId },
          notifyCustomer: b.notifyCustomer ?? true,
          ...(b.reasonCode
            ? { reasonCode: b.reasonCode, ...(b.note !== undefined ? { reason: b.note } : {}) }
            : {}),
          ...(context ? { context } : {}),
        }),
      );
      if (!b.clinicalNote) return result;
      const customer = (
        await tx.execute<{ id: string }>(
          sql`SELECT COALESCE(c.merged_into_id,c.id)::text AS id FROM appointments a JOIN customers c ON c.id=a.customer_id AND c.tenant_id=a.tenant_id WHERE a.id=${row.id}::uuid`,
        )
      ).rows[0];
      if (!customer) throw scopedNotFound();
      try {
        await this.clinical.addNoteInTx(
          tx,
          actor,
          customer.id,
          { ...b.clinicalNote, kind: 'session_note', branchId: row.branchId },
          row.id,
          context,
        );
        return { ...result, clinicalNote: { saved: true } };
      } catch (error) {
        if (!(error instanceof AppException)) throw error;
        const reason =
          error.code === 'CONSENT_REQUIRED'
            ? 'consent'
            : [403, 404].includes(error.getStatus())
              ? 'permission'
              : undefined;
        if (!reason) throw error;
        return { ...result, clinicalNote: { saved: false, reason } };
      }
    });
  }
}
