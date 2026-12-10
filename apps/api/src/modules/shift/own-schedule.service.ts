import { Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { effectiveOf } from '../booking/booking-access.js';
import { eligibleStaff } from './shift.repository.js';
import { requireShiftKey, shiftBranchCovered } from './shift-scope.js';
import * as repo from './own-schedule.repository.js';

type Actor = { tenantId: string; userId: string };
const bad = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);

@Injectable()
export class OwnScheduleService {
  schedule(actor: Actor, raw: unknown) {
    return withTenant(actor.tenantId, async (tx) => {
      const permissions = await effectiveOf(tx, actor.userId);
      requireShiftKey(permissions, 'shift.view');
      const parsed = shared.shiftListQuerySchema.safeParse(raw);
      if (!parsed.success) throw bad();

      const { from, to } = parsed.data;
      const [fromMs] = shared.localDayUtcRange(from);
      const [, toMs] = shared.localDayUtcRange(to);
      const shifts = await repo.ownShifts(tx, actor.userId, from, to);
      const weekly = await repo.ownWeekly(tx, actor.userId);
      const timeOff = await repo.ownTimeOff(tx, actor.userId, new Date(fromMs), new Date(toMs));

      const branchIds = new Set([
        ...shifts.map((row) => row.branchId),
        ...weekly.map((row) => row.branchId),
        ...timeOff.map((row) => row.branchId),
      ]);
      const keptBranches = new Set<string>();
      for (const branchId of branchIds) {
        if (
          (await shiftBranchCovered(tx, actor.userId, permissions, branchId, 'shift.view')) &&
          (await eligibleStaff(tx, branchId, [actor.userId.toLowerCase()])).length === 1
        ) {
          keptBranches.add(branchId);
        }
      }

      // Every shift goes in: an exception in any branch replaces the weekly rows of that
      // date everywhere (as buildShiftPresence does for booking); only then drop branches.
      const days = shared
        .buildOwnScheduleDays({
          dates: shared.localDatesCovering(fromMs, toMs),
          shifts,
          weekly,
        })
        .filter((day) => keptBranches.has(day.branchId));
      return {
        days: days.map((day) => ({
          date: day.date,
          branchId: day.branchId,
          source: day.source,
          segments: day.segments.map((segment) => ({
            startsAt: new Date(segment.startMs).toISOString(),
            endsAt: new Date(segment.endMs).toISOString(),
          })),
        })),
        // Leave is scoped like /me/today: only branches the caller still covers.
        timeOff: timeOff
          .filter((row) => keptBranches.has(row.branchId))
          .map((row) => ({
            id: row.id,
            branchId: row.branchId,
            startsAt: new Date(row.startsAt).toISOString(),
            endsAt: new Date(row.endsAt).toISOString(),
            allDay: row.allDay,
            status: row.status,
            version: row.version,
          })),
      };
    });
  }
}
