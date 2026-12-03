// S8-12b: real ledger/RLS tests; every case starts with a fresh consumption world.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { inventoryAutoDeductSubscription } from '../../src/modules/inventory/auto-deduct.consumer.js';
import {
  autoDeduct,
  autoDeductWithRetry,
} from '../../src/modules/inventory/auto-deduct.repository.js';
import { openDatabase, withTenant } from '../../src/platform/db/index.js';
import { WORKER_SUBSCRIPTIONS } from '../../src/platform/queue/worker.module.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { config } from '../support/session-http.js';
import { consumptionWorld } from './consumption.fixture.js';

let w: Awaited<ReturnType<typeof consumptionWorld>>;
const enabledAt = '2026-01-01T00:00:00Z';
const completedAt = '2026-01-02T00:00:00Z';
const rows = async <T extends Record<string, unknown>>(query: SQL, tenantId = w.ta) =>
  (await withTenant(tenantId, (tx) => tx.execute<T>(query))).rows;
const run = (id: string, tenantId = w.ta) =>
  autoDeductWithRetry((fn) => withTenant(tenantId, fn), id);
const event = (appointmentId: string) => ({
  eventId: uuidv7(),
  tenantId: w.ta,
  // The inventory consumer must resolve branch/service from the DB, not trust these ids.
  data: { appointmentId, customerId: uuidv7(), serviceId: uuidv7(), branchId: uuidv7() },
});
const settings = (tenantId = w.ta, at = enabledAt, on = true) =>
  asOwnerTenant(tenantId, (client) =>
    client.query(
      `INSERT INTO inventory_settings (tenant_id, auto_deduct_enabled, auto_deduct_enabled_at, updated_by)
     VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id) DO UPDATE
     SET auto_deduct_enabled = $2, auto_deduct_enabled_at = $3`,
      [
        tenantId,
        on,
        at,
        tenantId === w.tc
          ? w.actors.ownerC.userId
          : tenantId === w.tb
            ? w.actors.ownerB.userId
            : w.actors.owner.userId,
      ],
    ),
  );
const setDefault = async (warehouseId: string) => {
  const version = await withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ version: number }>(
      sql`SELECT version FROM warehouses WHERE id = ${warehouseId}::uuid`,
    );
    return rows[0]!.version;
  });
  return w.post('owner', `/inventory/warehouses/${warehouseId}/default`, {
    expectedVersion: version,
  });
};
const complete = (id: string, at = completedAt, tenantId = w.ta) =>
  asOwnerTenant(tenantId, async (client) => {
    await client.query("UPDATE appointments SET status = 'completed' WHERE id = $1", [id]);
    await client.query(
      `INSERT INTO appointment_status_history
       (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
       VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4)`,
      [uuidv7(), tenantId, id, at],
    );
  });
async function counts(tenantId = w.ta) {
  return (
    await rows(
      sql`SELECT
    (SELECT count(*)::int FROM stock_auto_deduction_claims) AS claims,
    (SELECT count(*)::int FROM stock_documents WHERE source = 'auto_deduct') AS documents,
    (SELECT count(*)::int FROM stock_movements WHERE source = 'auto_deduct') AS movements,
    (SELECT count(*)::int FROM stock_pending_issues) AS issues,
    (SELECT count(*)::int FROM audit_logs WHERE action = 'inventory.auto_deducted') AS audits`,
      tenantId,
    )
  )[0]!;
}
const empty = { claims: 0, documents: 0, movements: 0, issues: 0, audits: 0 };
const documents = (id: string) =>
  rows(sql`SELECT id::text, source, actor_kind, created_by
  FROM stock_documents WHERE appointment_id = ${id}::uuid AND source = 'auto_deduct'`);
const movements = (id: string) =>
  rows(sql`SELECT m.product_id::text AS "productId",
  m.lot_code AS "lotCode", m.quantity::text, m.appointment_id::text AS "appointmentId", m.created_by
  FROM stock_movements m JOIN products p ON p.tenant_id = m.tenant_id AND p.id = m.product_id
  WHERE m.appointment_id = ${id}::uuid AND m.source = 'auto_deduct' ORDER BY p.code, m.lot_code`);
const issues = (id: string) =>
  rows(sql`SELECT i.product_id::text AS "productId",
  i.shortage_quantity::text AS shortage, i.reason_code AS reason, i.warehouse_id::text AS "warehouseId",
  i.source_document_id::text AS "documentId" FROM stock_pending_issues i
  JOIN products p ON p.tenant_id = i.tenant_id AND p.id = i.product_id
  WHERE i.appointment_id = ${id}::uuid ORDER BY p.code`);
