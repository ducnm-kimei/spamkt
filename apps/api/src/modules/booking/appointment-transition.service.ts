import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { canTransition, publicBookingUrl } from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { effectiveOf, isUuid } from './booking-access.js';
import { appointmentScopeWhere } from './appointment-scope.js';
import {
  confirmTransitionSchema,
  rejectTransitionSchema,
  proposeSchema,
} from './appointment-transition-dto.js';
import { resolveTransitionAccess, TRANSITION_POLICY } from './appointment-transition-policy.js';
import { loadForTransition, applyTransition } from './appointment-transition.repository.js';
import { fail, frameFor, resultOf } from './appointment-write.repository.js';
import { enqueueProposalExpiry } from './appointment-jobs.repository.js';
import { recordOverlapOverride, resolveOverlap } from './appointment-overlap.js';
import { createProposal } from './appointment-proposal.repository.js';
import { queueAppointmentNotice } from './appointment-notice.js';
type Actor = { tenantId: string; userId: string };
/** Empty action scopes fail closed, including performer-only access reserved for later routes. */
export function transitionScopeWhere(
  userId: string,
  access: ReturnType<typeof resolveTransitionAccess>,
) {
  if (!access.scopes.length) return sql`false`;
  return sql`(${sql.join(
    access.scopes.map((scope) => appointmentScopeWhere({ userId, scope })),
    sql` OR `,
  )})`;
}
@Injectable()
export class AppointmentTransitionService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  confirm(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.transition('confirm', actor, id, raw, context);
  }
  reject(actor: Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.transition('reject', actor, id, raw, context);
  }
  /** `origin`: the tenant web origin the proposal URL sent to the customer is built on. */
  propose(actor: Actor, id: string, raw: unknown, origin: string, context?: AuditContext) {
    return this.transition('propose', actor, id, raw, context, origin);
  }
  private transition(
    route: 'confirm' | 'reject' | 'propose',
    actor: Actor,
    id: string,
    raw: unknown,
    context?: AuditContext,
    origin?: string,
  ) {
    return withTenant(actor.tenantId, async (tx) => {
      const access = resolveTransitionAccess(route, await effectiveOf(tx, actor.userId));
      if (!access.allowed) throw fail(403, 'PERMISSION_DENIED');
      if (!isUuid(id)) throw scopedNotFound();
      const scope = transitionScopeWhere(actor.userId, access);
      const row = await loadForTransition(tx, id, scope);
      if (!row) throw scopedNotFound();
      const schema =
        route === 'confirm'
          ? confirmTransitionSchema
          : route === 'propose'
            ? proposeSchema
            : rejectTransitionSchema;
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw fail(422, 'BAD_REQUEST');
      const b = parsed.data;
      if (row.version !== b.version) throw fail(409, 'VERSION_CONFLICT');
      const to = TRANSITION_POLICY[route].to;
      if (!canTransition(row.status, to)) throw fail(409, 'INVALID_TRANSITION');
      if (route === 'confirm' && row.status === 'proposed') throw fail(409, 'INVALID_STATE');
      const overlap =
        route === 'confirm' ? await resolveOverlap(tx, 'overrideOverlap' in b ? b : {}) : undefined;
      const allocation =
        route === 'confirm'
          ? await frameFor(
              tx,
              {
                branchId: row.branchId,
                serviceId: row.serviceId,
                startsAt: new Date(row.startsAt).toISOString(),
                performerUserId:
                  ('performerUserId' in b ? b.performerUserId : undefined) ??
                  row.performerUserId ??
                  undefined,
                resourceId:
                  ('resourceId' in b ? b.resourceId : undefined) ?? row.resourceId ?? undefined,
              },
              true,
              row.id,
              new Date(row.endsAt).getTime(),
              overlap,
            )
          : undefined;
      const proposal =
        route === 'propose' && 'startsAt' in b
          ? await createProposal(tx, row, b.startsAt, actor.userId)
          : undefined;
      const saved = await applyTransition(tx, this.audit, {
        row,
        to,
        version: b.version,
        actor: { kind: 'user', id: actor.userId },
        ...('reasonCode' in b
          ? { reasonCode: b.reasonCode, ...(b.note !== undefined ? { reason: b.note } : {}) }
          : {}),
        ...(allocation ? { allocation } : {}),
        ...(context ? { context } : {}),
      });
      await recordOverlapOverride(this.audit, tx, {
        route: 'confirm',
        userId: actor.userId,
        appointmentId: saved.id,
        reasonCode: 'overrideReasonCode' in b ? b.overrideReasonCode : undefined,
        conflictIds: allocation?.overlapConflictIds ?? [],
        ...(context ? { context } : {}),
      });
      const result = resultOf(saved);
      if (proposal && 'startsAt' in b) await enqueueProposalExpiry(tx, row.id, b.startsAt);
      // The raw token exists only here: the notice carries the one link just created.
      if (proposal)
        await queueAppointmentNotice(tx, {
          appointmentId: row.id,
          kind: 'proposed',
          ...(proposal.proposalLink && origin
            ? { link: publicBookingUrl(origin, proposal.proposalLink) }
            : {}),
        });
      return proposal ? { ...result, ...proposal } : result;
    });
  }
}
