import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

// Q-25 (b), erd.md decision 15: call in the same transaction as every write of a health column of
// channel_accounts. The definer reads the account under the tenant RLS of this withTenant and
// recomputes every value (recent drops included); the caller only passes the id, never a state.
// The only caller of channel_health_sync in apps/api/src.
export async function syncPlatformChannelHealth(tx: Tx, channelAccountId: string): Promise<void> {
  await tx.execute(sql`SELECT channel_health_sync(${channelAccountId}::uuid)`);
}
