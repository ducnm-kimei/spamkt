import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf, isUuid, requireAny } from '../booking/booking-access.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { enqueueShiftNotify } from './shift-notify.js';
import { timeOffAccess } from './shift-scope.js';
import * as repo from './time-off.repository.js';
import * as shiftRepo from './shift.repository.js';

type Actor = { tenantId: string; userId: string };
const C = shared.SHIFT_REQUEST_ERROR_CODES;
const bad = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const missing = () => scopedNotFound();

@Injectable()
export class TimeOffService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  create(actor: Actor, rawBranchId: string, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAny(p, ['shift.register', 'shift.manage']);
      const parsed = shared.timeOffCreateSchema.safeParse(raw);
      if (!parsed.success) throw bad();
      if (!isUuid(rawBranchId)) throw missing();
      const branchId = rawBranchId.toLowerCase();
      const body = parsed.data;
      const target = (body.userId ?? actor.userId).toLowerCase();
      const access = await timeOffAccess(tx, actor.userId, p, branchId);
      const targetIsSelf = target === actor.userId.toLowerCase();
      if (!access.manage && !access.register) throw missing();
      if (targetIsSelf && !access.register) throw new AppException(403, PERMISSION_DENIED);
      if (!targetIsSelf && !access.manage) throw missing();
      const manager = !targetIsSelf;
      const eligible = await shiftRepo.eligiblePerformers(tx, branchId, [target]);
      if (eligible.length === 0) {
        if (manager) throw new AppException(422, shared.SHIFT_ERROR_CODES.PERFORMER_NOT_ELIGIBLE);
        throw missing();
      }
      await shiftRepo.lockPerformers(tx, [target]);
      const stillEligible = await shiftRepo.eligiblePerformers(tx, branchId, [target]);
      if (stillEligible.length === 0) {
        if (manager) throw new AppException(422, shared.SHIFT_ERROR_CODES.PERFORMER_NOT_ELIGIBLE);
        throw missing();
      }
      const range = shared.timeOffRangeMs(body);
      const now = Date.now();
      if (body.allDay ? body.fromDate < shared.utcMsToLocal(now).date : range[0] < now)
        throw new AppException(422, C.TIME_OFF_IN_PAST);
      const startsAt = new Date(range[0]).toISOString();
      const endsAt = new Date(range[1]).toISOString();
      if (await repo.overlapping(tx, target, startsAt, endsAt))
        throw new AppException(409, C.TIME_OFF_OVERLAP);
      const row = await repo.insertTimeOff(
        tx,
        {
          branchId,
          userId: target,
          startsAt,
          endsAt,
          allDay: body.allDay,
          reason: body.reason ?? null,
          requestedBy: actor.userId,
          status: manager ? 'approved' : 'pending',
          decidedBy: manager ? actor.userId : null,
          decisionReason: null,
        },
        manager,
      );
      await repo.insertHistory(tx, row.id, null, row.status, actor.userId);
      await this.audit.record(tx, {
        action: manager ? 'time_off.created_by_manager' : 'time_off.requested',
        actor: { kind: 'user', id: actor.userId },
        objectId: row.id,
        after: { branchId, userId: target, allDay: body.allDay },
        ...(context === undefined ? {} : { context }),
      });
      if (manager) await repo.insertDecidedOutbox(tx, row);
      else await repo.insertRequestedOutbox(tx, row);
      const notifyTarget = { branchId, refId: row.id, opId: row.id, actorId: actor.userId };
      await enqueueShiftNotify(tx, {
        ...notifyTarget,
        kind: manager ? 'time_off_decided' : 'time_off_requested',
        userIds: [],
        appointmentIds: [],
      });
      if (manager) {
        // Already approved: the same affected-appointments notice as the approval path.
        const affected = await repo.affectedForWindow(
          tx,
          row.branchId,
          row.userId,
          Date.parse(row.startsAt),
          Date.parse(row.endsAt),
        );
        if (affected.ids.length > 0)
          await enqueueShiftNotify(tx, {
            ...notifyTarget,
            kind: 'appointments_affected',
            userIds: [],
            appointmentIds: affected.ids.slice(0, 200),
          });
      }
      return row;
    });
  }

  list(actor: Actor, rawBranchId: string, rawQuery: unknown) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAny(p, ['shift.register', 'shift.manage']);
      if (!isUuid(rawBranchId)) throw missing();
      const branchId = rawBranchId.toLowerCase();
      const q = shared.timeOffListQuerySchema.safeParse(rawQuery);
      if (!q.success) throw bad();
      const access = await timeOffAccess(tx, actor.userId, p, branchId);
      if (!access.manage && !access.register) throw missing();
      const [from] = shared.localDayUtcRange(q.data.from);
      const [, to] = shared.localDayUtcRange(q.data.to);
      const items = await repo.listTimeOff(
        tx,
        branchId,
        from,
        to,
        q.data.status,
        access.manage ? undefined : actor.userId,
      );
      return { items };
    });
  }

  cancel(actor: Actor, rawBranchId: string, rawId: string, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAny(p, ['shift.register']);
      if (!isUuid(rawBranchId) || !isUuid(rawId)) throw missing();
      const branchId = rawBranchId.toLowerCase();
      const id = rawId.toLowerCase();
      const parsed = shared.timeOffCancelSchema.safeParse(raw);
      if (!parsed.success) throw bad();
      const access = await timeOffAccess(tx, actor.userId, p, branchId);
      if (!access.register) throw missing();
      const preliminaryUserId = await repo.performerOf(tx, branchId, id);
      if (preliminaryUserId === undefined) throw missing();
      await shiftRepo.lockPerformers(tx, [preliminaryUserId]);
      const row = await repo.findForUpdate(tx, branchId, id);
      if (!row || row.userId.toLowerCase() !== actor.userId.toLowerCase()) throw missing();
      if (row.version !== parsed.data.version) throw new AppException(409, C.VERSION_CONFLICT);
      if (row.status !== 'pending') throw new AppException(409, C.INVALID_TRANSITION);
      const saved = await repo.cancelRow(tx, id, parsed.data.version);
      if (!saved) throw new AppException(409, C.VERSION_CONFLICT);
      await repo.insertHistory(tx, id, 'pending', 'cancelled', actor.userId);
      await this.audit.record(tx, {
        action: 'time_off.cancelled',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        after: { branchId, userId: row.userId, allDay: row.allDay },
        ...(context === undefined ? {} : { context }),
      });
      await repo.insertCancelledOutbox(tx, saved);
      return saved;
    });
  }
}
