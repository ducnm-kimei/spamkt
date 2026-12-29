// S7-11a; CLAUDE.md invariants 1, 2, 7: report reads are tenant-bound and campaign-scoped.
import { Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { effectiveOf } from '../booking/booking-access.js';
import { parseBranchFilter, scopedNotFound } from '../rbac/scope-sql.js';
import { campaignReportRows, campaignTotals } from './campaign-report.repository.js';
import {
  campaignViewWhere,
  requireCampaignEnabled,
  requireCampaignView,
} from './campaign-scope.js';
import { findCampaign } from './campaign.repository.js';

type Actor = { tenantId: string; userId: string };
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const DAY_MS = 86_400_000;
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;

function emptyMetrics() {
  return {
    expected: 0,
    sent: 0,
    waiting: 0,
    replied: 0,
    repliedRate: null as number | null,
    unknown: { total: 0, byCode: [] as { code: string; count: number }[] },
    failed: { total: 0, byCode: [] as { code: string; count: number }[] },
    skipped: { total: 0, byReason: [] as { code: string; count: number }[] },
    bookings: 0,
    bookingsCompleted: 0,
  };
}

function aggregateCodes(
  rows: { code: string; count: number }[],
): { code: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.code, (counts.get(row.code) ?? 0) + row.count);
  return [...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, count]) => ({ code, count }));
}

