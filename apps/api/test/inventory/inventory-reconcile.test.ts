// S8-12c: durable hourly catch-up, using real tenant transactions and outbox rows.
import { createLogger } from '@spamkt/logger';
import {
  campaignTickSlot,
  campaignTickSlotStart,
  inventorySettingsSchema,
  nextCampaignTickSlot,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { inventoryAutoDeductSubscription } from '../../src/modules/inventory/auto-deduct.consumer.js';
import { createInventoryReconcileHandlers } from '../../src/modules/inventory/inventory-reconcile.job.js';
import { inventoryReconcileJobId } from '../../src/modules/inventory/inventory-reconcile.schedule.js';
import { openDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { config, json } from '../support/session-http.js';
import { consumptionWorld } from './consumption.fixture.js';

const HOUR = 3_600_000;
let w: Awaited<ReturnType<typeof consumptionWorld>>;
let at: number;
const iso = (ms: number) => new Date(ms).toISOString();
const next = () => nextCampaignTickSlot(campaignTickSlot(at));
const settings = (on = true, mark = at - 2 * HOUR, tenantId = w.ta) =>
  asOwnerTenant(tenantId, (client) =>
    client.query(
      `INSERT INTO inventory_settings (tenant_id, auto_deduct_enabled, auto_deduct_enabled_at, updated_by)
       VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id) DO UPDATE
       SET auto_deduct_enabled = $2, auto_deduct_enabled_at = $3`,
      [tenantId, on, iso(mark), tenantId === w.tc ? w.actors.ownerC.userId : w.actors.owner.userId],
    ),
  );
const complete = (id = w.apptA1, time = at - HOUR) =>
  asOwnerTenant(w.ta, async (client) => {
    await client.query("UPDATE appointments SET status = 'completed' WHERE id = $1", [id]);
    await client.query(
      `INSERT INTO appointment_status_history
       (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
       VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4)`,
      [uuidv7(), w.ta, id, iso(time)],
    );
  });
const jobs = (tenantId = w.ta) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string; slot: string }>(sql`
      SELECT id::text, payload->'data'->>'slot' AS slot FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->>'type' = 'inventory.reconcile'
      ORDER BY payload->'data'->>'slot'`);
    return rows;
  });
const counts = (tenantId = w.ta) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute(sql`SELECT
      (SELECT count(*)::int FROM stock_auto_deduction_claims) AS claims,
      (SELECT count(*)::int FROM stock_documents WHERE source = 'auto_deduct') AS documents`);
    return rows[0];
  });
const ledgerCounts = (tenantId = w.ta) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute(sql`SELECT
      (SELECT count(*)::int FROM stock_movements WHERE source = 'auto_deduct') AS movements,
      (SELECT count(*)::int FROM stock_pending_issues) AS pending`);
    return rows[0];
  });
