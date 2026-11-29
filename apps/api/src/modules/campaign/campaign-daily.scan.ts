// S7-09a; erd.md decision 51: scan after the slot commit, one tenant transaction per customer.
// The next slot and DAILY_SCAN_BUDGET_MS bound this run so the shared 'campaign' worker reaches
// other feeders; the next hourly tick resumes (enrollDaily is idempotent). A customer whose
// enrollment throws is skipped and counted, never logged (no names or birth dates), so later
// customers still get their turn. No payload changes, audit rows or logging.
import { utcMsToLocal } from '@spamkt/shared';
import type { JobRunner } from '../../platform/queue/index.js';
import { birthdayCandidates, enrollDaily } from './campaign-daily.repository.js';
import { campaignGate, loadForDispatch } from './campaign-dispatch.repository.js';

type Job = Parameters<JobRunner['run']>[1];
export const DAILY_SCAN_BATCH = 200;
export const DAILY_SCAN_BUDGET_MS = 60_000;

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
      row.trigger?.type !== 'birthday' ||
      !(await campaignGate(tx))
    )
      return null;
    return { accountId: row.channelAccountId };
  });
  if (context === null) return { failed };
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
    for (const customerId of ids) {
      if (now() >= until) return { failed };
      let result: Awaited<ReturnType<typeof enrollDaily>>;
      try {
        result = await job.inTenant((tx) =>
          enrollDaily(tx, { campaignId, version, customerId, now: now() }),
        );
      } catch {
        failed += 1;
        continue;
      }
      if (result === 'cap' || result === 'stopped') return { failed };
    }
    if (ids.length < DAILY_SCAN_BATCH) return { failed };
    after = ids[ids.length - 1]!;
  }
  return { failed };
}
