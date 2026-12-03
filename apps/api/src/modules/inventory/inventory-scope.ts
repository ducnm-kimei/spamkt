// S8-02b: plan gate for inventory access.
import { planHasInventory } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';

export async function inventoryEnabled(tx: Tx): Promise<boolean> {
  const { rows } = await tx.execute<{ features: string[] }>(sql`SELECT p.features
    FROM subscriptions s JOIN plans p ON p.id = s.plan_id
    WHERE s.tenant_id = current_setting('app.tenant_id')::uuid`);
  const row = rows[0];
  return row !== undefined && planHasInventory(row.features);
}

/** 403 unless the tenant's plan includes the inventory feature. */
export async function requireInventoryEnabled(tx: Tx): Promise<void> {
  if (!(await inventoryEnabled(tx))) throw new AppException(403, 'INVENTORY_DISABLED');
}
