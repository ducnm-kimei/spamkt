import { localDateTimeToUtcMs, utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue } from '../../platform/queue/index.js';

const ALERT_MINUTE = 8 * 60;

export const inventoryAlertJobId = (tenantId: string, day: string) =>
  uuidv5(`${tenantId.toLowerCase()}/inventory-alert/${day}`, uuidv5.URL);

export const inventoryAlertStart = (day: string) => localDateTimeToUtcMs(day, ALERT_MINUTE);

export function addDay(day: string): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

export function nextInventoryAlertDay(ms: number): string {
  const today = utcMsToLocal(ms).date;
  return inventoryAlertStart(today) > ms ? today : addDay(today);
}

export async function enqueueInventoryAlert(tx: Tx, day: string): Promise<void> {
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT current_setting('app.tenant_id') AS id`,
  );
  const tenantId = rows[0]!.id;
  await enqueue(tx, { tenantId, type: 'inventory.alert', version: 1, data: { day } }, undefined, {
    jobId: inventoryAlertJobId(tenantId, day),
  });
}

export async function armInventoryAlert(tx: Tx, at: number): Promise<void> {
  await enqueueInventoryAlert(tx, nextInventoryAlertDay(at));
}

export async function armInventoryAlertIfRelevant(
  tx: Tx,
  at: number,
  input: { hasExpiry: boolean; warehouseIds: string[]; productIds: string[] },
): Promise<void> {
  if (
    !input.hasExpiry &&
    !(
      await tx.execute(sql`SELECT 1 FROM stock_min_levels
        WHERE warehouse_id = ANY(${sql.param(input.warehouseIds)}::uuid[])
          AND product_id = ANY(${sql.param(input.productIds)}::uuid[]) LIMIT 1`)
    ).rows.length
  )
    return;
  await armInventoryAlert(tx, at);
}
