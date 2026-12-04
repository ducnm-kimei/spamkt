import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoDeductWithRetry } from '../../src/modules/inventory/auto-deduct.repository.js';
import {
  nextInventoryAlertDay,
  inventoryAlertJobId,
} from '../../src/modules/inventory/inventory-alert.schedule.js';
import { openDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { config } from '../support/session-http.js';
import { consumptionWorld } from './consumption.fixture.js';

let w: Awaited<ReturnType<typeof consumptionWorld>>;
const alertRows = (tenantId = w.ta, day?: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string; day: string }>(sql`
      SELECT id::text, payload->'data'->>'day' AS day FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'inventory.alert'
        AND ${day === undefined ? sql`true` : sql`payload->'data'->>'day' = ${day}`}
      ORDER BY day`);
    return rows;
  });
const clearAlertRows = () =>
  asOwnerTenant(w.ta, (client) =>
    client.query(
      `DELETE FROM outbox_events WHERE tenant_id = $1
        AND event_type = 'queue.job' AND payload->>'type' = 'inventory.alert'`,
      [w.ta],
    ),
  );
const putMinLevel = (expectedVersion = 0, minQuantity = '5') =>
  w.call('owner', 'PUT', '/inventory/min-levels', {
    warehouseId: w.whA,
    levels: [{ productId: w.p1, minQuantity, expectedVersion }],
  });
const putSettings = (body: {
  expectedVersion: number;
  expiryAlertDays: number;
  requireSecondApprover: boolean;
}) =>
  w.call('owner', 'PUT', '/inventory/settings', {
    autoDeductEnabled: false,
    ...body,
  });
