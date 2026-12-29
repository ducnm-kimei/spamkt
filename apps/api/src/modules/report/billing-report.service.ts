// S19-05a; CLAUDE.md invariants 1, 2, 7: the revenue report of the caller's tenant (withTenant,
// RLS) over Vietnam calendar days. Cash-basis revenue (payments minus reversals) by collecting
// branch and original collector; the repository converts the days to UTC and applies the scope.
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  type CustomerBalanceReport,
  customerBalanceReportSchema,
  customerListName,
  type CustomerDebtReport,
  type CustomerDebtReportQuery,
  customerDebtReportSchema,
  debtReportBranchFilter,
  localDayUtcRange,
  maskPhonesInText,
  REVENUE_REPORT_DEFAULT_DAYS,
  REVENUE_REPORT_MAX_DAYS,
  REVENUE_REPORT_MAX_ROWS,
  REVENUE_REPORT_TIME_ZONE as TZ,
  type ReturnsConversionsReport,
  returnsConversionsReportSchema,
  type RevenueReport,
  type RevenueReportQuery,
  revenueReportSchema,
  summarizeRevenue,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import {
  bestSellingProducts,
  decodeDebtCursor,
  debtorsPage,
  revenueByBranchAndStaff,
  revenueByLineKind,
} from '../customer/billing/customer-billing-reports.repository.js';
import { customerBalanceByBranch } from '../customer/billing/customer-balance-reports.repository.js';
import { customerAccessOf } from '../customer/customer-scope.js';
import { permissionsOf } from '../customer/customer.service.js';
import { type Coverage, costCoverage } from '../inventory/inventory-access.js';
import type { ScopeAccess } from '../rbac/scope-sql.js';
import { debtorNames } from './debtor-names.repository.js';
import { returnsConversionsByBranch } from './returns-conversions-report.repository.js';

const DAY_MS = 86_400_000;
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const dayText = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);

async function vietnamToday(tx: Tx): Promise<string> {
  const { rows } = await tx.execute<{ today: string }>(
    sql`SELECT ((clock_timestamp() AT TIME ZONE ${TZ})::date)::text AS "today"`,
  );
  return rows[0]!.today;
}

/** The report's Vietnam days: by default the last days up to today; 400 when from is after to or
 * the range is longer than the maximum. */
async function reportRange(tx: Tx, query: RevenueReportQuery) {
  const today = await vietnamToday(tx);
  const to = query.to ?? today;
  const from = query.from ?? dayText(dayNumber(to) - (REVENUE_REPORT_DEFAULT_DAYS - 1));
  const span = dayNumber(to) - dayNumber(from);
  if (span < 0 || span + 1 > REVENUE_REPORT_MAX_DAYS) {
    throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
  }
  return { from, to, today };
}

/**
 * True when inventory.cost_view covers every branch of the report scope (scope ∩ UI filter), so
 * the profit block is safe to issue. No grant, no scope or an empty set is false.
 */
export function costCoversReport(cov: Coverage | null, access: ScopeAccess): boolean {
  if (cov === null || access.scope === undefined) return false;
  const filter = access.branchFilter?.map((id) => id.toLowerCase());
  if (access.scope.all) {
    if (filter === undefined) return cov.all;
    return filter.length > 0 && (cov.all || filter.every((id) => cov.branchIds.includes(id)));
  }
  const own = access.scope.branchIds.map((id) => id.toLowerCase());
  const set = filter === undefined ? own : own.filter((id) => filter.includes(id));
  if (set.length === 0) return false;
  return cov.all || set.every((id) => cov.branchIds.some((c) => c.toLowerCase() === id));
}

@Injectable()
export class BillingReportService {
  async revenue(
    actor: { tenantId: string; userId: string },
    access: ScopeAccess,
    query: RevenueReportQuery,
  ): Promise<RevenueReport> {
    return withTenant(actor.tenantId, async (tx) => {
      const { from, to } = await reportRange(tx, query);
      const cov = costCoverage(await permissionsOf(tx, actor.userId));
      const coverage = costCoversReport(cov, access) ? cov : null;
      const result = await revenueByBranchAndStaff(tx, access, { from, to });
      const kinds = await revenueByLineKind(tx, access, { from, to }, { coverage });
      const bestSellers = await bestSellingProducts(tx, access, { from, to });
      return revenueReportSchema.parse({
        from,
        to,
        timeZone: TZ,
        totalVnd: result.totalVnd,
        ...summarizeRevenue(result.rows),
        byKind: [
          { kind: 'service', netVnd: kinds.kinds.service },
          { kind: 'package', netVnd: kinds.kinds.package },
          { kind: 'product', netVnd: kinds.kinds.product },
          { kind: 'voucher', netVnd: kinds.kinds.voucher },
        ],
        unallocatedVnd: kinds.unallocatedVnd,
        bestSellers,
        ...(kinds.profit ? { productProfit: kinds.profit } : {}),
      });
    });
  }

