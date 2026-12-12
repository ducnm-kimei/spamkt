// S15-22b; owner decision 12/12/2026; CLAUDE.md invariant 1. A friend-list customer is created with
// source = 'zalo_sync' (S15-15e) and leaves it exactly once: to 'zalo' on a customer 1-1 message,
// to 'booking' on an appointment (staff or booking link). Runs inside the caller's withTenant
// transaction (spa_app, RLS). Migration 0101 (trigger source_guard) allows nothing else, so a manual,
// imported, zalo or booking customer is never overwritten and a merged row is never touched.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

export type PromotedSource = 'zalo' | 'booking';

/**
 * Moves the effective customer (the merge target when customerId was merged) from zalo_sync to
 * `to`. Returns whether a row changed. No version bump, audit or outbox: it is a provenance label.
 */
export async function promoteZaloSyncSource(
  tx: Tx,
  customerId: string,
  to: PromotedSource,
): Promise<boolean> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    UPDATE customers SET source = ${to}, updated_at = now()
    WHERE id = COALESCE((SELECT merged_into_id FROM customers WHERE id = ${customerId}::uuid), ${customerId}::uuid)
      AND source = 'zalo_sync' AND merged_into_id IS NULL
    RETURNING id`);
  return rows.length > 0;
}
