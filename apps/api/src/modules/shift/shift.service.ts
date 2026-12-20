// S5-05b; CLAUDE.md invariants 1, 2, 8 and ERD decisions 40/41.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext, SHIFT_CHANGE_MODES } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf, isUuid } from '../booking/booking-access.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { announceShiftChange } from './shift-notify.js';
import { requireShiftKey, shiftBranchCovered, shiftOnlyUserId } from './shift-scope.js';
import * as repo from './shift.repository.js';

type Actor = { tenantId: string; userId: string };
type Mode = (typeof SHIFT_CHANGE_MODES)[number];
type Counts = {
  createdCount: number;
  removedCount: number;
  skippedCount: number;
  affectedCount: number;
};
const C = shared.SHIFT_ERROR_CODES;
const bad = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const addDays = (date: string, days: number) => {
  const next = new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
  if (!shared.shiftDateSchema.safeParse(next).success) throw bad();
  return next;
};
const hm = (ms: number) => {
  const minutes = shared.utcMsToLocal(ms).minutes;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
};
const rejectOverlap = (dates: string[]) => {
  if (dates.length > 0) throw new AppException(409, C.SHIFT_OVERLAP, undefined, {}, { dates });
};

@Injectable()
export class ShiftService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private inBranch<T>(
    actor: Actor,
    branchId: string,
    key: 'shift.manage' | 'shift.view',
    fn: (tx: Tx, p: shared.EffectivePermissions) => Promise<T>,
  ) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireShiftKey(p, key);
      if (!(await shiftBranchCovered(tx, actor.userId, p, branchId, key))) throw scopedNotFound();
      return fn(tx, p);
    });
  }

  list(actor: Actor, branchId: string, raw: unknown) {
    return this.inBranch(actor, branchId, 'shift.view', async (tx, p) => {
      const q = shared.shiftListQuerySchema.safeParse(raw);
      if (!q.success) throw bad();
      const onlyUserId = shiftOnlyUserId(p, branchId, actor.userId);
      const items = await repo.listShifts(tx, branchId, q.data.from, q.data.to, onlyUserId);
      const roster = await repo.rosterStaff(tx, branchId, q.data.from, q.data.to, onlyUserId);
      const truncated = roster.length > 200;
      if (truncated) {
        // Keep everyone who has a shift in range; drop the last unscheduled name.
        let drop = roster.length - 1;
        while (drop > 0 && roster[drop]!.scheduled) drop--;
        roster.splice(drop, 1);
      }
      return {
        items,
        performers: roster.map(({ userId, displayName, isDoctor, isPerformer }) => ({
          userId,
          displayName,
          isDoctor,
          isPerformer,
        })),
        performersTruncated: truncated,
      };
    });
  }

  private async eligible(tx: Tx, branchId: string, requested?: readonly string[]) {
    const ids = await repo.eligibleStaff(tx, branchId, requested);
    if (requested !== undefined && ids.length !== requested.length)
      throw new AppException(422, C.PERFORMER_NOT_ELIGIBLE);
    if (ids.length > 200) throw bad();
    return ids.sort();
  }

  private record(
    tx: Tx,
    actor: Actor,
    branchId: string,
    mode: Mode,
    counts: Counts,
    fromDate: string,
    toDate: string,
    userId?: string,
    context?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'shift.changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: branchId,
      after: { mode, ...counts, fromDate, toDate, ...(userId === undefined ? {} : { userId }) },
      ...(context === undefined ? {} : { context }),
    });
  }

  setDay(
    actor: Actor,
    branchId: string,
    userId: string,
    workDate: string,
    raw: unknown,
    context?: AuditContext,
  ): Promise<shared.ShiftDayResult> {
    return this.inBranch(actor, branchId, 'shift.manage', async (tx) => {
      if (!isUuid(userId) || !shared.shiftDateSchema.safeParse(workDate).success)
        throw scopedNotFound();
      userId = userId.toLowerCase();
      const parsed = shared.shiftPutSchema.safeParse(raw);
      if (!parsed.success) throw bad();
      const b = parsed.data;
      await this.eligible(tx, branchId, [userId]);
      await repo.lockStaff(tx, [userId]);
      // Eligibility can change while waiting for the staff lock.
      await this.eligible(tx, branchId, [userId]);
      const version = await repo.dayVersion(tx, branchId, userId, workDate);
      if (b.version !== version) throw new AppException(409, C.VERSION_CONFLICT);
      if (b.templateIds.length === 0 && version === 0)
        return { version: 0, affectedAppointmentIds: [] };
      const rows: repo.NewShift[] = [];
      const templateIds = [...b.templateIds].map((templateId) => templateId.toLowerCase()).sort();
      for (const templateId of templateIds) {
        const template = await repo.segmentsOfTemplate(tx, branchId, templateId);
        if (template === undefined) throw scopedNotFound();
        if (template.status !== 'active') throw new AppException(422, C.TEMPLATE_ARCHIVED);
        rows.push(
          ...shared
            .planShifts({
              userId,
              segments: template.segments,
              dates: [workDate],
              existingWorkDates: [],
            })
            .planned.map((r) => ({ ...r, templateId, version: version + 1 })),
        );
      }
      rows.sort((a, b) => a.startsAt - b.startsAt);
      for (let i = 0; i < rows.length; i += 1)
        for (let j = i + 1; j < rows.length; j += 1)
          if (
            rows[i]!.templateId !== rows[j]!.templateId &&
            rows[i]!.startsAt < rows[j]!.endsAt &&
            rows[j]!.startsAt < rows[i]!.endsAt
          )
            rejectOverlap([workDate]);
      rejectOverlap(await repo.overlapDates(tx, rows, { branchId, userId, workDate }));
      const removedCount = await repo.deleteDay(tx, branchId, userId, workDate);
      await repo.insertShifts(tx, branchId, actor.userId, rows);
      const [from, to] = shared.localDayUtcRange(workDate);
      const affected = shared.findAffectedAppointments(
        await repo.loadAffectedInputs(tx, branchId, userId, from, to),
      );
      await this.record(
        tx,
        actor,
        branchId,
        b.templateIds.length === 0 ? 'clear' : 'set',
        {
          createdCount: rows.length,
          removedCount,
          skippedCount: 0,
          affectedCount: affected.length,
        },
        workDate,
        workDate,
        userId,
        context,
      );
      const affectedAppointmentIds = affected.slice(0, 200).map((a) => a.appointmentId);
      await announceShiftChange(tx, {
        branchId,
        userIds: [userId],
        fromDate: workDate,
        toDate: workDate,
        actorId: actor.userId,
        affectedAppointmentIds,
      });
      return { version: rows.length === 0 ? 0 : version + 1, affectedAppointmentIds };
    });
  }

  bulkPut(
    actor: Actor,
    branchId: string,
    raw: unknown,
    context?: AuditContext,
  ): Promise<shared.ShiftBulkResult> {
    return this.inBranch(actor, branchId, 'shift.manage', async (tx) => {
      const parsed = shared.shiftBulkPutSchema.safeParse(raw);
      if (!parsed.success) throw bad();
      const b = parsed.data;
      const dates = [...b.dates].sort();
      const ids = await this.eligible(tx, branchId, b.userIds);
      await repo.lockStaff(tx, ids);
      // Eligibility can change while waiting; a whole-branch call never adds unlocked users.
      const users = await this.eligible(tx, branchId, ids);
      const templateIds = b.templateIds.map((id) => id.toLowerCase()).sort();
      const templates: { templateId: string; segments: shared.TemplateSegment[] }[] = [];
      for (const templateId of templateIds) {
        const template = await repo.segmentsOfTemplate(tx, branchId, templateId);
        if (template === undefined) throw scopedNotFound();
        if (template.status !== 'active') throw new AppException(422, C.TEMPLATE_ARCHIVED);
        templates.push({ templateId, segments: template.segments });
      }
      const versions = await repo.shiftVersions(tx, branchId, users, dates);
      const rows: repo.NewShift[] = [];
      const overlapping = new Set<string>();
      for (const userId of users)
        for (const workDate of dates) {
          const cell: repo.NewShift[] = [];
          const version = (versions.get(`${userId}|${workDate}`) ?? 0) + 1;
          for (const t of templates)
            cell.push(
              ...shared
                .planShifts({
                  userId,
                  segments: t.segments,
                  dates: [workDate],
                  existingWorkDates: [],
                })
                .planned.map((r) => ({ ...r, templateId: t.templateId, version })),
            );
          for (let i = 0; i < cell.length; i += 1)
            for (let j = i + 1; j < cell.length; j += 1)
              if (
                cell[i]!.templateId !== cell[j]!.templateId &&
                cell[i]!.startsAt < cell[j]!.endsAt &&
                cell[j]!.startsAt < cell[i]!.endsAt
              )
                overlapping.add(workDate);
          rows.push(...cell);
        }
      rejectOverlap([...overlapping].sort());
      const removedRows = await repo.deleteCells(tx, branchId, users, dates);
      const inserted = await repo.insertShifts(tx, branchId, actor.userId, rows);
      // Anything left overlapping belongs to another branch or date; roll everything back.
      rejectOverlap(await repo.overlapDates(tx, inserted));
      const appliedCells = users.length * dates.length;
      const created = inserted.length;
      const removed = removedRows.length;
      if (created === 0 && removed === 0)
        return { appliedCells, created: 0, removed: 0, affectedAppointmentIds: [] };
      const changed = new Set([...inserted, ...removedRows].map((r) => r.userId));
      // Runs of consecutive days: gaps between selected dates are never inspected.
      const runs: [string, string][] = [];
      for (const date of dates) {
        const last = runs.at(-1);
        if (last !== undefined && addDays(last[1], 1) === date) last[1] = date;
        else runs.push([date, date]);
      }
      const affectedIds = new Set<string>();
      for (const userId of [...changed].sort())
        for (const [runStart, runEnd] of runs) {
          const [from] = shared.localDayUtcRange(runStart);
          const [, to] = shared.localDayUtcRange(runEnd);
          for (const a of shared.findAffectedAppointments(
            await repo.loadAffectedInputs(tx, branchId, userId, from, to),
          ))
            affectedIds.add(a.appointmentId);
        }
      await this.record(
        tx,
        actor,
        branchId,
        templateIds.length === 0 ? 'bulk_clear' : 'bulk_set',
        {
          createdCount: created,
          removedCount: removed,
          skippedCount: 0,
          affectedCount: affectedIds.size,
        },
        dates[0]!,
        dates.at(-1)!,
        undefined,
        context,
      );
      const affectedAppointmentIds = [...affectedIds].slice(0, 200);
      await announceShiftChange(tx, {
        branchId,
        userIds: [...changed].sort(),
        fromDate: dates[0]!,
        toDate: dates.at(-1)!,
        actorId: actor.userId,
        affectedAppointmentIds,
      });
      return { appliedCells, created, removed, affectedAppointmentIds };
    });
  }

  copyWeek(
    actor: Actor,
    branchId: string,
    raw: unknown,
    context?: AuditContext,
  ): Promise<shared.ShiftCopyResult> {
    return this.inBranch(actor, branchId, 'shift.manage', async (tx) => {
      const parsed = shared.shiftCopyWeekSchema.safeParse(raw);
      if (!parsed.success) throw bad();
      const b = parsed.data;
      if (shared.utcMsToLocal(shared.localDateTimeToUtcMs(b.sourceWeekStart, 0)).isoWeekday !== 1)
        throw bad();
      const requested = b.userId === undefined ? undefined : [b.userId.toLowerCase()];
      const ids = await this.eligible(tx, branchId, requested);
      await repo.lockStaff(tx, ids);
      // A whole-branch copy never adds newly eligible users that have not been locked.
      const eligible = await this.eligible(tx, branchId, ids);
      const source = await repo.listShifts(
        tx,
        branchId,
        b.sourceWeekStart,
        addDays(b.sourceWeekStart, 6),
        requested?.[0],
      );
      const templateIds = source.flatMap((r) => (r.templateId === null ? [] : [r.templateId]));
      const activeTemplateIds = await repo.activeTemplateIds(tx, branchId, [
        ...new Set(templateIds),
      ]);
      const dates = Array.from({ length: b.repeatWeeks * 7 }, (_, i) =>
        addDays(b.sourceWeekStart, i + 7),
      );
      const existing = await repo.existingDates(tx, eligible, dates);
      const rows: repo.NewShift[] = [];
      const skipped: shared.ShiftCopyResult['skipped'] = [];
      try {
        for (const userId of eligible) {
          const days = new Map<string, shared.TemplateSegment[]>();
          const templateByStart = new Map<string, string | null>();
          for (const r of source.filter((r) => r.userId === userId)) {
            const segments = days.get(r.workDate) ?? [];
            const startsLocal = hm(Date.parse(r.startsAt));
            segments.push({ startsLocal, endsLocal: hm(Date.parse(r.endsAt)) });
            days.set(r.workDate, segments);
            templateByStart.set(
              `${r.workDate}:${startsLocal}`,
              r.templateId !== null && activeTemplateIds.has(r.templateId) ? r.templateId : null,
            );
          }
          const plan = shared.planRepeatWeeks({
            userId,
            sourceWeekStart: b.sourceWeekStart,
            sourceShifts: [...days].map(([workDate, segments]) => ({ workDate, segments })),
            repeatWeeks: b.repeatWeeks,
            existingWorkDates: existing.filter((r) => r.userId === userId).map((r) => r.workDate),
          });
          for (const r of plan.planned) {
            const offset =
              Math.round((Date.parse(r.workDate) - Date.parse(b.sourceWeekStart)) / 86_400_000) % 7;
            const sourceKey = `${addDays(b.sourceWeekStart, offset)}:${hm(r.startsAt)}`;
            rows.push({
              ...r,
              version: 1,
              templateId: templateByStart.get(sourceKey) ?? null,
            });
          }
          skipped.push(...plan.skipped.map((r) => ({ ...r, userId })));
        }
      } catch (e) {
        if (e instanceof RangeError) throw bad();
        throw e;
      }
      rejectOverlap(await repo.overlapDates(tx, rows));
      const inserted = await repo.insertShifts(tx, branchId, actor.userId, rows);
      // Last safety net includes conflicts between inserted rows and rolls the entire copy back.
      rejectOverlap(await repo.overlapDates(tx, inserted));
      await this.record(
        tx,
        actor,
        branchId,
        b.repeatWeeks === 1 ? 'copy_week' : 'repeat_weeks',
        {
          createdCount: rows.length,
          removedCount: 0,
          skippedCount: skipped.length,
          affectedCount: 0,
        },
        dates[0]!,
        dates.at(-1)!,
        requested?.[0],
        context,
      );
      if (rows.length > 0)
        await announceShiftChange(tx, {
          branchId,
          userIds: [...new Set(rows.map((r) => r.userId))],
          fromDate: dates[0]!,
          toDate: dates.at(-1)!,
          actorId: actor.userId,
          affectedAppointmentIds: [],
        });
      return { created: rows.length, skipped, affectedAppointmentIds: [] };
    });
  }
}