@Injectable()
export class CampaignReportService {
  async totals(actor: Actor, query: Record<string, unknown>): Promise<shared.CampaignTotalsReport> {
    const branchFilter = parseBranchFilter(query);
    const { branchIds: _ignored, ...rest } = query;
    void _ignored;
    const parsed = shared.campaignTotalsQuerySchema.safeParse(rest);
    if (!parsed.success) throw badRequest();
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireCampaignView(p);
      await requireCampaignEnabled(tx);
      const { rows } = await tx.execute<{ today: string }>(sql`SELECT
        (clock_timestamp() AT TIME ZONE ${shared.CAMPAIGN_REPORT_TIME_ZONE})::date::text AS today`);
      const to = parsed.data.to ?? rows[0]!.today;
      const from =
        parsed.data.from ??
        new Date((dayNumber(to) - shared.CAMPAIGN_TOTALS_DEFAULT_DAYS + 1) * DAY_MS)
          .toISOString()
          .slice(0, 10);
      const span = dayNumber(to) - dayNumber(from);
      if (span < 0 || span + 1 > shared.CAMPAIGN_REPORT_MAX_DAYS) throw badRequest();
      const range = {
        start: new Date(
          shared.localDayUtcRange(from, shared.CAMPAIGN_REPORT_TIME_ZONE)[0],
        ).toISOString(),
        end: new Date(
          shared.localDayUtcRange(to, shared.CAMPAIGN_REPORT_TIME_ZONE)[1],
        ).toISOString(),
      };
      const data = await campaignTotals(tx, p, actor.userId, branchFilter, range);
      return shared.campaignTotalsReportSchema.parse({
        from,
        to,
        timeZone: shared.CAMPAIGN_REPORT_TIME_ZONE,
        ...data,
        repliedRate: shared.repliedRate(data.sent, data.replied),
      });
    });
  }

  async report(actor: Actor, id: string, raw: unknown): Promise<shared.CampaignReport> {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await effectiveOf(tx, actor.userId);
      requireCampaignView(p);
      await requireCampaignEnabled(tx);
      const campaign = await findCampaign(tx, campaignViewWhere(p, actor.userId), id, false);
      if (campaign === undefined) throw scopedNotFound();

      const parsed = shared.campaignReportQuerySchema.safeParse(raw);
      if (!parsed.success) throw badRequest();
      const { from, to } = parsed.data;
      if ((from === undefined) !== (to === undefined)) throw badRequest();

      let range: { start: string; end: string } | undefined;
      if (from !== undefined && to !== undefined) {
        const span = dayNumber(to) - dayNumber(from);
        if (span < 0 || span + 1 > shared.CAMPAIGN_REPORT_MAX_DAYS) throw badRequest();
        range = {
          start: new Date(
            shared.localDayUtcRange(from, shared.CAMPAIGN_REPORT_TIME_ZONE)[0],
          ).toISOString(),
          end: new Date(
            shared.localDayUtcRange(to, shared.CAMPAIGN_REPORT_TIME_ZONE)[1],
          ).toISOString(),
        };
      }

      const data = await campaignReportRows(tx, campaign.id, range);
      const stepNumbers = new Set<number>([
        ...data.recipients.map((row) => row.stepNo),
        ...data.bookings.map((row) => row.stepNo),
        ...data.atStep.map((row) => row.stepNo),
      ]);
      if (campaign.kind === 'broadcast') stepNumbers.add(1);

      const steps = [...stepNumbers]
        .sort((a, b) => a - b)
        .map((stepNo) => {
          const metrics = emptyMetrics();
          const unknown: { code: string; count: number }[] = [];
          const failed: { code: string; count: number }[] = [];
          const skipped: { code: string; count: number }[] = [];
          for (const row of data.recipients) {
            if (row.stepNo !== stepNo) continue;
            metrics.expected += row.n;
            if (row.status === 'sent') {
              // Replies count for confirmed sends only, so the rate stays within 0..1.
              if (row.unknownCode === null) {
                metrics.sent += row.n;
                metrics.replied += row.replied;
              } else {
                metrics.unknown.total += row.n;
                unknown.push({ code: row.unknownCode, count: row.n });
              }
            }
            if (row.status === 'pending' || row.status === 'queued') metrics.waiting += row.n;
            if (row.status === 'failed') {
              metrics.failed.total += row.n;
              if (row.reasonCode !== null) failed.push({ code: row.reasonCode, count: row.n });
            }
            if (row.status === 'skipped') {
              metrics.skipped.total += row.n;
              if (row.reasonCode !== null) skipped.push({ code: row.reasonCode, count: row.n });
            }
          }
          metrics.repliedRate = shared.repliedRate(metrics.sent, metrics.replied);
          metrics.unknown.byCode = aggregateCodes(unknown);
          metrics.failed.byCode = aggregateCodes(failed);
          metrics.skipped.byReason = aggregateCodes(skipped);
          const booking = data.bookings.find((row) => row.stepNo === stepNo);
          metrics.bookings = booking?.bookings ?? 0;
          metrics.bookingsCompleted = booking?.completed ?? 0;
          const customersAtStep =
            campaign.kind === 'broadcast'
              ? null
              : (data.atStep.find((row) => row.stepNo === stepNo)?.n ?? 0);
          return { stepNo, customersAtStep, ...metrics };
        });

      const totals = emptyMetrics();
      const unknown: { code: string; count: number }[] = [];
      const failed: { code: string; count: number }[] = [];
      const skipped: { code: string; count: number }[] = [];
      for (const step of steps) {
        totals.expected += step.expected;
        totals.sent += step.sent;
        totals.waiting += step.waiting;
        totals.replied += step.replied;
        totals.unknown.total += step.unknown.total;
        totals.failed.total += step.failed.total;
        totals.skipped.total += step.skipped.total;
        totals.bookings += step.bookings;
        totals.bookingsCompleted += step.bookingsCompleted;
        unknown.push(...step.unknown.byCode);
        failed.push(...step.failed.byCode);
        skipped.push(...step.skipped.byReason);
      }
      totals.unknown.byCode = aggregateCodes(unknown);
      totals.failed.byCode = aggregateCodes(failed);
      totals.skipped.byReason = aggregateCodes(skipped);
      totals.repliedRate = shared.repliedRate(totals.sent, totals.replied);

      return shared.campaignReportSchema.parse({
        campaignId: campaign.id,
        kind: campaign.kind,
        timeZone: shared.CAMPAIGN_REPORT_TIME_ZONE,
        from: from ?? null,
        to: to ?? null,
        totals,
        steps,
      });
    });
  }
}
