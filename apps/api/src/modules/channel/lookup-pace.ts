// Owner 24/12/2026: background phone lookups take turns, 25 an hour (25/12/2026) on each Zalo account, whatever
// asks (campaign recipients, lists uploaded into a segment). The gateway's own window still binds and
// also counts staff lookups; this only spreads the background ones evenly.
import { BACKGROUND_LOOKUPS_PER_HOUR, HOUR_MS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

export const LOOKUP_INTERVAL_MS = HOUR_MS / BACKGROUND_LOOKUPS_PER_HOUR;

/** Serializes the campaign feed and every background lookup of one account. */
export async function lockAccountFeed(tx: Tx, accountId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('campaign_feed:'
    || lower(current_setting('app.tenant_id')) || ':' || ${accountId.toLowerCase()}, 0))`);
}

/** Milliseconds until the account's next turn, 0 when it has come. The caller holds lockAccountFeed. */
export async function lookupWaitMs(tx: Tx, accountId: string): Promise<number> {
  const { rows } = await tx.execute<{ ago: number | null }>(sql`SELECT
      (extract(epoch FROM clock_timestamp() - greatest(
        (SELECT max(lookup_at) FROM campaign_recipients
          WHERE channel_account_id = ${accountId}::uuid AND lookup_at > now() - interval '1 hour'),
        (SELECT max(r.lookup_at) FROM customer_import_rows r
          JOIN customer_imports i ON i.tenant_id = r.tenant_id AND i.id = r.import_id
          WHERE i.lookup_account_id = ${accountId}::uuid
            AND r.lookup_at > now() - interval '1 hour'))) * 1000)::float8 AS ago`);
  const ago = rows[0]?.ago ?? null;
  return ago === null ? 0 : Math.max(0, Math.ceil(LOOKUP_INTERVAL_MS - ago));
}
