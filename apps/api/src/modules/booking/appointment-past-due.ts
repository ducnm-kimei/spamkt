// S28-06; owner decision 22/12/2026: which appointments are past due, as SQL.
import { sql, type SQL } from 'drizzle-orm';

/** Open appointments (alias `a`) that start before `cutoff`; `proposed` uses the offered time. */
export const pastDueWhere = (cutoff: Date): SQL =>
  sql`(a.status IN ('pending','proposed','confirmed')
    AND (CASE WHEN a.status='proposed' THEN coalesce(a.proposed_starts_at,a.starts_at)
      ELSE a.starts_at END) < ${cutoff.toISOString()}::timestamptz)`;
