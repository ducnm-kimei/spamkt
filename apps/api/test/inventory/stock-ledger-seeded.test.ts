// S8-10b: independent thousandths model; no movement/balance fixture writes.
import {
  purchaseOrderSchema,
  purchaseOrderReceiptSchema,
  stockDocumentSchema,
  supplierSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, expect, it } from 'vitest';
import { inventoryAutoDeductSubscription } from '../../src/modules/inventory/auto-deduct.consumer.js';
import { openDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, config } from '../support/session-http.js';
import { consumptionWorld, type ConsumptionActor } from './consumption.fixture.js';

let w: Awaited<ReturnType<typeof consumptionWorld>> | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const thousandths = (text: string) => {
  const negative = text.startsWith('-');
  const [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  if (!/^\d+$/.test(whole!) || !/^\d{0,3}$/.test(fraction)) throw new Error('INVALID_DECIMAL');
  return (negative ? -1n : 1n) * (BigInt(whole!) * 1000n + BigInt(fraction.padEnd(3, '0')));
};
const decimal = (n: bigint) => `${n / 1000n}.${(n % 1000n).toString().padStart(3, '0')}`;
const keyOf = (warehouse: string, product: string, lot = '') => `${warehouse}/${product}/${lot}`;
const families = [
  'receipt',
  'disposal',
  'stocktake',
  'transfer',
  'consumption',
  'reversal',
] as const;

it.each([0x810a, 0x810b])(
  'reconciles every step of bounded ledger history (seed %i)',
  async (seed) => {
    openDatabase(undefined, config.database, config.platformDatabase);
    const world = await consumptionWorld();
    w = world;
    const model = new Map<string, bigint>([
      [keyOf(world.whA, world.p1, 'L1'), 5000n],
      [keyOf(world.whA, world.p1, 'L2'), 8000n],
      [keyOf(world.whA, world.p1, 'L0'), 0n],
      [keyOf(world.whA, world.p2), 4000n],
      [keyOf(world.whA, world.p3, 'L3'), 2000n],
      [keyOf(world.whB, world.p1, 'LB'), 5000n],
    ]);
    // Receipt then disposal leaves L0's zero row; a zero stocktake of a new key creates no row.
    const projected = new Set(model.keys());
    const add = (warehouse: string, product: string, lot: string, delta: bigint) => {
      const key = keyOf(warehouse, product, lot);
      model.set(key, (model.get(key) ?? 0n) + delta);
      if (delta !== 0n) projected.add(key);
    };
    const snapshot = (tenant = world.ta) =>
      withTenant(
        tenant,
        async (tx) =>
          (
            await tx.execute(sql`SELECT
    (SELECT coalesce(jsonb_agg(d ORDER BY id), '[]') FROM stock_documents d) AS documents,
    (SELECT coalesce(jsonb_agg(m ORDER BY id), '[]') FROM stock_movements m) AS movements,
    (SELECT coalesce(jsonb_agg(b ORDER BY warehouse_id,product_id,lot_code), '[]') FROM stock_balances b) AS balances,
    (SELECT coalesce(jsonb_agg(l ORDER BY product_id,lot_code), '[]') FROM stock_lots l) AS lots,
    (SELECT coalesce(jsonb_agg(p ORDER BY id), '[]') FROM purchase_orders p) AS orders,
    (SELECT coalesce(jsonb_agg(l ORDER BY id), '[]') FROM purchase_order_lines l) AS lines,
    (SELECT coalesce(jsonb_agg(c ORDER BY appointment_id), '[]') FROM stock_auto_deduction_claims c) AS claims,
    (SELECT coalesce(jsonb_agg(i ORDER BY id), '[]') FROM stock_pending_issues i) AS issues,
    (SELECT count(*)::int FROM audit_logs) AS audits,
    (SELECT count(*)::int FROM outbox_events) AS outbox`)
          ).rows,
      );
    const foreign = await Promise.all([snapshot(world.tb), snapshot(world.tc)]);
    let appointment = await world.snapshot(world.apptA1);
    const secondAppointment = await world.snapshot(world.apptA2);
    let orderLine: string | undefined;
    let received = 0n;
    const check = async () => {
      const rows = await withTenant(
        world.ta,
        async (tx) =>
          (
            await tx.execute<{
              warehouse: string;
              product: string;
              lot: string;
              balance: string | null;
              ledger: string | null;
            }>(sql`WITH ledger AS (
      SELECT warehouse_id, product_id, lot_code, sum(quantity) AS quantity
      FROM stock_movements GROUP BY 1,2,3
    ), keys AS (
      SELECT warehouse_id,product_id,lot_code FROM stock_balances
      UNION SELECT warehouse_id,product_id,lot_code FROM ledger
    ) SELECT k.warehouse_id::text AS warehouse, k.product_id::text AS product, k.lot_code AS lot,
      b.quantity::text AS balance, l.quantity::text AS ledger FROM keys k
      LEFT JOIN stock_balances b USING (warehouse_id,product_id,lot_code)
      LEFT JOIN ledger l USING (warehouse_id,product_id,lot_code)`)
          ).rows,
      );
      const actual = new Map(rows.map((r) => [keyOf(r.warehouse, r.product, r.lot), r]));
      for (const key of new Set([...model.keys(), ...actual.keys()])) {
        const expected = model.get(key) ?? 0n;
        const row = actual.get(key);
        expect(expected >= 0n).toBe(true);
        expect(thousandths(row?.balance ?? '0')).toBe(expected);
        expect(thousandths(row?.ledger ?? '0')).toBe(expected);
        if (projected.has(key)) {
          expect(row).toBeDefined();
          expect(row?.balance).not.toBeNull();
          expect(row?.ledger).not.toBeNull();
        } else expect(row).toBeUndefined();
        if (!model.has(key)) throw new Error('UNEXPECTED_LEDGER_KEY');
      }
      const po = await withTenant(
        world.ta,
        async (tx) =>
          (
            await tx.execute<{
              id: string;
              received: string;
              ledger: string;
            }>(sql`SELECT l.id::text, l.received_quantity::text AS received,
      coalesce(sum(m.quantity),0)::text AS ledger FROM purchase_order_lines l
      LEFT JOIN stock_movements m ON m.purchase_order_line_id=l.id
      GROUP BY l.id`)
          ).rows,
      );
      expect(po).toHaveLength(orderLine ? 1 : 0);
      if (orderLine) {
        expect(po[0]!.id).toBe(orderLine);
        expect(thousandths(po[0]!.received)).toBe(received);
        expect(thousandths(po[0]!.ledger)).toBe(received);
      }
      const current = await world.snapshot(world.apptA1);
      expect({ ...current, outbox: 0 }).toEqual({ ...appointment, outbox: 0 });
      const currentSecond = await world.snapshot(world.apptA2);
      expect({ ...currentSecond, outbox: 0 }).toEqual({ ...secondAppointment, outbox: 0 });
      expect(await Promise.all([snapshot(world.tb), snapshot(world.tc)])).toEqual(foreign);
    };
    let index = -1;
    const executed = new Map<string, number>();
    const step = async <T>(operation: string, run: () => Promise<T>): Promise<T> => {
      index++;
      try {
        const result = await run();
        await check();
        executed.set(operation, (executed.get(operation) ?? 0) + 1);
        return result;
      } catch {
        throw new Error(`seed=0x${seed.toString(16)} index=${index} operation=${operation}`);
      }
    };
    const reject = (operation: string, run: () => ReturnType<typeof world.post>, code: string) =>
      step(operation, async () => {
        const before = await snapshot();
        expect(codeOf(await run())).toBe(code);
        expect(await snapshot()).toEqual(before);
      });
    type Delta = readonly [string, string, string, bigint];
    const post = async (
      operation: string,
      body: unknown,
      deltas: readonly Delta[],
      actor: ConsumptionActor = 'owner',
      path = '/inventory/documents',
    ) => {
      const key = uuidv7();
      const document = await step(operation, async () => {
        const reply = await world.post(actor, path, body, key);
        expect(reply.status).toBe(201);
        const doc = stockDocumentSchema.parse(JSON.parse(reply.text));
        for (const [wh, product, lot, delta] of deltas) add(wh, product, lot, delta);
        if (operation === 'transfer') {
          expect(doc.lines).toHaveLength(2);
          expect(doc.lines.reduce((sum, line) => sum + thousandths(line.quantity), 0n)).toBe(0n);
          expect(doc.lines.map((l) => l.warehouseId).sort()).toEqual(
            [world.whA, world.central].sort(),
          );
        }
        return doc;
      });
      await step(`${operation}-replay`, async () => {
        const before = await snapshot();
        const replay = await world.post(actor, path, body, key);
        expect(replay.status).toBe(200);
        expect(stockDocumentSchema.parse(JSON.parse(replay.text))).toEqual(document);
        expect(await snapshot()).toEqual(before);
      });
      return document;
    };
    await step('initial', async () => {
      expect(model.size).toBe(6);
      expect(secondAppointment.status).toBe('in_progress');
    });
    const supplier = await step('supplier', async () => {
      const reply = await world.post('owner', '/inventory/suppliers', { name: 'Seed supplier' });
      expect(reply.status).toBe(201);
      return supplierSchema.parse(JSON.parse(reply.text));
    });
    const order = await step('po-draft', async () => {
      const reply = await world.post('owner', '/inventory/purchase-orders', {
        warehouseId: world.whA,
        supplierId: supplier.id,
        lines: [{ productId: world.p3, enteredUnit: 'ea', enteredQuantity: '10' }],
      });
      expect(reply.status).toBe(201);
      const result = purchaseOrderSchema.parse(JSON.parse(reply.text));
      expect(result.status).toBe('draft');
      orderLine = result.lines[0]!.id;
      return result;
    });
    await step('po-approve', async () => {
      const reply = await world.post('owner', `/inventory/purchase-orders/${order.id}/approve`, {
        expectedVersion: order.version,
      });
      expect(reply.status).toBe(200);
      expect(purchaseOrderSchema.parse(JSON.parse(reply.text)).status).toBe('approved');
    });
    for (const amount of [4000n, 6000n]) {
      const body = {
        lines: [
          {
            lineId: orderLine!,
            enteredUnit: 'ea',
            enteredQuantity: decimal(amount),
            lotCode: 'PO',
          },
        ],
      };
      const key = uuidv7();
      const receipt = await step(
        amount === 4000n ? 'po-partial-receipt' : 'po-full-receipt',
        async () => {
          const reply = await world.post(
            'owner',
            `/inventory/purchase-orders/${order.id}/receipts`,
            body,
            key,
          );
          expect(reply.status).toBe(201);
          const result = purchaseOrderReceiptSchema.parse(JSON.parse(reply.text));
          received += amount;
          add(world.whA, world.p3, 'PO', amount);
          expect(result.order.status).toBe(
            received === 10000n ? 'completed' : 'partially_received',
          );
          expect(result.document.lines).toHaveLength(1);
          const links = await withTenant(
            world.ta,
            async (tx) =>
              (
                await tx.execute<{ line: string }>(sql`
        SELECT purchase_order_line_id::text AS line FROM stock_movements WHERE document_id=${result.document.id}::uuid`)
              ).rows,
          );
          expect(links).toEqual([{ line: orderLine }]);
          return result;
        },
      );
      await step('po-receipt-replay', async () => {
        const before = await snapshot();
        const reply = await world.post(
          'owner',
          `/inventory/purchase-orders/${order.id}/receipts`,
          body,
          key,
        );
        expect(reply.status).toBe(200);
        expect(purchaseOrderReceiptSchema.parse(JSON.parse(reply.text))).toEqual(receipt);
        expect(await snapshot()).toEqual(before);
      });
      if (amount === 4000n)
        await reject(
          'po-over-receipt',
          () =>
            world.post(
              'owner',
              `/inventory/purchase-orders/${order.id}/receipts`,
              {
                lines: [{ lineId: orderLine!, enteredUnit: 'ea', enteredQuantity: '6.001' }],
              },
              uuidv7(),
            ),
          '422 RECEIVE_EXCEEDS_ORDERED',
        );
    }
    const manual = await post(
      'manual-extra',
      {
        warehouseId: world.whA,
        lines: [{ productId: world.p2, enteredUnit: 'ea', enteredQuantity: '1' }],
      },
      [[world.whA, world.p2, '', -1000n]],
      'tech',
      `/inventory/appointments/${world.apptA1}/consumption`,
    );
    await step('completion-fixture', async () => {
      await withTenant(world.ta, async (tx) => {
        await tx.execute(sql`INSERT INTO inventory_settings (tenant_id,auto_deduct_enabled,auto_deduct_enabled_at,updated_by)
        VALUES (${world.ta}::uuid,true,'2026-01-01',${world.actors.owner.userId}::uuid)
        ON CONFLICT (tenant_id) DO UPDATE SET auto_deduct_enabled=true,auto_deduct_enabled_at='2026-01-01'`);
        await tx.execute(
          sql`UPDATE appointments SET status='completed' WHERE id=${world.apptA1}::uuid`,
        );
        await tx.execute(sql`INSERT INTO appointment_status_history
        (id,tenant_id,appointment_id,from_status,to_status,actor_kind)
        VALUES (${uuidv7()}::uuid,${world.ta}::uuid,${world.apptA1}::uuid,'in_progress','completed','system')`);
      });
      const next = await world.snapshot(world.apptA1);
      expect(next.version).toBe(appointment.version);
      appointment = next;
    });
    const event = {
      eventId: uuidv7(),
      tenantId: world.ta,
      data: {
        appointmentId: world.apptA1,
        customerId: world.c1,
        serviceId: world.service,
        branchId: world.branchA,
      },
    };
    await step('auto-deduct', async () => {
      await inventoryAutoDeductSubscription.handle(event);
      add(world.whA, world.p1, 'L1', -5000n);
      add(world.whA, world.p1, 'L2', -5000n);
      add(world.whA, world.p2, '', -1000n);
      const result = await withTenant(
        world.ta,
        async (tx) =>
          (
            await tx.execute<{ quantity: string }>(sql`
      SELECT sum(m.quantity)::text AS quantity FROM stock_movements m
      JOIN stock_documents d ON d.tenant_id=m.tenant_id AND d.id=m.document_id
      WHERE d.appointment_id=${world.apptA1}::uuid AND m.product_id=${world.p2}::uuid`)
          ).rows,
      );
      expect(result).toEqual([{ quantity: '-2.000' }]);
    });
    await step('completion-redelivery', async () => {
      const before = await snapshot();
      await inventoryAutoDeductSubscription.handle(event);
      expect(await snapshot()).toEqual(before);
    });
    await step('manual-reversal', async () => {
      const reply = await world.post('owner', `/inventory/documents/${manual.id}/reversal`, {});
      expect(reply.status).toBe(201);
      add(world.whA, world.p2, '', 1000n);
    });
    await reject(
      'second-reversal',
      () => world.post('owner', `/inventory/documents/${manual.id}/reversal`, {}),
      '409 ALREADY_REVERSED',
    );

    const line = (quantity: bigint) => ({
      productId: world.p3,
      enteredUnit: 'ea',
      enteredQuantity: decimal(quantity),
      lotCode: 'SEEDED',
    });
    await post(
      'random-stock',
      { kind: 'receipt', warehouseId: world.whA, lines: [line(100000n)] },
      [[world.whA, world.p3, 'SEEDED', 100000n]],
    );
    let state = seed;
    const random = (bound: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % bound;
    };
    const history = Array.from({ length: 24 }, (_, i) => families[i % families.length]!);
    for (let i = history.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [history[i], history[j]] = [history[j]!, history[i]!];
    }
    // A reversal depends on an earlier disposal. Reorder only those dependencies, retaining 24 writes.
    let available = 0;
    for (let i = 0; i < history.length; i++) {
      if (history[i] === 'disposal') available++;
      if (history[i] !== 'reversal') continue;
      if (available > 0) available--;
      else {
        const next = history.indexOf('disposal', i + 1);
        [history[i], history[next]] = [history[next]!, history[i]!];
        available++;
      }
    }
    const reversible: { id: string; movementId: string; amount: bigint }[] = [];
    const counters = Object.fromEntries(families.map((family) => [family, 0]));
    for (const family of history) {
      const amount = BigInt(random(999) + 1);
      const old = model.get(keyOf(world.whA, world.p3, 'SEEDED'))!;
      const counted = 50000n + BigInt(random(10000));
      if (family === 'stocktake') {
        await post(
          family,
          {
            kind: family,
            warehouseId: world.whA,
            lines: [{ productId: world.p3, lotCode: 'SEEDED', countedQuantity: decimal(counted) }],
          },
          [[world.whA, world.p3, 'SEEDED', counted - old]],
        );
      } else if (family === 'transfer') {
        await post(
          family,
          {
            kind: family,
            warehouseId: world.whA,
            destWarehouseId: world.central,
            lines: [line(amount)],
          },
          [
            [world.whA, world.p3, 'SEEDED', -amount],
            [world.central, world.p3, 'SEEDED', amount],
          ],
        );
      } else if (family === 'reversal') {
        const doc = reversible.pop()!;
        await step(family, async () => {
          const reply = await world.post('owner', `/inventory/documents/${doc.id}/reversal`, {});
          expect(reply.status).toBe(201);
          const reversed = stockDocumentSchema.parse(JSON.parse(reply.text));
          expect(reversed.lines[0]!.reversesMovementId).toBe(doc.movementId);
          add(world.whA, world.p3, 'SEEDED', doc.amount);
        });
        await reject(
          'random-second-reversal',
          () => world.post('owner', `/inventory/documents/${doc.id}/reversal`, {}),
          '409 ALREADY_REVERSED',
        );
      } else if (family === 'consumption') {
        await post(
          family,
          { warehouseId: world.whA, lines: [line(amount)] },
          [[world.whA, world.p3, 'SEEDED', -amount]],
          'owner',
          `/inventory/appointments/${world.apptA2}/consumption`,
        );
      } else {
        const doc = await post(
          family,
          { kind: family, warehouseId: world.whA, lines: [line(amount)] },
          [[world.whA, world.p3, 'SEEDED', family === 'receipt' ? amount : -amount]],
        );
        if (family === 'disposal')
          reversible.push({ id: doc.id, movementId: doc.lines[0]!.id, amount });
      }
      counters[family] = (counters[family] ?? 0) + 1;
    }
    await step('family-counters', async () => {
      for (const family of families) expect(counters[family]).toBe(4);
      for (const operation of [
        'po-draft',
        'po-approve',
        'po-partial-receipt',
        'po-full-receipt',
        'po-receipt-replay',
        'manual-extra',
        'auto-deduct',
        'completion-redelivery',
        'manual-reversal',
      ])
        expect(executed.get(operation) ?? 0).toBeGreaterThan(0);
    });
    await reject(
      'overdraw-rollback',
      () =>
        world.post(
          'owner',
          '/inventory/documents',
          {
            kind: 'disposal',
            warehouseId: world.whA,
            lines: [line(1n), { ...line(1n), lotCode: 'ZZZ-MISSING' }],
          },
          uuidv7(),
        ),
      '409 INSUFFICIENT_STOCK',
    );
    await reject(
      'duplicate-lines',
      () =>
        world.post(
          'owner',
          '/inventory/documents',
          {
            kind: 'stocktake',
            warehouseId: world.whA,
            lines: [1, 2].map(() => ({
              productId: world.p3,
              lotCode: 'SEEDED',
              countedQuantity: '1',
            })),
          },
          uuidv7(),
        ),
      '400 BAD_REQUEST',
    );
    for (const actor of ['mgrB', 'ownerB'] as const)
      await reject(
        `scope-${actor}`,
        () =>
          world.post(
            actor,
            '/inventory/documents',
            {
              kind: 'disposal',
              warehouseId: world.whA,
              lines: [line(1n)],
            },
            uuidv7(),
          ),
        '404 NOT_FOUND',
      );
    const grant = await world.setPermissions(
      'mgrA',
      [{ permission: 'inventory.manage', scope: 'branch' }],
      [world.branchA],
    );
    await step('warm-permission', async () => {
      expect((await world.get('mgrA', '/inventory/documents')).status).toBe(200);
    });
    await grant.revoke('inventory.manage', { invalidateCache: false });
    await reject(
      'warmed-revoked-permission',
      () =>
        world.post(
          'mgrA',
          '/inventory/documents',
          {
            kind: 'disposal',
            warehouseId: world.whA,
            lines: [line(1n)],
          },
          uuidv7(),
        ),
      '403 PERMISSION_DENIED',
    );
    await step('disable-plan-preserves-data', async () => {
      await world.setInventoryEnabled(false);
    });
    await reject(
      'disabled-plan-no-movement',
      () =>
        world.post(
          'owner',
          '/inventory/documents',
          {
            kind: 'receipt',
            warehouseId: world.whA,
            lines: [line(1n)],
          },
          uuidv7(),
        ),
      '403 INVENTORY_DISABLED',
    );
    await step('restore-plan-preserves-data', async () => {
      await world.setInventoryEnabled(true);
    });
    const zero = await post(
      'zero-stocktake',
      {
        kind: 'stocktake',
        warehouseId: world.central,
        lines: [{ productId: world.p2, countedQuantity: '0' }],
      },
      [[world.central, world.p2, '', 0n]],
    );
    await step('zero-stocktake-empty-projection', async () => {
      expect(zero.lines).toEqual([]);
      expect(
        await withTenant(
          world.ta,
          async (tx) =>
            (
              await tx.execute(sql`SELECT quantity FROM stock_balances
      WHERE warehouse_id=${world.central}::uuid AND product_id=${world.p2}::uuid`)
            ).rows,
        ),
      ).toEqual([]);
    });
    await step('empty-ledger', async () => {
      expect(
        await withTenant(
          world.tb,
          async (tx) => (await tx.execute(sql`SELECT * FROM stock_movements`)).rows,
        ),
      ).toEqual([]);
    });
    await step('empty-norms', async () => {
      expect(
        (
          await world.call('owner', 'PUT', `/inventory/services/${world.service}/norms`, {
            expectedVersion: 1,
            lines: [],
          })
        ).status,
      ).toBe(200);
    });
    await step('empty-norms-completion-fixture', async () => {
      await withTenant(world.ta, async (tx) => {
        await tx.execute(sql`INSERT INTO appointment_status_history
        (id,tenant_id,appointment_id,from_status,to_status,actor_kind)
        VALUES (${uuidv7()}::uuid,${world.ta}::uuid,${world.apptCompleted}::uuid,'in_progress','completed','system')`);
      });
    });
    const emptyAppointment = await world.snapshot(world.apptCompleted);
    const emptyEvent = {
      ...event,
      eventId: uuidv7(),
      data: { ...event.data, appointmentId: world.apptCompleted },
    };
    await step('empty-norms-delivery', async () => {
      await inventoryAutoDeductSubscription.handle(emptyEvent);
      const docs = await withTenant(
        world.ta,
        async (tx) =>
          (
            await tx.execute(
              sql`SELECT id FROM stock_documents WHERE source='auto_deduct' AND appointment_id=${world.apptCompleted}::uuid`,
            )
          ).rows,
      );
      expect(docs).toEqual([]);
      const after = await world.snapshot(world.apptCompleted);
      expect({ ...after, outbox: 0 }).toEqual({ ...emptyAppointment, outbox: 0 });
    });
    await step('empty-norms-redelivery', async () => {
      const before = await snapshot();
      await inventoryAutoDeductSubscription.handle(emptyEvent);
      expect(await snapshot()).toEqual(before);
    });
  },
  120_000,
);
