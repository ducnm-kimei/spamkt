import { Inject, Injectable } from '@nestjs/common';
import { localDayUtcRange, scopeOf } from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { customerAccessOf } from '../customer/customer-scope.js';
import { shiftBranchCovered } from '../shift/shift-scope.js';
import { effectiveOf } from './booking-access.js';
import { maskAppointment } from './appointment-dto.js';
import { appointmentScopeWhere } from './appointment-scope.js';
import * as repo from './appointment.repository.js';
import { AppointmentsService } from './appointments.service.js';
import type { MeTodayDto } from './me-today-dto.js';
import * as todayRepo from './me-today.repository.js';

type Actor = { tenantId: string; userId: string };

@Injectable()
export class MeTodayService {
  constructor(@Inject(AppointmentsService) private readonly appointments: AppointmentsService) {}

  today(actor: Actor, context?: AuditContext): Promise<MeTodayDto> {
    return withTenant(actor.tenantId, async (tx) => {
      const { userId } = actor;
      const effective = await effectiveOf(tx, userId);
      const apptScope = scopeOf(effective, 'appointment.view');
      if (!apptScope || !scopeOf(effective, 'shift.view'))
        throw new AppException(403, 'PERMISSION_DENIED');
      const today = await todayRepo.todayOf(tx);
      const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
      const [fromMs, toMs] = localDayUtcRange(today);
      const tomorrowEndMs = localDayUtcRange(tomorrow)[1];
      const rows = await repo.listAppointments(tx, {
        scopeWhere: appointmentScopeWhere({ userId, scope: apptScope }),
        customerAccess: scopeOf(effective, 'customer.view')
          ? customerAccessOf(effective, userId)
          : undefined,
        from: new Date(fromMs),
        to: new Date(toMs),
        performerUserId: userId,
        statuses: ['confirmed', 'checked_in', 'in_progress', 'completed', 'no_show'],
        limit: 200,
      });
      await this.appointments.auditPhones(tx, actor, rows, context);
      const extras = new Map(
        (
          await todayRepo.appointmentExtras(
            tx,
            rows.map((row) => row.id),
          )
        ).map((row) => [row.id, row]),
      );
      const appointments = rows.map((row) => {
        const masked = maskAppointment(row);
        const extra = extras.get(row.id);
        return {
          id: masked.id,
          branchId: masked.branchId,
          startsAt: masked.startsAt,
          endsAt: masked.endsAt,
          status: masked.status,
          version: masked.version,
          serviceName: masked.serviceName,
          resourceId: masked.resourceId,
          resourceName: extra?.resourceName ?? null,
          customer: masked.customer,
          contactPhoneE164: masked.contactPhoneE164,
          performerAckAt: extra?.performerAckAt
            ? new Date(extra.performerAckAt).toISOString()
            : null,
        };
      });
      const shiftRows = await todayRepo.shiftsOf(tx, userId, today, tomorrow);
      const timeOffRows = await todayRepo.timeOffOf(
        tx,
        userId,
        new Date(fromMs),
        new Date(tomorrowEndMs),
      );
      const branchCoverage = new Map<string, boolean>();
      for (const row of [...shiftRows, ...timeOffRows]) {
        if (!branchCoverage.has(row.branchId))
          branchCoverage.set(
            row.branchId,
            await shiftBranchCovered(tx, userId, effective, row.branchId, 'shift.view'),
          );
      }
      const shifts = shiftRows
        .filter((row) => branchCoverage.get(row.branchId))
        .map((row) => ({
          branchId: row.branchId,
          workDate: row.workDate,
          startsAt: new Date(row.startsAt).toISOString(),
          endsAt: new Date(row.endsAt).toISOString(),
        }));
      const timeOff = timeOffRows
        .filter((row) => branchCoverage.get(row.branchId))
        .map((row) => ({
          branchId: row.branchId,
          startsAt: new Date(row.startsAt).toISOString(),
          endsAt: new Date(row.endsAt).toISOString(),
          status: row.status,
        }));
      const hasShiftToday = shifts.some((row) => row.workDate === today);
      const hasApprovedLeaveToday = timeOff.some(
        (row) =>
          row.status === 'approved' &&
          Date.parse(row.startsAt) < toMs &&
          Date.parse(row.endsAt) > fromMs,
      );
      const offToday: MeTodayDto['offToday'] = hasShiftToday
        ? null
        : hasApprovedLeaveToday
          ? 'time_off'
          : (await todayRepo.hasWeeklyToday(tx, userId, today))
            ? null
            : (await todayRepo.usesShifts(tx, userId))
              ? 'no_shift'
              : null;
      return { date: today, appointments, shifts, timeOff, offToday };
    });
  }
}
