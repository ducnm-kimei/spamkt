// S8-11c: actual Postgres locks serialize receipts and order transitions.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  PLAN_FEATURE_INVENTORY,
  purchaseOrderSchema,
  purchaseOrderReceiptSchema,
  type PurchaseOrder,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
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

let server: Server;
let tenantId: string;
let branchId: string;
let owner: SignedIn;
const host = `po-receipt-race-${uuidv7()}.spa.localhost`;
const ROOT = '/inventory/purchase-orders';
const request = (path: string, body?: unknown, key = uuidv7(), method = 'POST') =>
  send(server.port, method, `${host}:${server.port}`, path, {
    lines: [
      ['authorization', `Bearer ${owner.token}`],
      ['Idempotency-Key', key],
    ],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const receive = (order: PurchaseOrder, quantity: string, key = uuidv7()) =>
  request(
    `${ROOT}/${order.id}/receipts`,
    {
      lines: [
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'ea',
          enteredQuantity: quantity,
          lotCode: 'RACE',
        },
      ],
    },
    key,
  );
async function orderFixture() {
  const warehouseId = uuidv7();
  const supplierId = uuidv7();
  const productId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(
      sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES (${warehouseId}::uuid, current_setting('app.tenant_id')::uuid, ${branchId}::uuid, ${`Race ${warehouseId}`})`,
    );
    await tx.execute(
      sql`INSERT INTO suppliers (id, tenant_id, name) VALUES (${supplierId}::uuid, current_setting('app.tenant_id')::uuid, 'Race supplier')`,
    );
    await tx.execute(
      sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by) VALUES (${productId}::uuid, current_setting('app.tenant_id')::uuid, ${`R-${productId.slice(-8)}`}, 'Receipt race product', 'consumable', 'ea', ${owner.userId}::uuid)`,
    );
  });
  const created = await request(ROOT, {
    warehouseId,
    supplierId,
    lines: [{ productId, enteredUnit: 'ea', enteredQuantity: '10' }],
  });
  expect(created.status, created.text).toBe(201);
  const order = purchaseOrderSchema.parse(json(created.text));
  const approved = await request(`${ROOT}/${order.id}/approve`, { expectedVersion: order.version });
  expect(approved.status, approved.text).toBe(200);
  return purchaseOrderSchema.parse(json(approved.text));
}
async function read(order: PurchaseOrder) {
  const reply = await request(`${ROOT}/${order.id}`, undefined, uuidv7(), 'GET');
  expect(reply.status, reply.text).toBe(200);
  return purchaseOrderSchema.parse(json(reply.text));
}
async function totals(order: PurchaseOrder) {
  return withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{ quantity: string; documents: number }>(
          sql`SELECT coalesce(sum(quantity),0)::text AS quantity, count(DISTINCT document_id)::int AS documents FROM stock_movements WHERE purchase_order_line_id = ${order.lines[0]!.id}::uuid`,
        )
      ).rows[0]!,
  );
}
beforeAll(async () => {
  tenantId = await createTestTenant();
  const planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  await insertSubscription(tenantId, { planId, branchQuota: 3, userQuota: 10 });
  branchId = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.insert(branches).values({ id: branchId, tenantId, name: 'Receipt race' }),
  );
  const roles = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
  owner = await signedIn(tenantId, 'Receipt race owner');
  await withTenant(tenantId, (tx) =>
    tx
      .insert(userBranchRoles)
      .values({ tenantId, userId: owner.userId, roleId: roles.owner, branchId: null }),
  );
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: { resolve: async () => tenantId },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterEach(async () => {
  const result = await withTenant(tenantId, (tx) =>
    tx.execute<{ lines: string; balances: string }>(sql`SELECT
    (SELECT count(*)::text FROM purchase_order_lines l LEFT JOIN (
      SELECT purchase_order_line_id, sum(quantity) quantity FROM stock_movements WHERE purchase_order_line_id IS NOT NULL GROUP BY 1
    ) m ON m.purchase_order_line_id = l.id WHERE l.received_quantity <> coalesce(m.quantity,0)) AS lines,
    (SELECT count(*)::text FROM stock_balances b FULL JOIN (
      SELECT warehouse_id, product_id, lot_code, sum(quantity) quantity FROM stock_movements GROUP BY 1,2,3
    ) m USING (warehouse_id, product_id, lot_code) WHERE coalesce(b.quantity,0) <> coalesce(m.quantity,0)) AS balances`),
  );
  expect(result.rows).toEqual([{ lines: '0', balances: '0' }]);
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('purchase order receipt concurrency', () => {
  it('accepts five of six parallel receipts of 2 against 10', async () => {
    const order = await orderFixture();
    const replies = await Promise.all(Array.from({ length: 6 }, () => receive(order, '2')));
    // The required status guard precedes posting: the last waiter sees a completed order.
    expect(replies.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 201, 409]);
    expect(codeOf(replies.find((r) => r.status === 409)!)).toBe('409 INVALID_TRANSITION');
    const final = await read(order);
    expect(final).toMatchObject({ status: 'completed', version: order.version + 5 });
    expect(final.lines[0]!.receivedQuantity).toBe('10.000');
    expect(await totals(order)).toEqual({ quantity: '10.000', documents: 5 });
  });
  it('accepts only one of two receipts of 6 against 10', async () => {
    const order = await orderFixture();
    const replies = await Promise.all([receive(order, '6'), receive(order, '6')]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(codeOf(replies.find((r) => r.status === 422)!)).toBe('422 RECEIVE_EXCEEDS_ORDERED');
    expect((await read(order)).lines[0]!.receivedQuantity).toBe('6.000');
    expect(await totals(order)).toEqual({ quantity: '6.000', documents: 1 });
  });
  it('counts three simultaneous identical requests once', async () => {
    const order = await orderFixture();
    const key = uuidv7();
    const replies = await Promise.all(Array.from({ length: 3 }, () => receive(order, '4', key)));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(
      new Set(replies.map((r) => purchaseOrderReceiptSchema.parse(json(r.text)).document.id)).size,
    ).toBe(1);
    expect((await read(order)).version).toBe(order.version + 1);
    expect(await totals(order)).toEqual({ quantity: '4.000', documents: 1 });
  });
  it.each(['close', 'cancel'] as const)('serializes receipt against %s', async (action) => {
    const order = await orderFixture();
    const [receipt, transition] = await Promise.all([
      receive(order, '4'),
      request(`${ROOT}/${order.id}/${action}`, { reason: 'Race transition' }),
    ]);
    if (action === 'close') {
      expect([
        [201, 200],
        [409, 200],
      ]).toContainEqual([receipt.status, transition.status]);
      expect(await read(order)).toMatchObject({ status: 'completed', closedShort: true });
    } else {
      expect([
        [201, 409],
        [409, 200],
      ]).toContainEqual([receipt.status, transition.status]);
      expect((await read(order)).status).toBe(
        receipt.status === 201 ? 'partially_received' : 'cancelled',
      );
    }
    if (receipt.status === 409) expect(codeOf(receipt)).toBe('409 INVALID_TRANSITION');
    if (transition.status === 409) expect(codeOf(transition)).toBe('409 INVALID_TRANSITION');
    const final = await read(order);
    expect(Number(final.lines[0]!.receivedQuantity)).toBe(receipt.status === 201 ? 4 : 0);
    expect(Number((await totals(order)).quantity)).toBe(Number(final.lines[0]!.receivedQuantity));
  });
  it('shares ledger lock ordering with a manual receipt of the same product and lot', async () => {
    const order = await orderFixture();
    const replies = await Promise.all([
      receive(order, '4'),
      request('/inventory/documents', {
        kind: 'receipt',
        warehouseId: order.warehouseId,
        lines: [
          {
            productId: order.lines[0]!.productId,
            enteredUnit: 'ea',
            enteredQuantity: '3',
            lotCode: 'RACE',
          },
        ],
      }),
    ]);
    expect(replies.map((r) => r.status)).toEqual([201, 201]);
    expect(await totals(order)).toEqual({ quantity: '4.000', documents: 1 });
    const balance = await withTenant(tenantId, (tx) =>
      tx.execute<{ quantity: string }>(
        sql`SELECT quantity::text AS quantity FROM stock_balances WHERE warehouse_id = ${order.warehouseId}::uuid AND product_id = ${order.lines[0]!.productId}::uuid AND lot_code = 'RACE'`,
      ),
    );
    expect(balance.rows).toEqual([{ quantity: '7.000' }]);
  });
  it('serializes warehouse archival without any server error', async () => {
    const order = await orderFixture();
    const [receipt, archive] = await Promise.all([
      receive(order, '4'),
      request(`/inventory/warehouses/${order.warehouseId}/archive`),
    ]);
    expect([201, 422]).toContain(receipt.status);
    expect([200, 409]).toContain(archive.status);
    if (receipt.status === 422) expect(codeOf(receipt)).toBe('422 WAREHOUSE_ARCHIVED');
    if (archive.status === 200) expect(receipt.status).toBe(422);
    if (archive.status === 409)
      expect(['409 WAREHOUSE_NOT_EMPTY', '409 PURCHASE_ORDER_OPEN']).toContain(codeOf(archive));
    expect(Number((await totals(order)).quantity)).toBe(receipt.status === 201 ? 4 : 0);
  });
});
