// S5-11a; CLAUDE.md invariants 1, 2, 7: the appointment report of the caller's tenant (withTenant,
// RLS) over Vietnam calendar days. Two statements, whatever the number of rows: today (Vietnam),
// then the report. The UTC instants come from the shared day helper.
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  APPOINTMENT_REPORT_DEFAULT_DAYS,
  APPOINTMENT_REPORT_MAX_DAYS,
  APPOINTMENT_REPORT_TIME_ZONE as TZ,
  type AppointmentReport,
  type AppointmentReportQuery,
  appointmentReportSchema,
  localDayUtcRange,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { ScopeAccess } from '../rbac/scope-sql.js';
import { appointmentReport } from './appointment-report.repository.js';

const DAY_MS = 86_400_000;
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const dayText = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);

@Injectable()
export class AppointmentReportService {
  async report(
    actor: { tenantId: string },
    access: ScopeAccess,
    query: AppointmentReportQuery,
  ): Promise<AppointmentReport> {
    return withTenant(actor.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ today: string }>(
        sql`SELECT ((clock_timestamp() AT TIME ZONE ${TZ})::date)::text AS "today"`,
      );
      const to = query.to ?? rows[0]!.today;
      const from = query.from ?? dayText(dayNumber(to) - (APPOINTMENT_REPORT_DEFAULT_DAYS - 1));
      const span = dayNumber(to) - dayNumber(from);
      if (span < 0 || span + 1 > APPOINTMENT_REPORT_MAX_DAYS) {
        throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      }
      const start = new Date(localDayUtcRange(from, TZ)[0]).toISOString();
      const end = new Date(localDayUtcRange(to, TZ)[1]).toISOString();
      const report = await appointmentReport(
        tx,
        access,
        { start, end, from, to },
        query.performerUserId,
      );
      return appointmentReportSchema.parse({ from, to, timeZone: TZ, ...report });
    });
  }
}
