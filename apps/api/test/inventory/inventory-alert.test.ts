import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as alerts from '../../src/modules/inventory/inventory-alerts.repository.js';
import { createInventoryAlertHandlers } from '../../src/modules/inventory/inventory-alert.job.js';
import { inventoryAlertJobId } from '../../src/modules/inventory/inventory-alert.schedule.js';
import { openDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { config } from '../support/session-http.js';
import { consumptionWorld } from './consumption.fixture.js';

const DAY = '2027-06-10';
const START = Date.parse(`${DAY}T01:00:00Z`);
let w: Awaited<ReturnType<typeof consumptionWorld>>;
let at: number;

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}

const jobContext = (tenantId = w.ta) => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(tenantId, fn),
  delay: async (ms: number): Promise<never> => {
    throw new Delayed(ms);
  },
  rateLimit: async (): Promise<never> => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
const run = (day = DAY, tenantId = w.ta) => {
  const runner = createInventoryAlertHandlers({ now: () => at })[
    'inventory.alert'
  ]![1] as JobRunner;
  return runner.run({ day }, jobContext(tenantId));
};
const seedLowStock = (tenantId = w.ta) =>
  withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO stock_min_levels
      (tenant_id, warehouse_id, product_id, min_quantity, updated_by)
      VALUES (current_setting('app.tenant_id')::uuid, ${w.whA}::uuid, ${w.p1}::uuid,
        999, ${w.actors.owner.userId}::uuid)`),
  );
const alertJobs = (tenantId = w.ta) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string; day: string }>(sql`
      SELECT id::text, payload->'data'->>'day' AS day FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'inventory.alert'
      ORDER BY payload->'data'->>'day'`);
    return rows;
  });
const notifications = (tenantId = w.ta) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      userId: string;
      kind: string;
      conversationId: string | null;
      refId: string | null;
      dedupeKey: string;
    }>(sql`SELECT user_id::text AS "userId", kind, conversation_id::text AS "conversationId",
      ref_id::text AS "refId", dedupe_key AS "dedupeKey" FROM notifications ORDER BY user_id`);
    return rows;
  });
const pushNotifications = (tenantId = w.ta) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ notificationId: string }>(sql`
      SELECT payload->'data'->>'notificationId' AS "notificationId" FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'push.notify'`);
    return rows;
  });

beforeEach(async () => {
  openDatabase(undefined, config.database, config.platformDatabase);
  w = await consumptionWorld();
  at = START;
  vi.spyOn(Date, 'now').mockReturnValue(at);
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await w?.close();
});

describe('per-tenant daily inventory alert', () => {
  it('registers maintenance and derives tenant/day idempotency keys', () => {
    expect(
      WORKER_REGISTRATIONS.find((registration) => registration.queue === 'maintenance')?.handlers,
    ).toHaveProperty(['inventory.alert']);
    expect(inventoryAlertJobId(w.ta.toUpperCase(), DAY)).toBe(inventoryAlertJobId(w.ta, DAY));
    expect(inventoryAlertJobId(w.ta, DAY)).not.toBe(inventoryAlertJobId(w.tb, DAY));
    expect(inventoryAlertJobId(w.ta, DAY)).not.toBe(inventoryAlertJobId(w.ta, '2027-06-11'));
  });

  it('delays before 08:00 Vietnam time without sending or arming the next day', async () => {
    at = START - 1_000;
    const result = run();
    await expect(result).rejects.toBeInstanceOf(Delayed);
    await expect(result).rejects.toMatchObject({ ms: 1_000 });
    expect(await notifications()).toEqual([]);
    expect((await alertJobs()).some((job) => job.day === '2027-06-11')).toBe(false);
  });

  it('commits the next day before work and notifies eligible users with alert rows only', async () => {
    await seedLowStock();
    await run();
    expect(await alertJobs()).toContainEqual({
      day: '2027-06-11',
      id: inventoryAlertJobId(w.ta, '2027-06-11'),
    });
    const rows = await notifications();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          userId: w.actors.owner.userId,
          kind: 'inventory_alert',
          conversationId: null,
          refId: null,
          dedupeKey: `inventory_alert:${DAY}`,
        },
        {
          userId: w.actors.mgrA.userId,
          kind: 'inventory_alert',
          conversationId: null,
          refId: null,
          dedupeKey: `inventory_alert:${DAY}`,
        },
      ]),
    );
    expect(await pushNotifications()).toHaveLength(2);
    expect(await notifications(w.tb)).toEqual([]);
    expect(await notifications(w.tc)).toEqual([]);
    expect(await alertJobs(w.tb)).toEqual([]);
    expect(await alertJobs(w.tc)).toEqual([]);
  });

  it('deduplicates notification and push rows when delivered twice', async () => {
    await seedLowStock();
    await run();
    await run();
    expect(await notifications()).toHaveLength(2);
    expect(await pushNotifications()).toHaveLength(2);
  });

  it('keeps the re-arm committed when alert audience lookup fails', async () => {
    await seedLowStock();
    vi.spyOn(alerts, 'alertCountsForUser').mockRejectedValueOnce(new Error('INJECTED'));
    await expect(run()).rejects.toThrow('INJECTED');
    expect(await alertJobs()).toContainEqual({
      day: '2027-06-11',
      id: inventoryAlertJobId(w.ta, '2027-06-11'),
    });
    expect(await notifications()).toEqual([]);
  });

  it('does not notify when there are no alerts but still advances the chain', async () => {
    await run();
    expect(await notifications()).toEqual([]);
    expect(await alertJobs()).toContainEqual({
      day: '2027-06-11',
      id: inventoryAlertJobId(w.ta, '2027-06-11'),
    });
  });

  it('keeps the chain alive without notifying when the tenant plan does not include inventory', async () => {
    await run(DAY, w.tc);
    await run(DAY, w.tc);
    expect(await notifications(w.tc)).toEqual([]);
    expect(await pushNotifications(w.tc)).toEqual([]);
    expect(await alertJobs(w.tc)).toEqual([
      { day: '2027-06-11', id: inventoryAlertJobId(w.tc, '2027-06-11') },
    ]);
  });

  it('jumps past missed days without replaying them', async () => {
    at = Date.parse('2027-06-12T01:00:00Z');
    await seedLowStock();
    await run();
    expect(await alertJobs()).toContainEqual({
      day: '2027-06-13',
      id: inventoryAlertJobId(w.ta, '2027-06-13'),
    });
    expect(await notifications()).toHaveLength(2);
  });

  it('drops recipients without current inventory-manage alert coverage', async () => {
    await seedLowStock();
    await asOwnerTenant(w.ta, (client) =>
      client.query('DELETE FROM user_branch_roles WHERE user_id = $1', [w.actors.mgrA.userId]),
    );
    await run();
    expect((await notifications()).map((row) => row.userId)).toEqual([w.actors.owner.userId]);
    expect(await notifications()).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: w.actors.doctor.userId }),
        expect.objectContaining({ userId: w.actors.sale.userId }),
        expect.objectContaining({ userId: w.actors.tech.userId }),
        expect.objectContaining({ userId: w.actors.mgrB.userId }),
      ]),
    );
  });

  it('does not notify a user who is inactive at delivery time', async () => {
    await seedLowStock();
    await asOwnerTenant(w.ta, (client) =>
      client.query("UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = $1", [
        w.actors.mgrA.userId,
      ]),
    );
    await run();
    expect(await notifications()).toEqual([
      expect.objectContaining({ userId: w.actors.owner.userId }),
    ]);
  });
});
