// S8-12c; erd.md decision 63. Deterministic tenant/hour outbox jobs, in the caller's transaction.
import { campaignTickSlot, nextCampaignTickSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue } from '../../platform/queue/index.js';

export const inventoryReconcileJobId = (tenantId: string, slot: string) =>
  uuidv5(`${tenantId.toLowerCase()}/inventory-reconcile/${slot}`, uuidv5.URL);

export async function enqueueInventoryReconcile(tx: Tx, slot: string): Promise<void> {
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT current_setting('app.tenant_id') AS id`,
  );
  const tenantId = rows[0]!.id;
  await enqueue(
    tx,
    { tenantId, type: 'inventory.reconcile', version: 1, data: { slot } },
    undefined,
    { jobId: inventoryReconcileJobId(tenantId, slot) },
  );
}

export async function armInventoryReconcile(tx: Tx, at: number): Promise<void> {
  const slot = campaignTickSlot(at);
  await enqueueInventoryReconcile(tx, slot);
  // Off -> on within a processed hour cannot reuse its outbox job; the next hour restarts it.
  await enqueueInventoryReconcile(tx, nextCampaignTickSlot(slot));
}