  /** The grant balance over the days: brand totals are the sum of every branch row. */
  async customerBalance(
    actor: { tenantId: string; userId: string },
    access: ScopeAccess,
    query: RevenueReportQuery,
  ): Promise<CustomerBalanceReport> {
    return withTenant(actor.tenantId, async (tx) => {
      const { from, to, today } = await reportRange(tx, query);
      // The day each end of the period belongs to; a day still to come has expired nothing.
      const dayBefore = dayText(dayNumber(from) - 1);
      const rows = await customerBalanceByBranch(tx, access, {
        startMs: localDayUtcRange(from)[0],
        endMs: localDayUtcRange(to)[1],
        openingDay: dayBefore < today ? dayBefore : today,
        closingDay: to < today ? to : today,
      });
      const total = (key: Exclude<keyof (typeof rows)[number], 'branchId' | 'branchName'>) =>
        rows.reduce((sum, row) => sum + row[key], 0);
      return customerBalanceReportSchema.parse({
        from,
        to,
        timeZone: TZ,
        openingVnd: total('openingVnd'),
        issuedVnd: total('issuedVnd'),
        spentVnd: total('spentVnd'),
        expiredVnd: total('expiredVnd'),
        voidedVnd: total('voidedVnd'),
        closingVnd: total('closingVnd'),
        byBranch: rows.slice(0, REVENUE_REPORT_MAX_ROWS),
      });
    });
  }

  /** Returns and conversions of the days: totals are the sum of every branch row. */
  async returnsConversions(
    actor: { tenantId: string; userId: string },
    access: ScopeAccess,
    query: RevenueReportQuery,
  ): Promise<ReturnsConversionsReport> {
    return withTenant(actor.tenantId, async (tx) => {
      const { from, to } = await reportRange(tx, query);
      const rows = await returnsConversionsByBranch(tx, access, {
        startMs: localDayUtcRange(from)[0],
        endMs: localDayUtcRange(to)[1],
      });
      const total = (key: Exclude<keyof (typeof rows)[number], 'branchId' | 'branchName'>) =>
        rows.reduce((sum, row) => sum + row[key], 0);
      return returnsConversionsReportSchema.parse({
        from,
        to,
        timeZone: TZ,
        restockedQuantity: total('restockedQuantity'),
        discardedQuantity: total('discardedQuantity'),
        serviceQuantity: total('serviceQuantity'),
        returnValueVnd: total('returnValueVnd'),
        convertedSessions: total('convertedSessions'),
        conversionValueVnd: total('conversionValueVnd'),
        reversedSessions: total('reversedSessions'),
        reversedValueVnd: total('reversedValueVnd'),
        byBranch: rows.slice(0, REVENUE_REPORT_MAX_ROWS),
      });
    });
  }

  async customerDebt(
    actor: { tenantId: string; userId: string },
    access: ScopeAccess,
    query: CustomerDebtReportQuery,
  ): Promise<CustomerDebtReport> {
    return withTenant(actor.tenantId, async (tx) => {
      const customerAccess = customerAccessOf(
        await permissionsOf(tx, actor.userId),
        actor.userId,
        debtReportBranchFilter(access.scope, access.branchFilter),
      );
      const after = query.cursor === undefined ? undefined : decodeDebtCursor(query.cursor);
      if (query.cursor !== undefined && after === undefined) {
        throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      }
      let asOfEndMs: number | undefined; // undefined: now (no asOf, today or a later day)
      if (query.asOf !== undefined && query.asOf < (await vietnamToday(tx))) {
        asOfEndMs = localDayUtcRange(query.asOf)[1];
      }
      const page = await debtorsPage(tx, customerAccess, { after, limit: query.limit, asOfEndMs });
      const names = await debtorNames(
        tx,
        page.items.map((item) => item.customerId),
      );
      return customerDebtReportSchema.parse({
        ...page,
        items: page.items.map((item) => {
          const who = names.get(item.customerId);
          return {
            ...item,
            name: who ? customerListName(who, maskPhonesInText).label : null,
          };
        }),
      });
    });
  }
}
