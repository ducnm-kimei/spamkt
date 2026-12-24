// S8-11c: receipt documents, received quantities and both audits commit atomically.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  PLAN_FEATURE_INVENTORY,
  lotDatePart,
  purchaseOrderSchema,
  purchaseOrderReceiptSchema,
  type PurchaseOrder,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send, type Reply } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'mgrA' | 'sale' | 'doctor' | 'tech' | 'ownerB' | 'ownerC';
let server: Server;
let ta: string;
let tb: string;
let tc: string;
let warehouseA: string;
let warehouseB: string;
let central: string;
let supplier: string;
let product: string;
let secondProduct: string;
const actors = {} as Record<Key, SignedIn>;
const HOST = {
  a: `por-${uuidv7()}.spa.localhost`,
  b: `por-b-${uuidv7()}.spa.localhost`,
  c: `por-c-${uuidv7()}.spa.localhost`,
};
const ROOT = '/inventory/purchase-orders';
function call(
  path: string,
  body?: unknown,
  key: Key = 'owner',
  idempotencyKey?: string,
  method = 'POST',
) {
  return send(
    server.port,
    method,
    `${key === 'ownerB' ? HOST.b : key === 'ownerC' ? HOST.c : HOST.a}:${server.port}`,
    path,
    {
      lines: [
        ['authorization', `Bearer ${actors[key].token}`],
        ...(idempotencyKey === undefined ? [] : [['Idempotency-Key', idempotencyKey] as const]),
      ],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
}
const bodyOf = (
  order: PurchaseOrder,
  quantity = '4',
  index = 0,
  extra: Record<string, unknown> = {},
) => ({
  lines: [
    { lineId: order.lines[index]!.id, enteredUnit: 'ea', enteredQuantity: quantity, ...extra },
  ],
});
const receive = (
  order: PurchaseOrder,
  body: unknown = bodyOf(order),
  key = uuidv7(),
  actor: Key = 'owner',
) => call(`${ROOT}/${order.id}/receipts`, body, actor, key);
const resultOf = (reply: Reply, status = 201) => {
  expect(reply.status, reply.text).toBe(status);
  return purchaseOrderReceiptSchema.parse(json(reply.text));
};
async function createOrder(
  options: { warehouseId?: string; single?: boolean; approved?: boolean } = {},
) {
  const reply = await call(ROOT, {
    warehouseId: options.warehouseId ?? warehouseA,
    supplierId: supplier,
    lines: [
      { productId: product, enteredUnit: 'ea', enteredQuantity: '10' },
      ...(options.single
        ? []
        : [{ productId: secondProduct, enteredUnit: 'ea', enteredQuantity: '5' }]),
    ],
  });
  expect(reply.status, reply.text).toBe(201);
  const order = purchaseOrderSchema.parse(json(reply.text));
  if (options.approved === false) return order;
  const approved = await call(`${ROOT}/${order.id}/approve`, { expectedVersion: order.version });
  expect(approved.status, approved.text).toBe(200);
  return purchaseOrderSchema.parse(json(approved.text));
}
const snapshot = () =>
  withTenant(
    ta,
    async (tx) =>
      (
        await tx.execute(sql`SELECT
  (SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY id), '[]') FROM stock_documents d) AS documents,
  (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY id), '[]') FROM stock_movements m) AS movements,
  (SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY warehouse_id, product_id, lot_code), '[]') FROM stock_balances b) AS balances,
  (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY id), '[]') FROM purchase_order_lines l) AS lines,
  (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY id), '[]') FROM purchase_orders o) AS orders,
  (SELECT count(*)::int FROM audit_logs) AS audits,
  (SELECT count(*)::int FROM outbox_events) AS outbox`)
      ).rows,
  );

beforeAll(async () => {
  [ta, tb, tc] = await Promise.all([createTestTenant(), createTestTenant(), createTestTenant()]);
  const plan = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  const empty = await createTestPlan(3, 10, { features: [] });
  for (const tenantId of [ta, tb, tc]) {
    await insertSubscription(tenantId, {
      planId: tenantId === tc ? empty : plan,
      branchQuota: 3,
      userQuota: 10,
    });
    const a = uuidv7();
    const b = uuidv7();
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values([
        { id: a, tenantId, name: 'Receipt A' },
        { id: b, tenantId, name: 'Receipt B' },
      ]),
    );
    const roles = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
    const people =
      tenantId === ta
        ? ([
            ['owner', 'owner'],
            ['mgrA', 'manager'],
            ['sale', 'sale'],
            ['doctor', 'doctor'],
            ['tech', 'technician'],
          ] as const)
        : tenantId === tb
          ? ([['ownerB', 'owner']] as const)
          : ([['ownerC', 'owner']] as const);
    for (const [key, role] of people) {
      actors[key] = await signedIn(tenantId, `PO receipt ${key}`);
      await withTenant(tenantId, (tx) =>
        tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key].userId,
          roleId: roles[role],
          branchId: role === 'owner' ? null : a,
        }),
      );
    }
    if (tenantId === ta) {
      [warehouseA, warehouseB, central, supplier, product, secondProduct] = [
        uuidv7(),
        uuidv7(),
        uuidv7(),
        uuidv7(),
        uuidv7(),
        uuidv7(),
      ];
      await withTenant(ta, async (tx) => {
        await tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES
          (${warehouseA}::uuid, current_setting('app.tenant_id')::uuid, ${a}::uuid, 'Receipt A'),
          (${warehouseB}::uuid, current_setting('app.tenant_id')::uuid, ${b}::uuid, 'Receipt B'),
          (${central}::uuid, current_setting('app.tenant_id')::uuid, NULL, 'Receipt central')`);
        await tx.execute(
          sql`INSERT INTO suppliers (id, tenant_id, name) VALUES (${supplier}::uuid, current_setting('app.tenant_id')::uuid, 'Receipt supplier')`,
        );
        for (const id of [product, secondProduct])
          await tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
            VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${`POR-${id.slice(-8)}`}, 'Receipt product', 'consumable', 'ea', ${actors.owner.userId}::uuid)`);
        await tx.execute(sql`INSERT INTO product_units (id, tenant_id, product_id, name, factor)
          VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${product}::uuid, 'box', 10)`);
      });
    }
  }
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: {
      resolve: async (req) => {
        const host = (req.headers.host ?? '').split(':')[0];
        return host === HOST.b ? tb : host === HOST.c ? tc : ta;
      },
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterEach(async () => {
  const checked = await withTenant(ta, (tx) =>
    tx.execute<{ lines: string; balances: string }>(sql`SELECT
    (SELECT count(*)::text FROM purchase_order_lines l LEFT JOIN (
      SELECT purchase_order_line_id, sum(quantity) quantity FROM stock_movements
      WHERE purchase_order_line_id IS NOT NULL GROUP BY 1
    ) m ON m.purchase_order_line_id = l.id WHERE l.received_quantity <> coalesce(m.quantity, 0)) AS lines,
    (SELECT count(*)::text FROM stock_balances b FULL JOIN (
      SELECT warehouse_id, product_id, lot_code, sum(quantity) quantity FROM stock_movements GROUP BY 1,2,3
    ) m USING (warehouse_id, product_id, lot_code) WHERE coalesce(b.quantity, 0) <> coalesce(m.quantity, 0)) AS balances`),
  );
  expect(checked.rows).toEqual([{ lines: '0', balances: '0' }]);
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('purchase order receipt HTTP', () => {
  it('receives partially, links movements, increments once, and emits both closed audit payloads', async () => {
    const order = await createOrder();
    const before = await withTenant(ta, (tx) =>
      tx.execute<{ quantity: string }>(
        sql`SELECT coalesce(sum(quantity),0)::text AS quantity FROM stock_balances WHERE warehouse_id = ${warehouseA}::uuid AND product_id = ${product}::uuid`,
      ),
    );
    const note = `private-${uuidv7()}`;
    const reply = await receive(order, { ...bodyOf(order), note });
    const { document, order: updated } = resultOf(reply);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(document).toMatchObject({
      kind: 'receipt',
      source: 'purchase_receipt',
      warehouseId: warehouseA,
      note,
    });
    expect(document.lines).toHaveLength(1);
    expect(document.lines[0]).toMatchObject({ quantity: '4.000', productId: product });
    expect(updated).toMatchObject({
      status: 'partially_received',
      version: order.version + 1,
      completedAt: null,
    });
    expect(updated.lines.map((l) => l.receivedQuantity)).toEqual(['4.000', '0.000']);
    const stored = await withTenant(ta, async (tx) => ({
      movements: (
        await tx.execute(
          sql`SELECT purchase_order_line_id::text AS id, source, kind FROM stock_movements WHERE document_id = ${document.id}::uuid`,
        )
      ).rows,
      delta: (
        await tx.execute<{ quantity: string }>(
          sql`SELECT (sum(quantity) - ${before.rows[0]!.quantity}::numeric)::text AS quantity FROM stock_balances WHERE warehouse_id = ${warehouseA}::uuid AND product_id = ${product}::uuid`,
        )
      ).rows[0]!.quantity,
      audits: (
        await tx.execute<{
          action: string;
          objectId: string;
          after: unknown;
          payload: { after: unknown };
        }>(
          sql`SELECT a.action, a.object_id::text AS "objectId", a.after, o.payload FROM audit_logs a JOIN outbox_events o ON o.id = a.outbox_event_id AND o.tenant_id = a.tenant_id WHERE (a.object_id = ${document.id}::uuid OR a.object_id = ${order.id}::uuid) AND a.action IN ('inventory.document_posted','inventory.purchase_order_received') ORDER BY a.action`,
        )
      ).rows,
    }));
    expect(stored.movements).toEqual([
      { id: order.lines[0]!.id, source: 'purchase_receipt', kind: 'receipt' },
    ]);
    expect(Number(stored.delta)).toBe(4);
    expect(
      stored.audits.map(({ action, objectId, after }) => ({ action, objectId, after })),
    ).toEqual([
      {
        action: 'inventory.document_posted',
        objectId: document.id,
        after: {
          documentId: document.id,
          kind: 'receipt',
          source: 'purchase_receipt',
          lineCount: 1,
          warehouseIds: [warehouseA],
        },
      },
      {
        action: 'inventory.purchase_order_received',
        objectId: order.id,
        after: {
          purchaseOrderId: order.id,
          documentId: document.id,
          lineCount: 1,
          status: 'partially_received',
        },
      },
    ]);
    for (const audit of stored.audits) expect(audit.payload.after).toEqual(audit.after);
    expect(JSON.stringify(stored.audits)).not.toContain(note);
    const completed = resultOf(
      await receive(order, {
        lines: [
          ...['A', 'B'].map((lotCode) => ({
            lineId: order.lines[0]!.id,
            enteredUnit: 'ea',
            enteredQuantity: '3',
            lotCode,
          })),
          bodyOf(order, '5', 1).lines[0],
        ],
      }),
    );
    expect(completed.document.lines).toHaveLength(3);
    expect(completed.order).toMatchObject({
      status: 'completed',
      closedShort: false,
      version: order.version + 2,
    });
    expect(completed.order.completedAt).not.toBeNull();
    expect(completed.order.lines.map((l) => l.receivedQuantity)).toEqual(['10.000', '5.000']);
  });

  it('receives exactly the ordered quantities', async () => {
    const order = await createOrder();
    const received = resultOf(
      await receive(order, {
        lines: [bodyOf(order, '10').lines[0], bodyOf(order, '5', 1).lines[0]],
      }),
    );
    expect(received.order.status).toBe('completed');
    expect(received.order.lines.map((l) => l.receivedQuantity)).toEqual(['10.000', '5.000']);
  });
  it.each(['immediate', 'cumulative', 'second-line', 'split-lots'] as const)(
    'rolls back everything on over-receipt: %s',
    async (mode) => {
      const order = await createOrder();
      if (mode === 'cumulative') resultOf(await receive(order, bodyOf(order, '4')));
      const before = await snapshot();
      const body =
        mode === 'second-line'
          ? { lines: [bodyOf(order, '1').lines[0], bodyOf(order, '5.001', 1).lines[0]] }
          : mode === 'split-lots'
            ? { lines: ['A', 'B'].map((lotCode) => ({ ...bodyOf(order, '6').lines[0], lotCode })) }
            : bodyOf(order, mode === 'cumulative' ? '6.001' : '10.001');
      expect(codeOf(await receive(order, body))).toBe('422 RECEIVE_EXCEEDS_ORDERED');
      expect(await snapshot()).toEqual(before);
    },
  );
  it.each([
    ['1', '10.000', 'completed'],
    ['0.5', '5.000', 'partially_received'],
  ] as const)(
    'converts %s box into base units before updating the order',
    async (quantity, expected, status) => {
      const order = await createOrder({ single: true });
      const result = resultOf(
        await receive(order, bodyOf(order, quantity, 0, { enteredUnit: 'box' })),
      );
      expect(result.order.status).toBe(status);
      expect(result.order.lines[0]!.receivedQuantity).toBe(expected);
      expect(result.document.lines[0]).toMatchObject({
        quantity: expected,
        unitFactor: '10.000000',
      });
    },
  );
  it.each(['draft', 'cancelled', 'completed'] as const)('rejects a %s order', async (status) => {
    const order = await createOrder({ approved: status !== 'draft', single: true });
    if (status === 'cancelled')
      expect((await call(`${ROOT}/${order.id}/cancel`, { reason: 'Cancel' })).status).toBe(200);
    if (status === 'completed') resultOf(await receive(order, bodyOf(order, '10')));
    const before = await snapshot();
    expect(codeOf(await receive(order))).toBe('409 INVALID_TRANSITION');
    expect(await snapshot()).toEqual(before);
  });
  it('returns 404 for unknown, other-order and other-tenant line/order references', async () => {
    const order = await createOrder();
    const other = await createOrder();
    for (const lineId of [uuidv7(), other.lines[0]!.id])
      expect(
        codeOf(
          await receive(order, { lines: [{ lineId, enteredUnit: 'ea', enteredQuantity: '1' }] }),
        ),
      ).toBe('404 NOT_FOUND');
    expect(codeOf(await receive(order, bodyOf(order), uuidv7(), 'ownerB'))).toBe('404 NOT_FOUND');
    const foreignId = uuidv7();
    await withTenant(tb, async (tx) => {
      const w = uuidv7();
      const s = uuidv7();
      await tx.execute(
        sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES (${w}::uuid, current_setting('app.tenant_id')::uuid, NULL, 'Foreign')`,
      );
      await tx.execute(
        sql`INSERT INTO suppliers (id, tenant_id, name) VALUES (${s}::uuid, current_setting('app.tenant_id')::uuid, 'Foreign')`,
      );
      await tx.execute(
        sql`INSERT INTO purchase_orders (id, tenant_id, code, supplier_id, warehouse_id, created_by) VALUES (${foreignId}::uuid, current_setting('app.tenant_id')::uuid, 'FOREIGN', ${s}::uuid, ${w}::uuid, ${actors.ownerB.userId}::uuid)`,
      );
    });
    expect(
      codeOf(await call(`${ROOT}/${foreignId}/receipts`, bodyOf(order), 'owner', uuidv7())),
    ).toBe('404 NOT_FOUND');
  });
  it('enforces all four permission cases and gates the plan before input parsing', async () => {
    const order = await createOrder();
    resultOf(await receive(order, bodyOf(order), uuidv7(), 'mgrA'));
    for (const warehouseId of [warehouseB, central]) {
      const uncovered = await createOrder({ warehouseId });
      expect(codeOf(await receive(uncovered, bodyOf(uncovered), uuidv7(), 'mgrA'))).toBe(
        '404 NOT_FOUND',
      );
      resultOf(await receive(uncovered));
    }
    for (const actor of ['sale', 'doctor', 'tech'] as const)
      expect(codeOf(await call(`${ROOT}/bad/receipts`, {}, actor))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await receive(order, bodyOf(order), uuidv7(), 'ownerB'))).toBe('404 NOT_FOUND');
    expect(codeOf(await call(`${ROOT}/bad/receipts`, {}, 'ownerC'))).toBe('403 INVENTORY_DISABLED');
  });
  it.each(['product', 'warehouse'] as const)(
    'rejects an archived %s without writing',
    async (reference) => {
      const order = await createOrder();
      const table = reference === 'product' ? 'products' : 'warehouses';
      const id = reference === 'product' ? product : warehouseA;
      try {
        await withTenant(ta, (tx) =>
          tx.execute(
            sql`UPDATE ${sql.identifier(table)} SET status = 'archived', archived_at = now() WHERE id = ${id}::uuid`,
          ),
        );
        const before = await snapshot();
        expect(codeOf(await receive(order))).toBe(
          `422 ${reference === 'product' ? 'PRODUCT_ARCHIVED' : 'WAREHOUSE_ARCHIVED'}`,
        );
        expect(await snapshot()).toEqual(before);
      } finally {
        await withTenant(ta, (tx) =>
          tx.execute(
            sql`UPDATE ${sql.identifier(table)} SET status = 'active', archived_at = NULL WHERE id = ${id}::uuid`,
          ),
        );
      }
    },
  );
  it('replays once, including after completion and UUID case normalization; rejects key reuse across bodies, orders and manual documents', async () => {
    const order = await createOrder({ single: true });
    const key = uuidv7();
    const body = bodyOf(order, '4');
    const first = resultOf(await receive(order, body, key));
    const before = await snapshot();
    const replay = resultOf(
      await receive(
        { ...order, id: order.id.toUpperCase() },
        bodyOf(
          { ...order, lines: [{ ...order.lines[0]!, id: order.lines[0]!.id.toUpperCase() }] },
          '4',
        ),
        key,
      ),
      200,
    );
    expect(replay).toEqual(first);
    expect(await snapshot()).toEqual(before);
    expect(codeOf(await receive(order, bodyOf(order, '5'), key))).toBe(
      '409 IDEMPOTENCY_KEY_REUSED',
    );
    const other = await createOrder({ single: true });
    expect(codeOf(await receive(other, bodyOf(other), key))).toBe('409 IDEMPOTENCY_KEY_REUSED');
    resultOf(await receive(order, bodyOf(order, '6')));
    const completed = resultOf(await receive(order, body, key), 200);
    expect(completed.document).toEqual(first.document);
    expect(completed.order.lines[0]!.receivedQuantity).toBe('10.000');
    expect(completed.order.status).toBe('completed');
    const manualKey = uuidv7();
    expect(
      (
        await call(
          '/inventory/documents',
          {
            kind: 'receipt',
            warehouseId: warehouseA,
            lines: [{ productId: product, enteredUnit: 'ea', enteredQuantity: '1' }],
          },
          'owner',
          manualKey,
        )
      ).status,
    ).toBe(201);
    expect(codeOf(await receive(other, bodyOf(other), manualKey))).toBe(
      '409 IDEMPOTENCY_KEY_REUSED',
    );
  });
  it('requires a visible ASCII idempotency key of at most 100 characters before looking up the order', async () => {
    for (const key of [undefined, 'é', 'x'.repeat(101), 'has space'])
      expect(
        codeOf(
          await call(
            `${ROOT}/${uuidv7()}/receipts`,
            { lines: [{ lineId: uuidv7(), enteredUnit: 'ea', enteredQuantity: '1' }] },
            'owner',
            key,
          ),
        ),
      ).toBe('400 BAD_REQUEST');
    const order = await createOrder();
    resultOf(await receive(order, bodyOf(order, '1'), '!'));
    resultOf(await receive(order, bodyOf(order, '1'), 'x'.repeat(100)));
  });
  it('validates strict bodies, quantity and lot constraints', async () => {
    const order = await createOrder();
    for (const body of [
      { lines: [] },
      { ...bodyOf(order), note: '' },
      { ...bodyOf(order), extra: true },
      bodyOf(order, '1', 0, { productId: product }),
      { ...bodyOf(order), note: 'x'.repeat(501) },
      { lines: Array.from({ length: 201 }, () => bodyOf(order).lines[0]) },
    ])
      expect(codeOf(await receive(order, body))).toBe('400 BAD_REQUEST');
    for (const quantity of ['0', '-1', '0.0001'])
      expect(codeOf(await receive(order, bodyOf(order, quantity)))).toBe('422 QUANTITY_INVALID');
    expect(codeOf(await receive(order, bodyOf(order, '1', 0, { enteredUnit: 'unknown' })))).toBe(
      '422 QUANTITY_INVALID',
    );
    const accepted = resultOf(
      await receive(order, bodyOf(order, '1', 0, { expiryDate: '2027-01-01' })),
    );
    expect(accepted.document.lines[0]!.lotCode).toMatch(
      new RegExp(`^NB-${lotDatePart(new Date())}-\\d{3}$`),
    );
  });
  it('auto-generates NB lot codes for blank-lot lines with expiry and cost', async () => {
    const order = await createOrder({ single: true });
    const key = uuidv7();
    const body = bodyOf(order, '4', 0, { expiryDate: '2027-01-01', unitCostVnd: 1500 });
    const first = resultOf(await receive(order, body, key));
    const line = first.document.lines[0]!;
    const pattern = new RegExp(`^NB-${lotDatePart(new Date())}-\\d{3}$`);
    expect(line.lotCode).toMatch(pattern);
    expect(line.supplierLotCode).toBeNull();
    expect(line.expiryDate).toBe('2027-01-01');
    expect(line.unitCostVnd).toBe(1500);
    const lotCount = () =>
      withTenant(
        ta,
        async (tx) =>
          (
            await tx.execute(
              sql`SELECT lot_code, supplier_lot_code, expiry_date::text AS expiry_date, unit_cost_vnd::int AS unit_cost_vnd
                  FROM stock_lots WHERE lot_code = ${line.lotCode} AND product_id = ${product}::uuid`,
            )
          ).rows,
      );
    const lots = await lotCount();
    expect(lots).toHaveLength(1);
    expect(lots[0]).toMatchObject({
      supplier_lot_code: null,
      expiry_date: '2027-01-01',
      unit_cost_vnd: 1500,
    });
    const balance = await withTenant(
      ta,
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT quantity::text AS quantity FROM stock_balances WHERE lot_code = ${line.lotCode} AND product_id = ${product}::uuid`,
          )
        ).rows,
    );
    expect(balance).toEqual([{ quantity: '4.000' }]);
    const before = await snapshot();
    const replay = resultOf(await receive(order, body, key), 200);
    expect(replay.document.lines[0]!.lotCode).toBe(line.lotCode);
    expect(await snapshot()).toEqual(before);
    expect(await lotCount()).toHaveLength(1);
  });
  it('numbers two blank-lot lines of one order line consecutively', async () => {
    const order = await createOrder({ single: true });
    const lineBody = bodyOf(order, '3').lines[0]!;
    const result = resultOf(await receive(order, { lines: [lineBody, lineBody] }));
    const seq = result.document.lines.map((l) => Number(/-(\d{3})$/.exec(l.lotCode ?? '')?.[1]));
    expect(seq).toHaveLength(2);
    expect(seq[1]).toBe(seq[0]! + 1);
  });
  it('forbids reversing linked receipts while preserving manual receipt reversal', async () => {
    const order = await createOrder();
    const { document } = resultOf(await receive(order));
    expect(codeOf(await call(`/inventory/documents/${document.id}/reversal`, {}))).toBe(
      '409 REVERSAL_NOT_ALLOWED',
    );
    const manual = await call(
      '/inventory/documents',
      {
        kind: 'receipt',
        warehouseId: warehouseA,
        lines: [{ productId: product, enteredUnit: 'ea', enteredQuantity: '1' }],
      },
      'owner',
      uuidv7(),
    );
    expect(manual.status, manual.text).toBe(201);
    expect(
      (await call(`/inventory/documents/${(json(manual.text) as { id: string }).id}/reversal`, {}))
        .status,
    ).toBe(201);
  });
  it('rolls back the entire receipt when the second audit fails', async () => {
    const order = await createOrder();
    const before = await snapshot();
    const writer = server.app.get(AuditWriter);
    const real = writer.record.bind(writer);
    const spy = vi
      .spyOn(writer, 'record')
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new Error('INJECTED'));
    try {
      const key = uuidv7();
      expect((await receive(order, bodyOf(order), key)).status).toBe(500);
      expect(await snapshot()).toEqual(before);
      resultOf(await receive(order, bodyOf(order), key));
    } finally {
      spy.mockRestore();
    }
  });
});
