// S2-18b, Q-25 (b): reads one platform_channel_health row as spa_platform (withPlatform, tests
// only), with every instant as epoch milliseconds (raw execute returns strings, lesson B3).
import { sql } from 'drizzle-orm';
import { withPlatform } from '../../src/platform/db/index.js';

type Instant = string | Date | null;
type Raw = {
  account_tenant_id: string;
  kind: string;
  session_state: string;
  status_reason: string | null;
  close_code: number | null;
  status_changed_at: Instant;
  last_event_at: Instant;
  last_probe_at: Instant;
  recent_drops: string[];
  synced_at: Instant;
};

const instant = (value: Instant): number | null =>
  value === null ? null : value instanceof Date ? value.getTime() : Date.parse(value);

export async function platformHealthRow(channelAccountId: string) {
  const result = await withPlatform((tx) =>
    tx.execute<Raw>(sql`
      SELECT account_tenant_id, kind, session_state, status_reason, close_code, status_changed_at,
        last_event_at, last_probe_at, array_to_json(recent_drops) AS recent_drops, synced_at
      FROM platform_channel_health WHERE channel_account_id = ${channelAccountId}::uuid`),
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  return {
    accountTenantId: row.account_tenant_id,
    kind: row.kind,
    sessionState: row.session_state,
    statusReason: row.status_reason,
    closeCode: row.close_code,
    statusChangedAt: instant(row.status_changed_at),
    lastEventAt: instant(row.last_event_at),
    lastProbeAt: instant(row.last_probe_at),
    recentDrops: row.recent_drops.map((d) => Date.parse(d)),
    syncedAt: instant(row.synced_at),
  };
}
