// S19-05a; CLAUDE.md invariants 1, 2, 7: the revenue report of the caller's tenant (withTenant,
// RLS) over Vietnam calendar days. Cash-basis revenue (payments minus reversals) by collecting
// branch and original collector; the repository converts the days to UTC and applies the scope.
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  REVENUE_REPORT_DEFAULT_DAYS,
  REVENUE_REPORT_MAX_DAYS,
  REVENUE_REPORT_TIME_ZONE as TZ,
  type RevenueReport,
  type RevenueReportQuery,
  revenueReportSchema,
  summarizeRevenue,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { revenueByBranchAndStaff } from '../customer/billing/customer-billing-reports.repository.js';
import type { ScopeAccess } from '../rbac/scope-sql.js';

const DAY_MS = 86_400_000;
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const dayText = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);

@Injectable()
export class BillingReportService {
  async revenue(
    actor: { tenantId: string },
    access: ScopeAccess,
    query: RevenueReportQuery,
  ): Promise<RevenueReport> {
    return withTenant(actor.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ today: string }>(
        sql`SELECT ((clock_timestamp() AT TIME ZONE ${TZ})::date)::text AS "today"`,
      );
      const to = query.to ?? rows[0]!.today;
      const from = query.from ?? dayText(dayNumber(to) - (REVENUE_REPORT_DEFAULT_DAYS - 1));
      const span = dayNumber(to) - dayNumber(from);
      if (span < 0 || span + 1 > REVENUE_REPORT_MAX_DAYS) {
        throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      }
      const result = await revenueByBranchAndStaff(tx, access, { from, to });
      return revenueReportSchema.parse({
        from,
        to,
        timeZone: TZ,
        totalVnd: result.totalVnd,
        ...summarizeRevenue(result.rows),
      });
    });
  }
}