const autoDeductAudits = (tenantId = w.ta) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM audit_logs WHERE action = 'inventory.auto_deducted'`);
    return rows[0]!.count;
  });
const setInventoryPlan = async (tenantId: string, enabled: boolean) => {
  const { rows } = await withTenant(enabled ? w.tb : w.tc, (tx) =>
    tx.execute<{ planId: string }>(sql`SELECT plan_id::text AS "planId" FROM subscriptions`),
  );
  await asOwnerTenant(tenantId, (client) =>
    client.query('UPDATE subscriptions SET plan_id = $1 WHERE tenant_id = $2', [
      rows[0]!.planId,
      tenantId,
    ]),
  );
};
class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
const jobContext = (tenantId: string) => ({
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
const run = (slot = campaignTickSlot(at), tenantId = w.ta, logger = createLogger('silent')) => {
  const runner = createInventoryReconcileHandlers({ now: () => at, logger })[
    'inventory.reconcile'
  ]![1] as JobRunner;
  return runner.run({ slot }, jobContext(tenantId));
};
const consume = (id = w.apptA1) =>
  inventoryAutoDeductSubscription.handle({
    eventId: uuidv7(),
    tenantId: w.ta,
    data: { appointmentId: id, customerId: w.c1, serviceId: w.service, branchId: w.branchA },
  });
beforeEach(async () => {
  openDatabase(undefined, config.database, config.platformDatabase);
  w = await consumptionWorld();
  at = Date.now();
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await w?.close();
});

describe('per-tenant inventory reconciliation', () => {
  it('registers the maintenance runner and derives a tenant/slot UUID independent of case', () => {
    const slot = campaignTickSlot(at);
    expect(inventoryReconcileJobId(w.ta.toUpperCase(), slot)).toBe(
      uuidv5(`${w.ta.toLowerCase()}/inventory-reconcile/${slot}`, uuidv5.URL),
    );
    expect(inventoryReconcileJobId(w.tb, slot)).not.toBe(inventoryReconcileJobId(w.ta, slot));
    expect(WORKER_REGISTRATIONS.find((r) => r.queue === 'maintenance')?.handlers).toHaveProperty([
      'inventory.reconcile',
    ]);
  });

  it('arms current and next slots on enable, with no new jobs on an unchanged PUT', async () => {
    const t0 = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(t0);
    const body = {
      expectedVersion: 0,
      autoDeductEnabled: true,
      expiryAlertDays: 30,
      requireSecondApprover: false,
    };
    const first = await w.call('owner', 'PUT', '/inventory/settings', body);
    expect(first.status, first.text).toBe(200);
    const armed = await jobs();
    expect(armed).toEqual(
      [campaignTickSlot(t0), nextCampaignTickSlot(campaignTickSlot(t0))].map((slot) => ({
        slot,
        id: inventoryReconcileJobId(w.ta, slot),
      })),
    );
    const again = await w.call('owner', 'PUT', '/inventory/settings', {
      ...body,
      expectedVersion: inventorySettingsSchema.parse(json(first.text)).version,
    });
    expect(again.status, again.text).toBe(200);
    expect(await jobs()).toEqual(armed);
  });

  it('catches a missed completion, schedules the next hour and leaves tenant B untouched', async () => {
    await settings();
    await complete();
    await run();
    expect(await counts()).toEqual({ claims: 1, documents: 1 });
    expect(await jobs()).toContainEqual({
      slot: next(),
      id: inventoryReconcileJobId(w.ta, next()),
    });
    await run();
    expect(await counts()).toEqual({ claims: 1, documents: 1 });
    expect(await jobs(w.tb)).toEqual([]);
    expect(await counts(w.tb)).toEqual({ claims: 0, documents: 0 });
  });

  it('does not backfill a completion claimed while the inventory plan was lapsed', async () => {
    await settings(true, at - 2 * HOUR);
    await setInventoryPlan(w.ta, false);
    await complete(w.apptA1, at - HOUR);
    await consume();
    await consume();
    expect(await counts()).toEqual({ claims: 1, documents: 0 });
    expect(await ledgerCounts()).toEqual({ movements: 0, pending: 0 });
    expect(await autoDeductAudits()).toBe(0);
    await setInventoryPlan(w.ta, true);

    await run();

    expect(await counts()).toEqual({ claims: 1, documents: 0 });
    expect(await ledgerCounts()).toEqual({ movements: 0, pending: 0 });
    expect(await autoDeductAudits()).toBe(0);
  });

  it('re-arms the chain without scanning while the inventory plan is lapsed', async () => {
    await settings(true, at - 2 * HOUR);
    await setInventoryPlan(w.ta, false);
    await complete(w.apptA1, at - HOUR);

    await run();

    expect(await jobs()).toContainEqual({
      slot: next(),
      id: inventoryReconcileJobId(w.ta, next()),
    });
    // A scan would send this eligible completion to autoDeduct, which would claim it while
    // inventory is unavailable. The plan gate must prevent that scan and leave it untouched.
    expect(await counts()).toEqual({ claims: 0, documents: 0 });
  });

  it.each(['missing', 'disabled', 'before_mark'] as const)(
    'does not claim a %s completion while the inventory plan is lapsed',
    async (state) => {
      if (state !== 'missing') await settings(state !== 'disabled');
      await setInventoryPlan(w.ta, false);
      await complete(w.apptA1, state === 'before_mark' ? at - 3 * HOUR : at - HOUR);

      await consume();

      expect(await counts()).toEqual({ claims: 0, documents: 0 });
      expect(await ledgerCounts()).toEqual({ movements: 0, pending: 0 });
      expect(await autoDeductAudits()).toBe(0);
    },
  );

  it.each([
    ['before enable mark', 3, 2, 0],
    ['49 hours old', 49, 72, 0],
    ['47 hours old', 47, 72, 1],
    ['at the 48-hour boundary', 48, 72, 1],
    ['at the enable mark', 2, 2, 1],
  ] as const)(
    '%s: claims and deducts only eligible completions',
    async (_name, age, markAge, expected) => {
      await settings(true, at - markAge * HOUR);
      await complete(w.apptA1, at - age * HOUR);
      await run();
      expect(await counts()).toEqual({ claims: expected, documents: expected });
    },
  );

  it.each(['missing', 'disabled'] as const)('ends the chain when %s', async (state) => {
    if (state === 'disabled') await settings(false);
    await complete();
    await run();
    expect(await counts()).toEqual({ claims: 0, documents: 0 });
    expect(await jobs()).toEqual([]);
  });

  it('delays a future slot until its start', async () => {
    const result = run(next());
    await expect(result).rejects.toBeInstanceOf(Delayed);
    await expect(result).rejects.toMatchObject({ ms: campaignTickSlotStart(next()) - at });
    expect(await jobs()).toEqual([]);
  });

  it('jumps from a late slot to the next current hour', async () => {
    await settings();
    const late = campaignTickSlot(at - 3 * HOUR);
    await run(late);
    expect(await jobs()).toEqual([{ slot: next(), id: inventoryReconcileJobId(w.ta, next()) }]);
  });

  it('uses the runner clock when completed deductions re-arm the chain', async () => {
    await settings();
    await complete();
    at += 3 * HOUR;

    await run();

    expect(await counts()).toEqual({ claims: 1, documents: 1 });
    expect(await jobs()).toEqual([{ slot: next(), id: inventoryReconcileJobId(w.ta, next()) }]);
  });

  it('keeps the re-arm committed when the candidate scan fails', async () => {
    await settings();
    await complete(w.apptA1, at - HOUR);
    let calls = 0;
    const runner = createInventoryReconcileHandlers({
      now: () => (++calls <= 2 ? at : Number.NaN),
    })['inventory.reconcile']![1] as JobRunner;

    await expect(runner.run({ slot: campaignTickSlot(at) }, jobContext(w.ta))).rejects.toThrow();

    expect(await jobs()).toContainEqual({
      slot: next(),
      id: inventoryReconcileJobId(w.ta, next()),
    });
    expect(await counts()).toEqual({ claims: 0, documents: 0 });
  });

  it.each(['with_norms', 'no_norms', 'no_default'] as const)(
    'consumer re-arms after %s and reconcile stays idempotent',
    async (path) => {
      await settings();
      if (path === 'no_norms') {
        const reply = await w.call('owner', 'PUT', `/inventory/services/${w.service}/norms`, {
          expectedVersion: 1,
          lines: [],
        });
        expect(reply.status, reply.text).toBe(200);
      }
      const id = path === 'no_default' ? w.apptB : w.apptA1;
      await complete(id);
      vi.spyOn(Date, 'now').mockReturnValue(at);
      await consume(id);
      expect(await jobs()).toContainEqual({
        slot: next(),
        id: inventoryReconcileJobId(w.ta, next()),
      });
      await run();
      expect(await counts()).toEqual({ claims: 1, documents: path === 'with_norms' ? 1 : 0 });
    },
  );

  it('commits the next hour before processing, continues on a failure and retries it next run', async () => {
    await settings();
    await complete(w.apptA1, at - 2 * HOUR);
    await complete(w.apptA2, at - HOUR);
    const lines: string[] = [];
    const logger = createLogger('warn', {
      write: (line) => {
        lines.push(String(line));
      },
    });
    let scheduledBeforeDeduction = false;
    vi.spyOn(AuditWriter.prototype, 'record').mockImplementationOnce(async () => {
      scheduledBeforeDeduction = await asOwnerTenant(w.ta, async (client) => {
        const result = await client.query('SELECT 1 FROM outbox_events WHERE id = $1', [
          inventoryReconcileJobId(w.ta, next()),
        ]);
        return result.rowCount === 1;
      });
      throw new Error('PRIVATE_SQL_ERROR');
    });
    await run(campaignTickSlot(at), w.ta, logger);
    expect(scheduledBeforeDeduction).toBe(true);
    expect(await counts()).toEqual({ claims: 1, documents: 1 });
    expect(lines.join('')).toContain('INVENTORY_RECONCILE_FAILED');
    for (const secret of ['PRIVATE_SQL_ERROR', w.apptA1, w.customerCanary])
      expect(lines.join('')).not.toContain(secret);
    await run();
    expect(await counts()).toEqual({ claims: 2, documents: 2 });
  });
});