const postDocument = async (kind: string, line: Record<string, unknown>, warehouseId = w.whA) => {
  const reply = await w.post(
    'owner',
    '/inventory/documents',
    { kind, warehouseId, lines: [line] },
    uuidv7(),
  );
  expect(reply.status, reply.text).toBe(201);
  return JSON.parse(reply.text) as { id: string };
};
const insertLevel = (productId: string) =>
  withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO stock_min_levels
      (tenant_id, warehouse_id, product_id, min_quantity, updated_by)
      VALUES (current_setting('app.tenant_id')::uuid, ${w.whA}::uuid, ${productId}::uuid,
        999, ${w.actors.owner.userId}::uuid)`),
  );
const setupAutoDeduct = async (at: number) => {
  const enabledAt = new Date(at - 3_600_000);
  await asOwnerTenant(w.ta, async (client) => {
    await client.query(
      `INSERT INTO inventory_settings (tenant_id, auto_deduct_enabled, auto_deduct_enabled_at, updated_by)
       VALUES ($1, true, $2, $3)`,
      [w.ta, enabledAt, w.actors.owner.userId],
    );
    for (const appointmentId of [w.apptA1, w.apptA2, w.apptB]) {
      await client.query("UPDATE appointments SET status = 'completed' WHERE id = $1", [
        appointmentId,
      ]);
      await client.query(
        `INSERT INTO appointment_status_history
         (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
         VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4)`,
        [uuidv7(), w.ta, appointmentId, new Date(at)],
      );
    }
  });
};
const deduct = (appointmentId: string, at: number) =>
  autoDeductWithRetry(
    (fn) => withTenant(w.ta, fn),
    appointmentId,
    () => at,
  );

beforeEach(async () => {
  openDatabase(undefined, config.database, config.platformDatabase);
  w = await consumptionWorld();
  await clearAlertRows();
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await w?.close();
});

describe('inventory alert arming', () => {
  it('arms on each minimum-level PUT and does not add a duplicate in the same day', async () => {
    const day = nextInventoryAlertDay(Date.now());
    const first = await putMinLevel();
    expect(first.status, first.text).toBe(200);
    expect(await alertRows(w.ta, day)).toEqual([{ day, id: inventoryAlertJobId(w.ta, day) }]);
    const again = await putMinLevel(1, '6');
    expect(again.status, again.text).toBe(200);
    expect(await alertRows(w.ta, day)).toHaveLength(1);
    expect(await alertRows(w.tb)).toEqual([]);
  });

  it('arms on first settings PUT and expiry changes, but not unrelated settings', async () => {
    const firstDay = nextInventoryAlertDay(Date.now());
    const first = await putSettings({
      expectedVersion: 0,
      expiryAlertDays: 30,
      requireSecondApprover: true,
    });
    expect(first.status, first.text).toBe(200);
    expect(await alertRows(w.ta, firstDay)).toHaveLength(1);
    expect(await alertRows(w.tb)).toEqual([]);

    await asOwnerTenant(w.tb, (client) =>
      client.query(
        `INSERT INTO inventory_settings
         (tenant_id, auto_deduct_enabled, expiry_alert_days, require_second_approver, updated_by)
         VALUES ($1, false, 30, false, $2)`,
        [w.tb, w.actors.ownerB.userId],
      ),
    );
    const unrelated = await w.call('ownerB', 'PUT', '/inventory/settings', {
      autoDeductEnabled: false,
      expectedVersion: 1,
      expiryAlertDays: 30,
      requireSecondApprover: true,
    });
    expect(unrelated.status, unrelated.text).toBe(200);
    expect(await alertRows(w.tb)).toEqual([]);
    expect(await alertRows(w.ta, firstDay)).toHaveLength(1);

    const expiryDay = nextInventoryAlertDay(Date.now());
    const expiry = await w.call('ownerB', 'PUT', '/inventory/settings', {
      autoDeductEnabled: false,
      expectedVersion: 2,
      expiryAlertDays: 31,
      requireSecondApprover: true,
    });
    expect(expiry.status, expiry.text).toBe(200);
    expect(await alertRows(w.tb, expiryDay)).toEqual([
      { day: expiryDay, id: inventoryAlertJobId(w.tb, expiryDay) },
    ]);
    expect(await alertRows(w.ta, firstDay)).toHaveLength(1);
  });

  it('does not arm a receipt without an expiry date or minimum level', async () => {
    await postDocument('receipt', {
      productId: w.p3,
      enteredUnit: 'ea',
      enteredQuantity: '1',
    });
    expect(await alertRows(w.ta)).toEqual([]);
    expect(await alertRows(w.tb)).toEqual([]);
  });

  it('arms a receipt with an expiry date', async () => {
    const expiryDay = nextInventoryAlertDay(Date.now());
    await postDocument('receipt', {
      productId: w.p3,
      enteredUnit: 'ea',
      enteredQuantity: '1',
      lotCode: 'ALERT-EXPIRY',
      expiryDate: '2027-08-30',
    });
    expect(await alertRows(w.ta, expiryDay)).toEqual([
      { day: expiryDay, id: inventoryAlertJobId(w.ta, expiryDay) },
    ]);
    expect(await alertRows(w.tb)).toEqual([]);
  });

  it('arms a receipt matching an existing minimum level', async () => {
    const minLevelDay = nextInventoryAlertDay(Date.now());
    await insertLevel(w.p2);
    await postDocument('receipt', {
      productId: w.p2,
      enteredUnit: 'ea',
      enteredQuantity: '1',
      lotCode: 'ALERT-MINIMUM',
    });
    expect(await alertRows(w.ta, minLevelDay)).toEqual([
      { day: minLevelDay, id: inventoryAlertJobId(w.ta, minLevelDay) },
    ]);
    expect(await alertRows(w.tb)).toEqual([]);
  });

  it('arms when reversing a posted receipt lowers stock below its minimum', async () => {
    const day = nextInventoryAlertDay(Date.now());
    const receipt = await postDocument('receipt', {
      productId: w.p3,
      enteredUnit: 'ea',
      enteredQuantity: '1000',
    });
    await insertLevel(w.p3);
    expect(await alertRows()).toEqual([]);

    const reply = await w.post('owner', `/inventory/documents/${receipt.id}/reversal`, {});
    expect(reply.status, reply.text).toBe(201);
    expect(await alertRows(w.ta, day)).toEqual([{ day, id: inventoryAlertJobId(w.ta, day) }]);
    expect(await alertRows(w.tb)).toEqual([]);
  });

  it('arms a stock outflow covered by a minimum level', async () => {
    const day = nextInventoryAlertDay(Date.now());
    await insertLevel(w.p1);
    const reply = await w.post(
      'tech',
      `/inventory/appointments/${w.apptA1}/consumption`,
      {
        warehouseId: w.whA,
        lines: [{ productId: w.p1, enteredUnit: 'ml', enteredQuantity: '1', lotCode: 'L1' }],
      },
      uuidv7(),
    );
    expect(reply.status, reply.text).toBe(201);
    expect(await alertRows(w.ta, day)).toEqual([{ day, id: inventoryAlertJobId(w.ta, day) }]);
    expect(await alertRows(w.tb)).toEqual([]);
  });

  it('arms both shortage and no-default-warehouse auto-deduction paths', async () => {
    const at = Date.now();
    const day = nextInventoryAlertDay(at);
    await setupAutoDeduct(at);
    expect(await deduct(w.apptA1, at)).toBe('done');
    expect(await deduct(w.apptA2, at)).toBe('done');
    expect(await deduct(w.apptB, at)).toBe('done');
    const issues = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{ reason: string }>(sql`
        SELECT reason_code AS reason FROM stock_pending_issues ORDER BY reason_code`);
      return rows;
    });
    expect(issues.map((issue) => issue.reason)).toContain('insufficient_stock');
    expect(issues.map((issue) => issue.reason)).toContain('no_default_warehouse');
    expect(await alertRows(w.ta, day)).toEqual([{ day, id: inventoryAlertJobId(w.ta, day) }]);
    expect(await alertRows(w.tb)).toEqual([]);
  });
});
