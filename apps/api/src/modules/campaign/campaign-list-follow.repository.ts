// Owner 26/12/2026 (segment-import-spec.md §4); CLAUDE.md invariants 1, 6. A one-off campaign whose
// segment is an uploaded list keeps up with that list: customers its phone lookups join or create
// after the start become recipients, and the campaign stays open while lookups go on. Nobody is
// added twice (one row per customer), and a merged profile that was already reached is skipped by
// the feed (lineageAlreadyReached). Everything else is decided at their turn, like any recipient.
import { buildSegmentWhere, CAMPAIGN_LIMITS, parseSegmentFilter } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { customerBlockedSql } from '../channel/blocked-contacts.js';
import type { CampaignRow } from './campaign.repository.js';
import { addRecipients } from './campaign-dispatch.repository.js';
import { whereFragment } from './segment-preview.repository.js';

type Followed = Pick<CampaignRow, 'id' | 'kind' | 'filterSnapshot' | 'filterVersion'>;

function listFilter(row: Followed) {
  if (row.kind !== 'broadcast' || row.filterSnapshot === null) return null;
  const parsed = parseSegmentFilter(row.filterVersion ?? 0, row.filterSnapshot);
  return parsed.ok && parsed.filter.importId !== undefined ? parsed.filter : null;
}

/** Recipients that an earlier audience of the campaign left behind: never sent, not in its size. */
const LEFT_BEHIND = sql`(r.status = 'skipped' AND r.reason_code = 'audience_changed'
  AND r.message_id IS NULL)`;

/** Customers of the campaign's list who are not recipients yet, within the campaign's size limit.
 * `returning` adds those left behind by an earlier audience, which addRecipients brings back only
 * when they can be reached; so they never count as people still to come. */
async function newcomers(tx: Tx, row: Followed, returning: boolean): Promise<string[]> {
  const filter = listFilter(row);
  if (filter === null) return [];
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT c.id::text AS id FROM customers c
    WHERE ${whereFragment(buildSegmentWhere(filter, 1))} AND NOT ${customerBlockedSql(sql`c.id`)}
      AND NOT EXISTS (SELECT 1 FROM campaign_recipients r
        WHERE r.campaign_id = ${row.id}::uuid AND r.customer_id = c.id
          ${returning ? sql`AND NOT ${LEFT_BEHIND}` : sql``})
    ORDER BY c.id LIMIT greatest(0, ${CAMPAIGN_LIMITS.recipientsPerCampaign} - (SELECT count(*)
      FROM campaign_recipients r WHERE r.campaign_id = ${row.id}::uuid AND NOT ${LEFT_BEHIND}))`);
  return rows.map((r) => r.id);
}

/** Adds them. The caller holds the campaign row lock and has seen it running. */
export async function addListNewcomers(tx: Tx, row: CampaignRow): Promise<number> {
  const ids = await newcomers(tx, row, true);
  return ids.length === 0 ? 0 : addRecipients(tx, row, ids);
}

/** Whether the list may still bring somebody. The lookups first: once they are seen ended, every
 * customer they brought is committed, so the second statement cannot miss one. */
export async function listMayGrow(tx: Tx, row: Followed): Promise<boolean> {
  const filter = listFilter(row);
  if (filter === null) return false;
  const { rows } = await tx.execute(sql`SELECT 1 FROM customer_imports
    WHERE id = ${filter.importId}::uuid AND lookup_status IN ('waiting', 'running')`);
  return rows.length > 0 || (await newcomers(tx, row, false)).length > 0;
}
