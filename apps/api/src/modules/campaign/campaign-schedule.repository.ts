// S6-08c; CLAUDE.md invariants 1, 6. Entering scheduled/running: the per-branch active limit under
// a transaction lock, the segment snapshot source and the campaign.dispatch job (outbox, same tx).
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue } from '../../platform/queue/index.js';

const tenantOf = async (tx: Tx) =>
  (await tx.execute<{ id: string }>(sql`SELECT current_setting('app.tenant_id') AS id`)).rows[0]!
    .id;

/** Serializes every entry into scheduled/running of one branch until commit. */
export async function lockActive(tx: Tx, branchId: string): Promise<void> {
  const key = `campaign_active:${(await tenantOf(tx)).toLowerCase()}:${branchId.toLowerCase()}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`);
}

/** Scheduled or running campaigns of the branch, other than `excludeId`. */
export async function activeCount(tx: Tx, branchId: string, excludeId: string): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM campaigns
    WHERE branch_id = ${branchId}::uuid AND status IN ('scheduled', 'running')
      AND id <> ${excludeId}::uuid`);
  return rows[0]?.n ?? 0;
}

/** The segment's filter when it is still active (no scope: the campaign row was already checked). */
export async function activeSegment(
  tx: Tx,
  segmentId: string,
): Promise<{ filter: unknown; filterVersion: number } | undefined> {
  const { rows } = await tx.execute<{ filter: unknown; filterVersion: number }>(
    sql`SELECT filter, filter_version::int AS "filterVersion" FROM segments
      WHERE id = ${segmentId}::uuid AND status = 'active'`,
  );
  return rows[0];
}

/**
 * One dispatch job per campaign version (uuidv5 of id + version): a repeat of the same transition
 * adds nothing, a later resume (new version) adds a new job. `enqueue` has no delay: the S6-09
 * handler waits until `starts_at` and rechecks the status before building recipients.
 */
export async function enqueueCampaignDispatch(
  tx: Tx,
  campaignId: string,
  version: number,
): Promise<void> {
  await enqueue(
    tx,
    { tenantId: await tenantOf(tx), type: 'campaign.dispatch', version: 1, data: { campaignId } },
    undefined,
    { jobId: uuidv5(`${campaignId.toLowerCase()}/dispatch/${version}`, uuidv5.URL) },
  );
}
