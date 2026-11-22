import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { withTenant, type Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf, isUuid } from '../booking/booking-access.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { enqueueShiftNotify } from './shift-notify.js';
import { requireShiftKey, shiftBranchCovered } from './shift-scope.js';
import { lockPerformers } from './shift.repository.js';
import * as repo from './time-off.repository.js';

type Actor = { tenantId: string; userId: string };
type DecisionStatus = 'approved' | 'rejected';
const C = shared.SHIFT_REQUEST_ERROR_CODES;

function parseDecision(status: DecisionStatus, raw: unknown) {
  if (status === 'rejected') {
    const parsed = shared.timeOffRejectSchema.safeParse(raw);
    if (parsed.success) return { version: parsed.data.version, reason: parsed.data.reason };
  } else {
    const parsed = shared.timeOffApproveSchema.safeParse(raw);
    if (parsed.success) return { version: parsed.data.version, reason: null };
  }
  throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
}

@Injectable()
export class TimeOffDecisionService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private async inBranch(tx: Tx, actor: Actor, rawBranchId: string, rawId: string) {
    const p = await effectiveOf(tx, actor.userId);
    requireShiftKey(p, 'shift.manage');
    if (!(await shiftBranchCovered(tx, actor.userId, p, rawBranchId, 'shift.manage')))
      throw scopedNotFound();
    if (!isUuid(rawId)) throw scopedNotFound();
    return { branchId: rawBranchId.toLowerCase(), id: rawId.toLowerCase() };
  }

  private async result(tx: Tx, row: shared.TimeOffDto): Promise<shared.TimeOffDecisionResult> {
    const window = [Date.parse(row.startsAt), Date.parse(row.endsAt)] as const;
    const affected =
      row.status === 'pending' || row.status === 'approved'
        ? await repo.affectedForWindow(
            tx,
            row.branchId,
            row.userId,
            window[0],
            window[1],
            row.status === 'pending' ? window : undefined,
          )
        : { ids: [], count: 0 };
    return { request: row, affectedAppointmentIds: affected.ids, affectedCount: affected.count };
  }

  detail(actor: Actor, rawBranchId: string, rawId: string) {
    return withTenant(actor.tenantId, async (tx) => {
      const { branchId, id } = await this.inBranch(tx, actor, rawBranchId, rawId);
      const row = await repo.findTimeOff(tx, branchId, id);
      if (!row) throw scopedNotFound();
      return this.result(tx, row);
    });
  }

  approve(actor: Actor, branchId: string, id: string, raw: unknown, context?: AuditContext) {
    return this.decide(actor, branchId, id, 'approved', raw, context);
  }

  reject(actor: Actor, branchId: string, id: string, raw: unknown, context?: AuditContext) {
    return this.decide(actor, branchId, id, 'rejected', raw, context);
  }

  private decide(
    actor: Actor,
    rawBranchId: string,
    rawId: string,
    status: DecisionStatus,
    raw: unknown,
    context?: AuditContext,
  ) {
    return withTenant(actor.tenantId, async (tx) => {
      const { branchId, id } = await this.inBranch(tx, actor, rawBranchId, rawId);
      const preliminaryUserId = await repo.performerOf(tx, branchId, id);
      if (preliminaryUserId === undefined) throw scopedNotFound();
      const { version, reason } = parseDecision(status, raw);
      await lockPerformers(tx, [preliminaryUserId]);
      const row = await repo.findForUpdate(tx, branchId, id);
      if (!row) throw scopedNotFound();
      if (row.userId.toLowerCase() === actor.userId.toLowerCase())
        throw new AppException(403, PERMISSION_DENIED);
      if (row.version !== version) throw new AppException(409, C.VERSION_CONFLICT);
      if (row.status !== 'pending') throw new AppException(409, C.INVALID_TRANSITION);
      const saved = await repo.decideRow(tx, id, version, status, actor.userId, reason);
      if (!saved) throw new AppException(409, C.VERSION_CONFLICT);
      await repo.insertHistory(tx, id, 'pending', status, actor.userId);
      const result = await this.result(tx, saved);
      await this.audit.record(tx, {
        action: 'time_off.decided',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        after: { branchId, userId: row.userId, status, affectedCount: result.affectedCount },
        ...(context === undefined ? {} : { context }),
      });
      await repo.insertDecidedOutbox(tx, saved);
      const target = { branchId, refId: id, opId: id, actorId: actor.userId };
      await enqueueShiftNotify(tx, {
        ...target,
        kind: 'time_off_decided',
        userIds: [],
        appointmentIds: [],
      });
      if (status === 'approved' && result.affectedAppointmentIds.length > 0)
        await enqueueShiftNotify(tx, {
          ...target,
          kind: 'appointments_affected',
          userIds: [],
          appointmentIds: result.affectedAppointmentIds.slice(0, 200),
        });
      return result;
    });
  }
}
