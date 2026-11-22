import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { withTenant, type Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf, isUuid, requireAny } from '../booking/booking-access.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { requireShiftKey, shiftBranchCovered, timeOffAccess } from './shift-scope.js';
import { findTemplate } from './shift-template.repository.js';
import {
  lockPerformers,
  dayVersion,
  deleteDay,
  insertShifts,
  overlapDates,
  segmentsOfTemplate,
  loadAffectedInputs,
  listShifts,
  eligiblePerformers,
} from './shift.repository.js';
import { announceShiftChange } from './shift-notify.js';
import * as repo from './shift-swap.repository.js';

type Actor = { tenantId: string; userId: string };
type DecisionStatus = 'approved' | 'rejected';
const C = {
  ...shared.SHIFT_REQUEST_ERROR_CODES,
  ...shared.SHIFT_SWAP_ERROR_CODES,
  ...shared.SHIFT_ERROR_CODES,
};
const bad = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const missing = () => scopedNotFound();

function parseDecision(status: DecisionStatus, raw: unknown) {
  if (status === 'rejected') {
    const parsed = shared.shiftSwapRejectSchema.safeParse(raw);
    if (!parsed.success) throw bad();
    return { version: parsed.data.version, reason: parsed.data.reason };
  }
  const parsed = shared.shiftSwapApproveSchema.safeParse(raw);
  if (!parsed.success) throw bad();
  return { version: parsed.data.version, reason: null };
}

async function affectedOnSource(tx: Tx, row: shared.ShiftSwapDto, preview = false) {
  const [from, to] = shared.localDayUtcRange(row.sourceWorkDate);
  const input = await loadAffectedInputs(tx, row.branchId, row.userId, from, to);
  if (!preview) return shared.findAffectedAppointments(input);
  const template = await findTemplate(tx, row.branchId, row.targetTemplateId, false);
  if (template === undefined) throw missing();
  const source = await listShifts(
    tx,
    row.branchId,
    row.sourceWorkDate,
    row.sourceWorkDate,
    row.userId,
  );
  const removed = new Set(
    source.map((shift) => `${Date.parse(shift.startsAt)}:${Date.parse(shift.endsAt)}`),
  );
  const target = shared.planShifts({
    userId: row.userId,
    segments: template.segments,
    dates: [row.targetWorkDate],
    existingWorkDates: [],
  }).planned;
  return shared.findAffectedAppointments({
    ...input,
    shifts: [
      ...input.shifts.filter((shift) => !removed.has(`${shift.startMs}:${shift.endMs}`)),
      ...target.map((shift) => ({
        userId: row.userId,
        branchId: row.branchId,
        startMs: shift.startsAt,
        endMs: shift.endsAt,
      })),
    ],
  });
}

