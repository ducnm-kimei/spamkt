// S19-03b: the customer order routes over real HTTP, spa_app under RLS, permissions reloaded per
// call (CLAUDE.md invariants 1, 2, 7, 8; permissions.md §7.14). Four cases: customer.view and
// customer.order in scope 2xx, missing permission 403, out of scope 404, another tenant 404 with
// the same body; malformed params answer the same 404. No external service.
import { customerOrderListSchema, customerOrderSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';
import { saleRowsOf, seedStock, seedWarehouse } from './sale-stock-fixture.js';

let w: ProfileWorld;
let serviceId: string;
let retailId: string;
let consumableId: string;
let archivedId: string;
let noPriceId: string;
let foreignProductId: string;

const REASON = 'Khach doi lich';
const serviceLine = (id = serviceId, unitPriceVnd = 100_000) => ({
  kind: 'service',
  serviceId: id,
  unitPriceVnd,
});
const create = (key: Key, customerId: string, branchId = w.B, items: unknown[] = [serviceLine()]) =>
  request(w, key, 'POST', `/customers/${customerId}/orders`, { branchId, items });
const list = (key: Key, customerId: string, query = '') =>
  request(w, key, 'GET', `/customers/${customerId}/orders${query}`);
const productLine = (productId = retailId, quantity = 1, unitPriceVnd = 150_000) => ({
  kind: 'product',
  productId,
  quantity,
  unitPriceVnd,
});
const insertProduct = async (
  tenantId: string,
  createdBy: string,
  columns: { kind?: string; salePrice?: number | null; archived?: boolean },
) => {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO products
      (id, tenant_id, code, name, kind, base_unit, sale_price_vnd, status, archived_at, created_by)
      VALUES (${id}, ${tenantId}, ${`P-${id.slice(-12)}`}, ${`Serum ${id.slice(-8)}`},
        ${columns.kind ?? 'retail'}, 'cai', ${columns.salePrice ?? null},
        ${columns.archived ? 'archived' : 'active'}, ${columns.archived ? sql`now()` : null},
        ${createdBy})`),
  );
  return id;
};
const stockCounts = () =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ movements: number; documents: number }>(sql`SELECT
      (SELECT count(*)::int FROM stock_movements) AS movements,
      (SELECT count(*)::int FROM stock_documents) AS documents`);
    return rows[0];
  });
const cancel = (
  key: Key,
  customerId: string,
  orderId: string,
  body: unknown = { reason: REASON },
) => request(w, key, 'POST', `/customers/${customerId}/orders/${orderId}/cancel`, body);

beforeAll(async () => {
  w = await buildProfileWorld('customer-orders');
  serviceId = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, 'Treatment', 30, 0)`),
  );
  const planId = await createTestPlan(3, 10, { features: ['inventory'] });
  await insertSubscription(w.ta, { planId, branchQuota: 3, userQuota: 10 });
  const ownerId = w.actors.owner.userId;
  retailId = await insertProduct(w.ta, ownerId, { salePrice: 99_000 });
  noPriceId = await insertProduct(w.ta, ownerId, { salePrice: null });
  consumableId = await insertProduct(w.ta, ownerId, { kind: 'consumable' });
  archivedId = await insertProduct(w.ta, ownerId, { archived: true });
  foreignProductId = await insertProduct(w.tb, w.actors.ownerT2.userId, { salePrice: 1000 });
  const warehouseId = await seedWarehouse(w.ta, {
    branchId: w.B,
    name: 'Orders default',
    isDefault: true,
  });
  // Plenty: the quantity-999 case and every 201 case above sell from these two products.
  for (const productId of [retailId, noPriceId])
    await seedStock(w.ta, ownerId, {
      warehouseId,
      productId,
      lots: [{ lotCode: 'L1', quantity: '100000', unitCostVnd: 12_000 }],
    });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('product lines (S25-02c)', () => {
  it('owner sells 2 x 120000 on kB: 201, total 240000, no cost in the answer', async () => {
    const created = await create('owner', w.k.kB, w.B, [productLine(retailId, 2, 120_000)]);
    expect(created.status, created.text).toBe(201);
    const order = customerOrderSchema.parse(json(created.text));
    expect(order.totalVnd).toBe(240_000);
    expect(order.items).toHaveLength(1);
    expect(order.items[0]).toMatchObject({
      kind: 'product',
      productId: retailId,
      quantity: 2,
      unitPriceVnd: 120_000,
    });
    expect(order.items[0]?.productName).toEqual(expect.any(String));
    expect(json(created.text)).not.toHaveProperty('items.0.costTotalVnd');
    expect(created.text).not.toContain('costTotalVnd');
  });

  it('mgrB (inventory.view at branch B) sells on kB at branch B: 201', async () => {
    const created = await create('mgrB', w.k.kB, w.B, [productLine()]);
    expect(created.status, created.text).toBe(201);
  });

  it('saleB without inventory permissions: product line 403, service-only order 201', async () => {
    expect(codeOf(await create('saleB', w.k.kSale, w.B, [productLine()]))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect((await create('saleB', w.k.kSale)).status).toBe(201);
  });

  it('ktvB and doctor product lines answer 403 PERMISSION_DENIED', async () => {
    for (const key of ['ktvB', 'doctor'] as const)
      expect(codeOf(await create(key, w.k.kB, w.B, [productLine()]))).toBe('403 PERMISSION_DENIED');
  });

  it('mgrB with inventory coverage {B} ordering at branch C answers 404', async () => {
    expect(codeOf(await create('mgrB', w.k.kC, w.C, [productLine()]))).toBe('404 NOT_FOUND');
  });

  it('a tenant without an inventory plan answers 403 INVENTORY_DISABLED; kB is still a 404 for it', async () => {
    expect(codeOf(await create('ownerT2', w.k.kForeign, w.B, [productLine()]))).toBe(
      '403 INVENTORY_DISABLED',
    );
    expect(codeOf(await create('ownerT2', w.k.kB, w.B))).toBe('404 NOT_FOUND');
  });

  it.each([
    { name: 'another tenant product', id: () => foreignProductId },
    { name: 'consumable product', id: () => consumableId },
    { name: 'archived product', id: () => archivedId },
    { name: 'unknown product', id: () => uuidv7() },
  ])('$name answers 422 ORDER_PRODUCT_UNAVAILABLE', async ({ id }) => {
    expect(codeOf(await create('owner', w.k.kB, w.B, [productLine(id())]))).toBe(
      '422 ORDER_PRODUCT_UNAVAILABLE',
    );
  });

  it.each<{ name: string; items: () => unknown[] }>([
    { name: 'quantity 0', items: () => [productLine(retailId, 0)] },
    { name: 'quantity 1000', items: () => [productLine(retailId, 1000)] },
    { name: 'quantity 1.5', items: () => [productLine(retailId, 1.5)] },
    {
      name: 'duplicate productId',
      items: () => [productLine(retailId, 1), productLine(retailId, 2)],
    },
    { name: 'quantity on a service line', items: () => [{ ...serviceLine(), quantity: 2 }] },
    {
      name: 'line total above the maximum',
      items: () => [productLine(retailId, 2, 1_073_741_824)],
    },
  ])('$name answers 400', async ({ items }) => {
    expect(codeOf(await create('owner', w.k.kB, w.B, items()))).toBe('400 BAD_REQUEST');
  });

  it.each([1, 999])('quantity %i is accepted', async (quantity) => {
    const created = await create('owner', w.k.kB, w.B, [productLine(retailId, quantity, 1000)]);
    expect(created.status, created.text).toBe(201);
    expect(customerOrderSchema.parse(json(created.text)).totalVnd).toBe(quantity * 1000);
  });

  it('keeps the price sent when sale_price_vnd changes later; a product without a price is sellable', async () => {
    const created = await create('owner', w.k.kB, w.B, [productLine(retailId, 1, 70_000)]);
    const order = customerOrderSchema.parse(json(created.text));
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE products SET sale_price_vnd = 1 WHERE id = ${retailId}`),
    );
    const listed = customerOrderListSchema.parse(json((await list('owner', w.k.kB)).text));
    expect(listed.items.find((item) => item.id === order.id)?.items[0]?.unitPriceVnd).toBe(70_000);
    const noPrice = await create('owner', w.k.kB, w.B, [productLine(noPriceId, 1, 5000)]);
    expect(noPrice.status, noPrice.text).toBe(201);
  });

  it('posts one sale_issue document with its movements for a product order', async () => {
    const created = await create('owner', w.k.kB, w.B, [productLine(retailId, 3, 1000)]);
    expect(created.status, created.text).toBe(201);
    const rows = await saleRowsOf(w.ta, customerOrderSchema.parse(json(created.text)).id);
    expect(rows.documents).toHaveLength(1);
    expect(rows.documents[0]).toMatchObject({ kind: 'sale_issue', source: 'manual' });
    expect(rows.movements).toEqual([{ lotCode: 'L1', quantity: -3, kind: 'sale_issue' }]);
    expect(rows.items).toEqual([{ productId: retailId, costTotalVnd: '36000' }]);
  });

  it('a service-only order writes no stock movement or stock document', async () => {
    const before = await stockCounts();
    expect((await create('owner', w.k.kB)).status).toBe(201);
    expect(await stockCounts()).toEqual(before);
  });
});

describe('customer order routes', () => {
  it('owner creates, lists and cancels an order of kB (201/200/200, no-store)', async () => {
    const created = await create('owner', w.k.kB);
    expect(created.status, created.text).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const order = customerOrderSchema.parse(json(created.text));
    expect(order.status).toBe('active');
    expect(order.branchId).toBe(w.B);
    expect(order.createdBy).toBe(w.actors.owner.userId);
    expect(order.items).toMatchObject([{ kind: 'service', serviceId, unitPriceVnd: 100_000 }]);
    expect(order.totalVnd).toBe(100_000);

    const listed = await list('owner', w.k.kB);
    expect(listed.status, listed.text).toBe(200);
    expect(listed.headers['cache-control']).toBe('no-store');
    const page = customerOrderListSchema.parse(json(listed.text));
    expect(page.items.map((item) => item.id)).toContain(order.id);

    const cancelled = await cancel('owner', w.k.kB, order.id);
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(cancelled.headers['cache-control']).toBe('no-store');
    const after = customerOrderSchema.parse(json(cancelled.text));
    expect(after.status).toBe('cancelled');
    expect(after.cancelReason).toBe(REASON);
    expect(after.version).toBe(2);
  });

  it.each([
    ['mgrB', 'kB'],
    ['saleB', 'kSale'],
  ] as const)(
    '%s creates, lists and cancels an order of %s (201/200/200, no-store)',
    async (key, customer) => {
      const customerId = w.k[customer];
      const created = await create(key, customerId);
      expect(created.status, created.text).toBe(201);
      expect(created.headers['cache-control']).toBe('no-store');
      const order = customerOrderSchema.parse(json(created.text));

      const listed = await list(key, customerId);
      expect(listed.status, listed.text).toBe(200);
      expect(listed.headers['cache-control']).toBe('no-store');
      expect(
        customerOrderListSchema.parse(json(listed.text)).items.map((item) => item.id),
      ).toContain(order.id);

      const cancelled = await cancel(key, customerId, order.id);
      expect(cancelled.status, cancelled.text).toBe(200);
      expect(cancelled.headers['cache-control']).toBe('no-store');
      expect(customerOrderSchema.parse(json(cancelled.text)).status).toBe('cancelled');
    },
  );

  it('saleB on kB answers 404 (list and create)', async () => {
    expect(codeOf(await list('saleB', w.k.kB))).toBe('404 NOT_FOUND');
    expect(codeOf(await create('saleB', w.k.kB))).toBe('404 NOT_FOUND');
  });

  it('ktvB and doctor POSTs answer 403 PERMISSION_DENIED; ktvB lists kB 200 and kC 404', async () => {
    for (const key of ['ktvB', 'doctor'] as const) {
      expect(codeOf(await create(key, w.k.kB))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await cancel(key, w.k.kB, uuidv7()))).toBe('403 PERMISSION_DENIED');
    }
    expect((await list('ktvB', w.k.kB)).status).toBe(200);
    expect(codeOf(await list('ktvB', w.k.kC))).toBe('404 NOT_FOUND');
  });

  it('out of scope, another tenant, malformed ids and another customer order give the same 404 body', async () => {
    const order = customerOrderSchema.parse(json((await create('owner', w.k.kB)).text));
    const otherOrder = customerOrderSchema.parse(json((await create('owner', w.k.kC)).text));

    const listMisses = [
      await list('ownerT2', w.k.kB),
      await list('owner', w.k.kForeign),
      await list('owner', 'not-a-uuid'),
    ];
    for (const reply of listMisses) expect(reply.status, reply.text).toBe(404);
    const listBodies = listMisses.map((reply) => problemOf(reply.text));
    for (const body of listBodies.slice(1)) expect(body).toEqual(listBodies[0]);

    const cancelMisses = [
      await cancel('ownerT2', w.k.kB, order.id),
      await cancel('owner', w.k.kForeign, uuidv7()),
      await cancel('owner', w.k.kB, 'not-a-uuid'),
      await cancel('owner', w.k.kB, uuidv7()),
      await cancel('owner', w.k.kB, otherOrder.id),
    ];
    for (const reply of cancelMisses) expect(reply.status, reply.text).toBe(404);
    const cancelBodies = cancelMisses.map((reply) => problemOf(reply.text));
    for (const body of cancelBodies.slice(1)) expect(body).toEqual(cancelBodies[0]);
  });

  it('bad body, cursor and limit answer 400; 0 and 21 lines answer 400', async () => {
    expect(codeOf(await create('owner', w.k.kB, w.B, []))).toBe('400 BAD_REQUEST');
    expect(
      codeOf(
        await create(
          'owner',
          w.k.kB,
          w.B,
          Array.from({ length: 21 }, () => serviceLine()),
        ),
      ),
    ).toBe('400 BAD_REQUEST');
    expect(codeOf(await request(w, 'owner', 'POST', `/customers/${w.k.kB}/orders`, {}))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await list('owner', w.k.kB, '?cursor=not-a-cursor'))).toBe('400 BAD_REQUEST');
    expect(codeOf(await list('owner', w.k.kB, '?limit=0'))).toBe('400 BAD_REQUEST');
    expect(codeOf(await list('owner', w.k.kB, '?limit=51'))).toBe('400 BAD_REQUEST');
  });

  it('package line, unknown service and a second cancel answer 422/422/409 with their codes', async () => {
    const pkg = await create('owner', w.k.kB, w.B, [
      { kind: 'package', customerPackageId: uuidv7(), unitPriceVnd: 100 },
    ]);
    expect(codeOf(pkg)).toBe('422 ORDER_CUSTOMER_MISMATCH');
    const unknown = await create('owner', w.k.kB, w.B, [serviceLine(uuidv7())]);
    expect(codeOf(unknown)).toBe('422 ORDER_SERVICE_UNAVAILABLE');
    const order = customerOrderSchema.parse(json((await create('owner', w.k.kB)).text));
    expect((await cancel('owner', w.k.kB, order.id)).status).toBe(200);
    expect(codeOf(await cancel('owner', w.k.kB, order.id))).toBe('409 ORDER_NOT_EDITABLE');
  });

  it('denies saleB create after customer.order is deleted from the sale role (last)', async () => {
    expect((await create('saleB', w.k.kSale)).status).toBe(201);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions
        WHERE tenant_id = ${w.ta} AND permission_key = 'customer.order'
          AND role_id = (
            SELECT role_id FROM user_branch_roles
            WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.saleB.userId}
          )`),
    );
    expect(codeOf(await create('saleB', w.k.kSale))).toBe('403 PERMISSION_DENIED');
  });
});