const audits = (id: string) =>
  rows(sql`SELECT actor_kind, actor_id, object_type, a.after,
  o.event_type AS "eventType" FROM audit_logs a JOIN outbox_events o
  ON o.tenant_id = a.tenant_id AND o.id = a.outbox_event_id
  WHERE a.action = 'inventory.auto_deducted' AND a.object_id = ${id}::uuid`);

beforeEach(async () => {
  openDatabase(undefined, config.database, config.platformDatabase);
  w = await consumptionWorld();
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await w?.close();
});

describe('inventory auto-deduction', () => {
  it('skips missing settings without claiming or writing anything', async () => {
    await complete(w.apptA1);
    expect(await run(w.apptA1)).toBe('skipped');
    expect(await counts()).toEqual(empty);
  });

  it('claims a completed appointment without deductions when the plan has no inventory', async () => {
    const id = uuidv7();
    const service = uuidv7();
    const customer = uuidv7();
    await asOwnerTenant(w.tc, async (client) => {
      const { rows: branches } = await client.query<{ id: string }>(
        'SELECT id FROM branches ORDER BY name LIMIT 1',
      );
      const branch = branches[0]!.id;
      await client.query(
        `INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
        VALUES ($1, $2, 'No inventory', 30, 0)`,
        [service, w.tc],
      );
      await client.query(
        `INSERT INTO branch_services (tenant_id, branch_id, service_id)
        VALUES ($1, $2, $3)`,
        [w.tc, branch, service],
      );
      await client.query(
        `INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES ($1, $2, $3)`,
        [w.tc, branch, w.actors.ownerC.userId],
      );
      await client.query(
        `INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name)
        VALUES ($1, $2, $3, 'manual', 'No inventory')`,
        [customer, w.tc, branch],
      );
      await client.query(
        `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
        performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, '2026-01-02T01:00:00Z', '2026-01-02T01:30:00Z',
          '2026-01-02T01:30:00Z', 'in_progress', 'staff', $6)`,
        [id, w.tc, customer, branch, service, w.actors.ownerC.userId],
      );
    });
    await settings(w.tc);
    await complete(id, completedAt, w.tc);
    expect(await run(id, w.tc)).toBe('skipped');
    expect(await counts(w.tc)).toEqual({ ...empty, claims: 1 });
  });

  it.each(['off', 'before', 'no_history', 'not_completed'] as const)(
    'skips %s appointments before claiming',
    async (reason) => {
      await settings(w.ta, enabledAt, reason !== 'off');
      if (reason !== 'not_completed' && reason !== 'no_history')
        await complete(w.apptA1, reason === 'before' ? '2025-12-31T23:59:59Z' : completedAt);
      const id = reason === 'no_history' ? w.apptCompleted : w.apptA1;
      expect(await run(id)).toBe('skipped');
      expect(await counts()).toEqual(empty);
    },
  );

  it('deducts by FEFO once, persists system audit, then records the next appointment shortage', async () => {
    await settings();
    await complete(w.apptA1, enabledAt); // The boundary is inclusive.
    await complete(w.apptA2);
    const before = await w.snapshot(w.apptA1);
    await inventoryAutoDeductSubscription.handle(event(w.apptA1));
    const [doc] = await documents(w.apptA1);
    expect(doc).toMatchObject({ source: 'auto_deduct', actor_kind: 'system', created_by: null });
    expect(await movements(w.apptA1)).toEqual([
      {
        productId: w.p1,
        lotCode: 'L1',
        quantity: '-5.000',
        appointmentId: w.apptA1,
        created_by: null,
      },
      {
        productId: w.p1,
        lotCode: 'L2',
        quantity: '-5.000',
        appointmentId: w.apptA1,
        created_by: null,
      },
      {
        productId: w.p2,
        lotCode: '',
        quantity: '-1.000',
        appointmentId: w.apptA1,
        created_by: null,
      },
    ]);
    expect(await audits(w.apptA1)).toEqual([
      {
        actor_kind: 'system',
        actor_id: null,
        object_type: 'appointment',
        eventType: 'audit.inventory.auto_deducted',
        after: {
          appointmentId: w.apptA1,
          documentId: doc!.id,
          reasonCode: null,
          lineCount: 2,
          deductedCount: 2,
          pendingCount: 0,
        },
      },
    ]);
    const worker = WORKER_SUBSCRIPTIONS.find(({ type }) => type === 'appointment.completed')!;
    await worker.handle(event(w.apptA1));
    expect(await counts()).toEqual({ claims: 1, documents: 1, movements: 3, issues: 0, audits: 1 });
    expect(await w.snapshot(w.apptA1)).toEqual({ ...before, outbox: before.outbox + 2 });
    expect(await run(w.apptA2)).toBe('done');
    const [second] = await documents(w.apptA2);
    expect(await movements(w.apptA2)).toEqual([
      {
        productId: w.p1,
        lotCode: 'L2',
        quantity: '-3.000',
        appointmentId: w.apptA2,
        created_by: null,
      },
      {
        productId: w.p2,
        lotCode: '',
        quantity: '-1.000',
        appointmentId: w.apptA2,
        created_by: null,
      },
    ]);
    expect(await issues(w.apptA2)).toEqual([
      {
        productId: w.p1,
        shortage: '7.000',
        reason: 'insufficient_stock',
        warehouseId: w.whA,
        documentId: second!.id,
      },
    ]);
    expect(await audits(w.apptA2)).toMatchObject([
      {
        after: { lineCount: 2, deductedCount: 1, pendingCount: 1 },
      },
    ]);
    expect((await w.snapshot(w.apptA2)).status).toBe('completed');
  });

  it('creates only pending issues when the DB branch has no default warehouse', async () => {
    await settings();
    await complete(w.apptB);
    await inventoryAutoDeductSubscription.handle(event(w.apptB));
    expect(await documents(w.apptB)).toEqual([]);
    expect(await issues(w.apptB)).toEqual([
      {
        productId: w.p1,
        shortage: '10.000',
        reason: 'no_default_warehouse',
        warehouseId: null,
        documentId: null,
      },
      {
        productId: w.p2,
        shortage: '1.000',
        reason: 'no_default_warehouse',
        warehouseId: null,
        documentId: null,
      },
    ]);
    expect(await audits(w.apptB)).toMatchObject([
      {
        after: {
          appointmentId: w.apptB,
          documentId: null,
          reasonCode: 'no_default_warehouse',
          lineCount: 2,
          deductedCount: 0,
          pendingCount: 2,
        },
      },
    ]);
    expect(await run(w.apptB)).toBe('claimed_elsewhere');
    expect(await counts()).toEqual({ claims: 1, documents: 0, movements: 0, issues: 2, audits: 1 });
  });

  it('never consumes an expired lot', async () => {
    const receipt = await w.post(
      'owner',
      '/inventory/documents',
      {
        kind: 'receipt',
        warehouseId: w.whA,
        lines: [
          {
            productId: w.p1,
            enteredUnit: 'ml',
            enteredQuantity: '100',
            lotCode: 'EXPIRED',
            expiryDate: '2000-01-01',
          },
        ],
      },
      uuidv7(),
    );
    expect(receipt.status, receipt.text).toBe(201);
    await settings();
    await complete(w.apptA1);
    expect(await run(w.apptA1)).toBe('done');
    expect((await movements(w.apptA1)).map((line) => line.lotCode)).not.toContain('EXPIRED');
    expect(
      await rows(sql`SELECT quantity::text FROM stock_balances
      WHERE warehouse_id = ${w.whA}::uuid AND product_id = ${w.p1}::uuid AND lot_code = 'EXPIRED'`),
    ).toEqual([{ quantity: '100.000' }]);
  });

  it('claims a service with no norms once and audits zero counts', async () => {
    const reply = await w.call('owner', 'PUT', `/inventory/services/${w.service}/norms`, {
      expectedVersion: 1,
      lines: [],
    });
    expect(reply.status, reply.text).toBe(200);
    await settings();
    await complete(w.apptA1);
    expect(await run(w.apptA1)).toBe('done');
    expect(await run(w.apptA1)).toBe('claimed_elsewhere');
    expect(await counts()).toEqual({ claims: 1, documents: 0, movements: 0, issues: 0, audits: 1 });
    expect(await audits(w.apptA1)).toMatchObject([
      {
        after: {
          appointmentId: w.apptA1,
          documentId: null,
          reasonCode: null,
          lineCount: 0,
          deductedCount: 0,
          pendingCount: 0,
        },
      },
    ]);
  });

  it('writes a zero-line document when all norm stock is missing', async () => {
    const reply = await setDefault(w.whB);
    expect(reply.status, reply.text).toBe(200);
    const dispose = await w.post(
      'owner',
      '/inventory/documents',
      {
        kind: 'disposal',
        warehouseId: w.whB,
        lines: [{ productId: w.p1, enteredUnit: 'ml', enteredQuantity: '5', lotCode: 'LB' }],
      },
      uuidv7(),
    );
    expect(dispose.status, dispose.text).toBe(201);
    await settings();
    await complete(w.apptB);
    expect(await run(w.apptB)).toBe('done');
    expect(await counts()).toEqual({ claims: 1, documents: 1, movements: 0, issues: 2, audits: 1 });
    const [doc] = await documents(w.apptB);
    expect(await issues(w.apptB)).toMatchObject([
      { reason: 'insufficient_stock', warehouseId: w.whB, documentId: doc!.id },
      { reason: 'insufficient_stock', warehouseId: w.whB, documentId: doc!.id },
    ]);
  });

  it.each([false, true])(
    'waits on an uncommitted claim (rollback=%s) across a default warehouse change',
    async (rollback) => {
      await settings();
      await complete(w.apptB);
      let entered!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const injected = new Error('ROLLBACK_CLAIM');
      const first = withTenant(w.ta, async (tx) => {
        const result = await autoDeduct(tx, w.apptB);
        entered();
        await gate;
        if (rollback) throw injected;
        return result;
      });
      const firstOutcome = first.catch((error: unknown) => error);
      // A failure before ready must fail the test immediately, rather than hang on the gate.
      await Promise.race([ready, first]);
      let second: ReturnType<typeof run> | undefined;
      try {
        const reply = await setDefault(w.whB);
        expect(reply.status, reply.text).toBe(200);
        let reportPid!: (pid: number) => void;
        const pidReady = new Promise<number>((resolve) => {
          reportPid = resolve;
        });
        second = withTenant(w.ta, async (tx) => {
          const pid = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          reportPid(pid.rows[0]!.pid);
          return autoDeduct(tx, w.apptB);
        });
        const pid = await Promise.race([
          pidReady,
          second.then(() => {
            throw new Error('CLAIM_DID_NOT_WAIT');
          }),
        ]);
        await expect
          .poll(
            async () =>
              asOwnerTenant(w.ta, async (client) => {
                const result = await client.query<{ blocked: number }>(
                  'SELECT cardinality(pg_blocking_pids($1))::int AS blocked',
                  [pid],
                );
                return result.rows[0]!.blocked;
              }),
            { timeout: 5_000 },
          )
          .toBe(1);
      } finally {
        release();
        await firstOutcome;
        // Drain the second transaction even if a race assertion fails.
        await second;
      }
      expect(await firstOutcome).toBe(rollback ? injected : 'done');
      expect(await second).toBe(rollback ? 'done' : 'claimed_elsewhere');
      expect(await counts()).toEqual({
        claims: 1,
        documents: rollback ? 1 : 0,
        movements: rollback ? 1 : 0,
        issues: 2,
        audits: 1,
      });
      expect((await issues(w.apptB)).map((issue) => issue.reason)).toEqual([
        rollback ? 'insufficient_stock' : 'no_default_warehouse',
        rollback ? 'insufficient_stock' : 'no_default_warehouse',
      ]);
    },
  );

  it('allows manual consumption after auto-deduction without touching appointment state', async () => {
    await settings();
    await complete(w.apptA1);
    const before = await w.snapshot(w.apptA1);
    expect(await run(w.apptA1)).toBe('done');
    const reply = await w.post(
      'tech',
      `/inventory/appointments/${w.apptA1}/consumption`,
      {
        warehouseId: w.whA,
        lines: [{ productId: w.p2, enteredUnit: 'ea', enteredQuantity: '1' }],
      },
      uuidv7(),
    );
    expect(reply.status, reply.text).toBe(201);
    expect(await counts()).toEqual({ claims: 1, documents: 1, movements: 3, issues: 0, audits: 1 });
    expect(await w.snapshot(w.apptA1)).toEqual({ ...before, outbox: before.outbox + 3 });
  });

  it('cannot claim or see an appointment of another tenant', async () => {
    await settings();
    await settings(w.tb);
    await complete(w.apptA1);
    expect(await run(w.apptA1, w.tb)).toBe('skipped');
    expect(await counts(w.tb)).toEqual(empty);
    expect(await rows(sql`SELECT id FROM stock_documents`, w.tb)).toEqual([]);
    expect(await run(w.apptA1)).toBe('done');
    expect(await counts(w.tb)).toEqual(empty);
  });

  it('rolls back the claim, ledger, balances, pending issues and outbox when audit fails', async () => {
    await settings();
    await complete(w.apptA1);
    await complete(w.apptA2);
    expect(await run(w.apptA1)).toBe('done');
    const before = await w.snapshot(w.apptA2);
    const beforeCounts = await counts();
    const readBalances = () =>
      rows(sql`SELECT p.code, b.lot_code, b.quantity::text
      FROM stock_balances b JOIN products p ON p.tenant_id = b.tenant_id AND p.id = b.product_id
      ORDER BY p.code, b.warehouse_id, b.lot_code`);
    const beforeBalances = await readBalances();
    const error = new Error('AUDIT_FAILED');
    vi.spyOn(AuditWriter.prototype, 'record').mockRejectedValueOnce(error);
    await expect(run(w.apptA2)).rejects.toBe(error);
    expect(await counts()).toEqual(beforeCounts);
    expect(await readBalances()).toEqual(beforeBalances);
    expect(await w.snapshot(w.apptA2)).toEqual(before);
    expect(await run(w.apptA2)).toBe('done');
  });
});
