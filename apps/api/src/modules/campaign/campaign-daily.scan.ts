// S7-09a/b/c; erd.md decision 51: scan after the slot commit. Baseline chunks have at most 500
// customers per tenant transaction; entries have one customer per transaction.
// The next slot and DAILY_SCAN_BUDGET_MS bound this run so the shared 'campaign' worker reaches
// other feeders; the next hourly tick resumes (enrollDaily is idempotent). A customer whose
// enrollment throws is skipped and counted, never logged (no names or birth dates), so later
// customers still get their turn. No payload changes, audit rows or logging.
import { parseSegmentFilter, utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { JobRunner } from '../../platform/queue/index.js';
import {
  birthdayCandidates,
  eligibleReactivation,
  enrollDaily,
  markBaseline,
  reactivationPool,
  writeBaselineChunk,
} from './campaign-daily.repository.js';
import { campaignGate, loadForDispatch } from './campaign-dispatch.repository.js';
import { candidateCustomerIds } from './campaign-eligibility.repository.js';
import { matchingCustomerIds } from './segment-preview.repository.js';

type Job = Parameters<JobRunner['run']>[1];
export const DAILY_SCAN_BATCH = 200;
export const DAILY_SCAN_BUDGET_MS = 60_000;
const BASELINE_CHUNK = 500;

export async function scanDailySources(
  job: Job,
  input: { campaignId: string; version: number; until: number; now: () => number },
): Promise<{ failed: number }> {
  const { campaignId, version, now } = input;
  const until = Math.min(input.until, now() + DAILY_SCAN_BUDGET_MS);
  let failed = 0;
  if (now() >= until) return { failed };
  const context = await job.inTenant(async (tx) => {
    const row = await loadForDispatch(tx, campaignId);
    if (
      row?.status !== 'running' ||
      row.version !== version ||
      row.kind === 'broadcast' ||
      (row.trigger?.type !== 'birthday' &&
        row.trigger?.type !== 'reactivation' &&
        row.trigger?.type !== 'segment_entry') ||
      !(await campaignGate(tx))
    )
      return null;
    return {
      accountId: row.channelAccountId,
      trigger: row.trigger,
      filterSnapshot: row.filterSnapshot,
      filterVersion: row.filterVersion,
      segmentBaselineAt: row.segmentBaselineAt ?? null,
    };
  });
  if (context === null || now() >= until) return { failed };
  const enroll = async (ids: string[]) => {
    for (const customerId of ids) {
      if (now() >= until) return true;
      let result: Awaited<ReturnType<typeof enrollDaily>>;
      try {
        result = await job.inTenant((tx) =>
          enrollDaily(tx, { campaignId, version, customerId, now: now() }),
        );
      } catch {
        failed += 1;
        continue;
      }
      if (result === 'cap' || result === 'stopped') return true;
    }
    return false;
  };
  const trigger = context.trigger;
  if (trigger.type === 'segment_entry') {
    if (context.filterSnapshot === null) return { failed };
    const parsed = parseSegmentFilter(context.filterVersion ?? 0, context.filterSnapshot);
    if (!parsed.ok) return { failed };
    if (context.segmentBaselineAt === null) {
      const ids = (await job.inTenant((tx) => matchingCustomerIds(tx, parsed.filter))).sort();
      for (let offset = 0; offset < ids.length; offset += BASELINE_CHUNK) {
        if (now() >= until) return { failed };
        const result = await job.inTenant((tx) =>
          writeBaselineChunk(tx, {
            campaignId,
            version,
            ids: ids.slice(offset, offset + BASELINE_CHUNK),
          }),
        );
        if (result === 'stopped' || result === 'done') return { failed };
      }
      if (now() >= until) return { failed };
      await job.inTenant((tx) => markBaseline(tx, { campaignId, version }));
    }
    if (now() >= until) return { failed };
    const ids = await job.inTenant(async (tx) => {
      const candidates = await candidateCustomerIds(tx, parsed.filter, context.accountId);
      const { rows } = await tx.execute<{
        customer: string;
      }>(sql`SELECT customer_id::text AS customer
        FROM campaign_enrollments WHERE campaign_id = ${campaignId}::uuid`);
      const enrolled = new Set(rows.map((row) => row.customer));
      return candidates.filter((id) => !enrolled.has(id)).sort();
    });
    await enroll(ids);
    return { failed };
  }
  if (trigger.type === 'reactivation') {
    const parsed =
      context.filterSnapshot === null
        ? parseSegmentFilter(1, {})
        : parseSegmentFilter(context.filterVersion ?? 0, context.filterSnapshot);
    if (!parsed.ok) return { failed };
    const pool = await job.inTenant((tx) =>
      reactivationPool(tx, { campaignId, accountId: context.accountId, filter: parsed.filter }),
    );
    for (let offset = 0; offset < pool.length && now() < until; offset += DAILY_SCAN_BATCH) {
      const ids = await job.inTenant((tx) =>
        eligibleReactivation(tx, pool.slice(offset, offset + DAILY_SCAN_BATCH), {
          inactiveDays: trigger.inactiveDays,
          now: now(),
        }),
      );
      if (await enroll(ids)) break;
    }
    return { failed };
  }
  const local = utcMsToLocal(now());
  const monthDays = [local.date.slice(5)];
  // Superset on 28 February; planBirthday checks leap years under the customer lock.
  if (monthDays[0] === '02-28') monthDays.push('02-29');
  let after: string | null = null;
  while (now() < until) {
    const ids = await job.inTenant((tx) =>
      birthdayCandidates(tx, {
        campaignId,
        accountId: context.accountId,
        year: Number(local.date.slice(0, 4)),
        monthDays,
        after,
        limit: DAILY_SCAN_BATCH,
      }),
    );
    if (await enroll(ids)) return { failed };
    if (ids.length < DAILY_SCAN_BATCH) return { failed };
    after = ids[ids.length - 1]!;
  }
  return { failed };
}