@Injectable()
export class ShiftSwapService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private async managerBranch(tx: Tx, actor: Actor, branchId: string) {
    const p = await effectiveOf(tx, actor.userId);
    requireShiftKey(p, 'shift.manage');
    if (!(await shiftBranchCovered(tx, actor.userId, p, branchId, 'shift.manage'))) throw missing();
  }

  create(actor: Actor, rawBranchId: string, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAny(p, ['shift.register', 'shift.manage']);
      if (!isUuid(rawBranchId)) throw missing();
      const parsed = shared.shiftSwapCreateSchema.safeParse(raw);
      if (!parsed.success) throw bad();
      const branchId = rawBranchId.toLowerCase();
      const access = await timeOffAccess(tx, actor.userId, p, branchId);
      if (!access.register) throw missing();
      await lockPerformers(tx, [actor.userId]);
      if (!(await timeOffAccess(tx, actor.userId, p, branchId)).register) throw missing();
      const today = shared.utcMsToLocal(Date.now()).date;
      if (parsed.data.sourceWorkDate <= today || parsed.data.targetWorkDate <= today)
        throw new AppException(422, C.SWAP_DATE_IN_PAST);
      if (await repo.hasPendingSource(tx, branchId, actor.userId, parsed.data.sourceWorkDate))
        throw new AppException(409, C.SWAP_ALREADY_PENDING);
      if ((await repo.sourceShiftCount(tx, branchId, actor.userId, parsed.data.sourceWorkDate)) < 1)
        throw new AppException(422, C.SWAP_SOURCE_EMPTY);
      const template = await segmentsOfTemplate(tx, branchId, parsed.data.targetTemplateId);
      if (template === undefined) throw missing();
      if (template.status !== 'active') throw new AppException(422, C.TEMPLATE_ARCHIVED);
      const row = await repo.insertSwap(tx, {
        branchId,
        userId: actor.userId,
        sourceWorkDate: parsed.data.sourceWorkDate,
        targetWorkDate: parsed.data.targetWorkDate,
        targetTemplateId: parsed.data.targetTemplateId,
        reason: parsed.data.reason ?? null,
      });
      await repo.insertSwapHistory(tx, row.id, null, 'pending', actor.userId);
      await this.audit.record(tx, {
        action: 'shift_swap.requested',
        actor: { kind: 'user', id: actor.userId },
        objectId: row.id,
        after: { branchId, userId: actor.userId },
        ...(context === undefined ? {} : { context }),
      });
      return row;
    });
  }

  list(actor: Actor, rawBranchId: string, rawQuery: unknown) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAny(p, ['shift.register', 'shift.manage']);
      if (!isUuid(rawBranchId)) throw missing();
      const q = shared.shiftSwapListQuerySchema.safeParse(rawQuery);
      if (!q.success) throw bad();
      const branchId = rawBranchId.toLowerCase();
      const access = await timeOffAccess(tx, actor.userId, p, branchId);
      if (!access.manage && !access.register) throw missing();
      const [from] = shared.localDayUtcRange(q.data.from);
      const [, to] = shared.localDayUtcRange(q.data.to);
      return {
        items: await repo.listSwaps(
          tx,
          branchId,
          from,
          to,
          q.data.status,
          access.manage ? undefined : actor.userId,
        ),
      };
    });
  }

  cancel(actor: Actor, rawBranchId: string, rawId: string, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireAny(p, ['shift.register']);
      if (!isUuid(rawBranchId) || !isUuid(rawId)) throw missing();
      const parsed = shared.shiftSwapCancelSchema.safeParse(raw);
      if (!parsed.success) throw bad();
      const branchId = rawBranchId.toLowerCase();
      const id = rawId.toLowerCase();
      const access = await timeOffAccess(tx, actor.userId, p, branchId);
      if (!access.register) throw missing();
      const userId = await repo.performerOf(tx, branchId, id);
      if (userId === undefined || userId.toLowerCase() !== actor.userId.toLowerCase())
        throw missing();
      await lockPerformers(tx, [userId]);
      const row = await repo.findSwapForUpdate(tx, branchId, id);
      if (!row || row.userId.toLowerCase() !== actor.userId.toLowerCase()) throw missing();
      if (row.version !== parsed.data.version) throw new AppException(409, C.VERSION_CONFLICT);
      if (row.status !== 'pending') throw new AppException(409, C.INVALID_TRANSITION);
      const saved = await repo.cancelSwap(tx, id, parsed.data.version);
      if (!saved) throw new AppException(409, C.VERSION_CONFLICT);
      await repo.insertSwapHistory(tx, id, 'pending', 'cancelled', actor.userId);
      await this.audit.record(tx, {
        action: 'shift_swap.cancelled',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        after: { branchId, userId: row.userId },
        ...(context === undefined ? {} : { context }),
      });
      return saved;
    });
  }

  detail(actor: Actor, branchId: string, id: string) {
    return withTenant(actor.tenantId, async (tx) => {
      await this.managerBranch(tx, actor, branchId);
      if (!isUuid(id)) throw missing();
      const row = await repo.findSwap(tx, branchId.toLowerCase(), id.toLowerCase());
      if (!row) throw missing();
      return {
        request: row,
        affectedAppointmentIds:
          row.status === 'pending'
            ? (await affectedOnSource(tx, row, true)).slice(0, 200).map((a) => a.appointmentId)
            : [],
      };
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
      const branchId = rawBranchId.toLowerCase();
      await this.managerBranch(tx, actor, branchId);
      if (!isUuid(rawId)) throw missing();
      const id = rawId.toLowerCase();
      const preliminaryUserId = await repo.performerOf(tx, branchId, id);
      if (preliminaryUserId === undefined) throw missing();
      const { version, reason } = parseDecision(status, raw);
      await lockPerformers(tx, [preliminaryUserId]);
      const row = await repo.findSwapForUpdate(tx, branchId, id);
      if (!row) throw missing();
      if (row.userId.toLowerCase() === actor.userId.toLowerCase())
        throw new AppException(403, PERMISSION_DENIED);
      if (row.version !== version) throw new AppException(409, C.VERSION_CONFLICT);
      if (row.status !== 'pending') throw new AppException(409, C.INVALID_TRANSITION);
      let planned: import('./shift.repository.js').NewShift[] = [];
      let removedCount = 0;
      if (status === 'approved') {
        if ((await eligiblePerformers(tx, branchId, [row.userId])).length !== 1)
          throw new AppException(422, C.PERFORMER_NOT_ELIGIBLE);
        const today = shared.utcMsToLocal(Date.now()).date;
        if (row.sourceWorkDate <= today || row.targetWorkDate <= today)
          throw new AppException(422, C.SWAP_DATE_IN_PAST);
        if ((await repo.sourceShiftCount(tx, branchId, row.userId, row.sourceWorkDate)) < 1)
          throw new AppException(422, C.SWAP_SOURCE_EMPTY);
        if (
          row.targetWorkDate !== row.sourceWorkDate &&
          (await repo.sourceShiftCount(tx, branchId, row.userId, row.targetWorkDate)) > 0
        )
          throw new AppException(
            409,
            C.SHIFT_OVERLAP,
            undefined,
            {},
            {
              dates: [row.targetWorkDate],
            },
          );
        const template = await segmentsOfTemplate(tx, branchId, row.targetTemplateId);
        if (template === undefined) throw missing();
        if (template.status !== 'active') throw new AppException(422, C.TEMPLATE_ARCHIVED);
        const targetVersion = await dayVersion(tx, branchId, row.userId, row.targetWorkDate);
        planned = shared
          .planShifts({
            userId: row.userId,
            segments: template.segments,
            dates: [row.targetWorkDate],
            existingWorkDates: [],
          })
          .planned.map((shift) => ({
            ...shift,
            templateId: row.targetTemplateId,
            version: targetVersion + 1,
          }));
        // Only the source day is replaced; an occupied distinct destination is rejected above.
        removedCount = await deleteDay(tx, branchId, row.userId, row.sourceWorkDate);
        const overlap = await overlapDates(tx, planned);
        if (overlap.length > 0)
          throw new AppException(409, C.SHIFT_OVERLAP, undefined, {}, { dates: overlap });
        await insertShifts(tx, branchId, actor.userId, planned);
      }
      const saved = await repo.swapCas(tx, id, version, status, actor.userId, reason);
      if (!saved) throw new AppException(409, C.VERSION_CONFLICT);
      await repo.insertSwapHistory(tx, id, 'pending', status, actor.userId);
      const affected = status === 'approved' ? await affectedOnSource(tx, row) : [];
      const affectedAppointmentIds = affected.slice(0, 200).map((a) => a.appointmentId);
      await this.audit.record(tx, {
        action: 'shift_swap.decided',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        after: { branchId, userId: row.userId, status },
        ...(context === undefined ? {} : { context }),
      });
      if (status === 'approved') {
        const fromDate =
          row.sourceWorkDate < row.targetWorkDate ? row.sourceWorkDate : row.targetWorkDate;
        const toDate =
          row.sourceWorkDate > row.targetWorkDate ? row.sourceWorkDate : row.targetWorkDate;
        await announceShiftChange(tx, {
          branchId,
          userIds: [row.userId],
          fromDate,
          toDate,
          actorId: actor.userId,
          affectedAppointmentIds,
        });
        await this.audit.record(tx, {
          action: 'shift.changed',
          actor: { kind: 'user', id: actor.userId },
          objectId: branchId,
          after: {
            mode: 'swap',
            createdCount: planned.length,
            removedCount,
            skippedCount: 0,
            affectedCount: affected.length,
            fromDate:
              row.sourceWorkDate < row.targetWorkDate ? row.sourceWorkDate : row.targetWorkDate,
            toDate:
              row.sourceWorkDate > row.targetWorkDate ? row.sourceWorkDate : row.targetWorkDate,
            userId: row.userId,
          },
          ...(context === undefined ? {} : { context }),
        });
      }
      return { request: saved, affectedAppointmentIds };
    });
  }
}
