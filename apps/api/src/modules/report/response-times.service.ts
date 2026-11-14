// S3-16e; US-INB-15; brainstorm §3.8; CLAUDE.md invariants 1, 2, 7: the response time report of
// the caller's tenant (withTenant, RLS) over Vietnam calendar days. The database computes the days
// (today in Asia/Ho_Chi_Minh) and the [start, end) instants; the threshold is the tenant's current
// one (effectiveSlaMinutes: missing = the temporary Q-06 default).
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  effectiveSlaMinutes,
  RESPONSE_REPORT_DEFAULT_DAYS,
  RESPONSE_REPORT_MAX_DAYS,
  RESPONSE_REPORT_TIME_ZONE as TZ,
  type ResponseTimeReport,
  type ResponseTimeReportQuery,
  responseTimeReportSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { ScopeAccess } from '../rbac/scope-sql.js';
import { responseTimeReport } from './response-times.repository.js';

const UTC_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';

@Injectable()
export class ResponseTimesService {
  async report(
    actor: { tenantId: string },
    access: ScopeAccess,
    query: ResponseTimeReportQuery,
  ): Promise<ResponseTimeReport> {
    return withTenant(actor.tenantId, async (tx) => {
      const { rows } = await tx.execute<{
        settings: unknown;
        from: string;
        to: string;
        span: number;
        start: string;
        end: string;
      }>(sql`WITH d AS (
          SELECT coalesce(${query.to ?? null}::date, (now() AT TIME ZONE ${TZ})::date) AS to_day
        ), r AS (
          SELECT coalesce(${query.from ?? null}::date,
            to_day - ${RESPONSE_REPORT_DEFAULT_DAYS - 1}::int) AS from_day, to_day FROM d
        )
        SELECT t.settings AS "settings",
          to_char(r.from_day, 'YYYY-MM-DD') AS "from", to_char(r.to_day, 'YYYY-MM-DD') AS "to",
          (r.to_day - r.from_day)::int AS "span",
          to_char((r.from_day::timestamp AT TIME ZONE ${TZ}) AT TIME ZONE 'UTC', ${UTC_FORMAT})
            AS "start",
          to_char(((r.to_day + 1)::timestamp AT TIME ZONE ${TZ}) AT TIME ZONE 'UTC', ${UTC_FORMAT})
            AS "end"
        FROM r LEFT JOIN tenants t ON t.id = ${actor.tenantId}::uuid`);
      const days = rows[0]!;
      // from after to, or more than RESPONSE_REPORT_MAX_DAYS days (both ends included): 400.
      if (days.span < 0 || days.span + 1 > RESPONSE_REPORT_MAX_DAYS) {
        throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      }
      const slaMinutes = effectiveSlaMinutes(days.settings);
      const report = await responseTimeReport(tx, access, days, slaMinutes);
      return responseTimeReportSchema.parse({
        from: days.from,
        to: days.to,
        timeZone: TZ,
        slaMinutes,
        ...report,
      });
    });
  }
}
