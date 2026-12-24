// S25-03c: a product order posts one `sale_issue` document (FEFO lots, line cost) in the order's
// transaction; a short product refuses the whole order. Real HTTP, spa_app under RLS. Every test
// uses its own product so the shared default warehouse of branch B never couples two cases.
import { customerOrderSchema, problemSchema } from '@spamkt/shared';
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
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';
import {
  balanceOf,
  saleRowsOf,
  seedProduct,
  seedStock,
  seedWarehouse,
  writeCounts,
} from './sale-stock-fixture.js';

let w: ProfileWorld;
let serviceId: string;
let ownerId: string;
let defaultB: string;

const sell = (
  key: Key,
  customerId: string,
  branchId: string,
  lines: { productId: string; quantity: number }[],
  warehouseId?: string,
) =>
  request(w, key, 'POST', `/customers/${customerId}/orders`, {
    branchId,
    items: lines.map((line) => ({ kind: 'product', ...line, unitPriceVnd: 150_000 })),
    ...(warehouseId === undefined ? {} : { warehouseId }),
  });
const orderOf = (reply: { status: number; text: string }) => {
  expect(reply.status, reply.text).toBe(201);
  return customerOrderSchema.parse(json(reply.text));
};
const newProduct = () => seedProduct(w.ta, ownerId);
const stock = (
  warehouseId: string,
  productId: string,
  lots: Parameters<typeof seedStock>[2]['lots'],
) => seedStock(w.ta, ownerId, { warehouseId, productId, lots });
const archive = (warehouseId: string) =>
  withTenant(w.ta, (tx) =>
    tx.execute(sql`UPDATE warehouses SET status = 'archived', archived_at = now(), is_default = false
      WHERE id = ${warehouseId}::uuid`),
  );

beforeAll(async () => {
  w = await buildProfileWorld('sale-issue');
  ownerId = w.actors.owner.userId;
  serviceId = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, 'Treatment', 30, 0)`),
  );
  const planId = await createTestPlan(3, 10, { features: ['inventory'] });
  await insertSubscription(w.ta, { planId, branchQuota: 3, userQuota: 10 });
  await insertSubscription(w.tb, { planId, branchQuota: 3, userQuota: 10 });
  defaultB = await seedWarehouse(w.ta, { branchId: w.B, name: 'Default B', isDefault: true });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('sale_issue of a product order', () => {
  it('owner sells 2 from lot L1 (cost 12000): one document, balance -2, cost 24000, no cost in the body', async () => {
    const productId = await newProduct();
    await stock(defaultB, productId, [{ lotCode: 'L1', quantity: '10', unitCostVnd: 12_000 }]);
    const created = await sell('owner', w.k.kB, w.B, [{ productId, quantity: 2 }]);
    const order = orderOf(created);
    expect(created.text).not.toContain('costTotalVnd');
    const rows = await saleRowsOf(w.ta, order.id);
    expect(rows.documents).toHaveLength(1);
    expect(rows.documents[0]).toMatchObject({
      kind: 'sale_issue',
      source: 'manual',
      customerOrderId: order.id,
    });
    expect(rows.movements).toEqual([{ lotCode: 'L1', quantity: -2, kind: 'sale_issue' }]);
    expect(rows.items).toEqual([{ productId, costTotalVnd: '24000' }]);
    expect(await balanceOf(w.ta, defaultB, productId)).toBe(8);
  });

  it('FEFO: nearest expiry first, no expiry last, expired lots skipped', async () => {
    const productId = await newProduct();
    await stock(defaultB, productId, [
      { lotCode: 'F-NONE', quantity: '1' },
      { lotCode: 'F-2031', quantity: '1', expiryDate: '2031-01-01' },
      { lotCode: 'F-2030', quantity: '1', expiryDate: '2030-01-01' },
      { lotCode: 'F-2020', quantity: '5', expiryDate: '2020-01-01' },
    ]);
    const order = orderOf(await sell('owner', w.k.kB, w.B, [{ productId, quantity: 3 }]));
    const rows = await saleRowsOf(w.ta, order.id);
    expect(rows.movements.map((movement) => movement.lotCode)).toEqual([
      'F-2030',
      'F-2031',
      'F-NONE',
    ]);
    expect(await balanceOf(w.ta, defaultB, productId)).toBe(5);
  });

  it('prices a line over two lots (1@10000 + 2@12500 = 35000); an unpriced lot or the empty lot gives null', async () => {
    const priced = await newProduct();
    await stock(defaultB, priced, [
      { lotCode: 'C-1', quantity: '1', expiryDate: '2030-01-01', unitCostVnd: 10_000 },
      { lotCode: 'C-2', quantity: '5', expiryDate: '2031-01-01', unitCostVnd: 12_500 },
    ]);
    const noCost = await newProduct();
    await stock(defaultB, noCost, [{ lotCode: 'C-NOCOST', quantity: '5' }]);
    const empty = await newProduct();
    await stock(defaultB, empty, [{ lotCode: '', quantity: '5' }]);
    const order = orderOf(
      await sell('owner', w.k.kB, w.B, [
        { productId: priced, quantity: 3 },
        { productId: noCost, quantity: 1 },
        { productId: empty, quantity: 2 },
      ]),
    );
    const rows = await saleRowsOf(w.ta, order.id);
    const costOf = (productId: string) =>
      rows.items.find((item) => item.productId === productId)?.costTotalVnd;
    expect(costOf(priced)).toBe('35000');
    expect(costOf(noCost)).toBeNull();
    expect(costOf(empty)).toBeNull();
    expect(rows.documents).toHaveLength(1);
  });

  it('splits one line over three lots into three ledger lines', async () => {
    const productId = await newProduct();
    await stock(defaultB, productId, [
      { lotCode: 'S-1', quantity: '1' },
      { lotCode: 'S-2', quantity: '1' },
      { lotCode: 'S-3', quantity: '1' },
    ]);
    const order = orderOf(await sell('owner', w.k.kB, w.B, [{ productId, quantity: 3 }]));
    expect((await saleRowsOf(w.ta, order.id)).movements).toHaveLength(3);
  });

  it('refuses an order that needs more than 200 ledger lines with 422 ORDER_TOO_MANY_LOTS', async () => {
    const productId = await newProduct();
    const lot = (index: number) => ({
      lotCode: `T-${String(index).padStart(3, '0')}`,
      quantity: '1',
    });
    await stock(
      defaultB,
      productId,
      Array.from({ length: 150 }, (_, index) => lot(index)),
    );
    await stock(
      defaultB,
      productId,
      Array.from({ length: 51 }, (_, index) => lot(150 + index)),
    );
    const before = await writeCounts(w.ta);
    expect(codeOf(await sell('owner', w.k.kB, w.B, [{ productId, quantity: 201 }]))).toBe(
      '422 ORDER_TOO_MANY_LOTS',
    );
    expect(await writeCounts(w.ta)).toEqual(before);
  }, 60_000);

  it('a service-only order posts no stock document and needs no inventory permission', async () => {
    const before = await writeCounts(w.ta);
    const created = await request(w, 'saleB', 'POST', `/customers/${w.k.kSale}/orders`, {
      branchId: w.B,
      items: [{ kind: 'service', serviceId, unitPriceVnd: 100_000 }],
    });
    orderOf(created);
    const after = await writeCounts(w.ta);
    expect(after.documents).toBe(before.documents);
    expect(after.movements).toBe(before.movements);
    expect(after.orders).toBe(before.orders + 1);
  });
});

describe('shortage', () => {
  it('refuses the whole order with 422 ORDER_INSUFFICIENT_STOCK and writes nothing', async () => {
    const short = await newProduct();
    await stock(defaultB, short, [{ lotCode: 'X-1', quantity: '1' }]);
    const fine = await newProduct();
    await stock(defaultB, fine, [{ lotCode: 'X-2', quantity: '10' }]);
    const before = await writeCounts(w.ta);
    const reply = await sell('owner', w.k.kB, w.B, [
      { productId: short, quantity: 2 },
      { productId: fine, quantity: 1 },
    ]);
    expect(reply.status, reply.text).toBe(422);
    const problem = problemSchema.parse(json(reply.text));
    expect(problem.code).toBe('ORDER_INSUFFICIENT_STOCK');
    expect(problem.details?.shortages).toHaveLength(1);
    expect(problem.details?.shortages?.[0]).toMatchObject({
      productId: short,
      requested: 2,
      available: '1.000',
    });
    expect(await writeCounts(w.ta)).toEqual(before);
    expect(await balanceOf(w.ta, defaultB, fine)).toBe(10);
  });

  it('lists other in-scope warehouses that could cover it; never the chosen, archived, expired-only or out-of-scope', async () => {
    const productId = await newProduct();
    const extraB = await seedWarehouse(w.ta, { branchId: w.B, name: 'Aaa extra B' });
    const archivedB = await seedWarehouse(w.ta, { branchId: w.B, name: 'Bbb archived B' });
    const expiredB = await seedWarehouse(w.ta, { branchId: w.B, name: 'Ccc expired B' });
    const thin = await seedWarehouse(w.ta, { branchId: w.B, name: 'Ddd thin B' });
    const extraC = await seedWarehouse(w.ta, { branchId: w.C, name: 'Zzz extra C' });
    await stock(defaultB, productId, [{ lotCode: 'G-1', quantity: '1' }]);
    await stock(extraB, productId, [{ lotCode: 'G-2', quantity: '5' }]);
    await stock(archivedB, productId, [{ lotCode: 'G-3', quantity: '5' }]);
    await archive(archivedB);
    await stock(expiredB, productId, [{ lotCode: 'G-4', quantity: '5', expiryDate: '2020-01-01' }]);
    await stock(thin, productId, [{ lotCode: 'G-5', quantity: '1' }]);
    await stock(extraC, productId, [{ lotCode: 'G-6', quantity: '5' }]);
    const others = async (key: Key) => {
      const reply = await sell(key, w.k.kB, w.B, [{ productId, quantity: 2 }]);
      expect(reply.status, reply.text).toBe(422);
      return problemSchema
        .parse(json(reply.text))
        .details?.shortages?.[0]?.otherWarehouses.map((warehouse) => warehouse.warehouseId);
    };
    expect(await others('mgrB')).toEqual([extraB]);
    expect(await others('owner')).toEqual([extraB, extraC]);
  });
});

describe('warehouse choice', () => {
  it('an explicit warehouse of the order branch is used instead of the default', async () => {
    const productId = await newProduct();
    const chosen = await seedWarehouse(w.ta, { branchId: w.B, name: 'Chosen B' });
    await stock(chosen, productId, [{ lotCode: 'W-1', quantity: '4' }]);
    const order = orderOf(await sell('owner', w.k.kB, w.B, [{ productId, quantity: 1 }], chosen));
    expect((await saleRowsOf(w.ta, order.id)).documents).toHaveLength(1);
    expect(await balanceOf(w.ta, chosen, productId)).toBe(3);
  });

  it('a warehouse of another branch, unknown, of another tenant or archived answers 422 ORDER_WAREHOUSE_UNAVAILABLE', async () => {
    const productId = await newProduct();
    const otherBranch = await seedWarehouse(w.ta, { branchId: w.C, name: 'Other branch' });
    const foreign = await seedWarehouse(w.tb, { branchId: null, name: 'Foreign tenant' });
    const archived = await seedWarehouse(w.ta, {
      branchId: w.B,
      name: 'Archived B',
      archived: true,
    });
    const before = await writeCounts(w.ta);
    for (const warehouseId of [otherBranch, uuidv7(), foreign, archived])
      expect(
        codeOf(await sell('owner', w.k.kB, w.B, [{ productId, quantity: 1 }], warehouseId)),
      ).toBe('422 ORDER_WAREHOUSE_UNAVAILABLE');
    expect(await writeCounts(w.ta)).toEqual(before);
  });

  it('a branch without a default warehouse answers 422 ORDER_WAREHOUSE_REQUIRED', async () => {
    const productId = await newProduct();
    await seedWarehouse(w.ta, { branchId: w.C, name: 'Not default C' });
    expect(codeOf(await sell('owner', w.k.kC, w.C, [{ productId, quantity: 1 }]))).toBe(
      '422 ORDER_WAREHOUSE_REQUIRED',
    );
  });
});

describe('permissions', () => {
  it('owner 201; mgrB at B 201; saleB 403; mgrB at branch C 404; tenant B 404', async () => {
    const productId = await newProduct();
    await stock(defaultB, productId, [{ lotCode: 'P-1', quantity: '10' }]);
    orderOf(await sell('owner', w.k.kB, w.B, [{ productId, quantity: 1 }]));
    orderOf(await sell('mgrB', w.k.kB, w.B, [{ productId, quantity: 1 }]));
    expect(codeOf(await sell('saleB', w.k.kSale, w.B, [{ productId, quantity: 1 }]))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await sell('mgrB', w.k.kC, w.C, [{ productId, quantity: 1 }]))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await sell('ownerT2', w.k.kB, w.B, [{ productId, quantity: 1 }]))).toBe(
      '404 NOT_FOUND',
    );
    expect(await balanceOf(w.ta, defaultB, productId)).toBe(8);
  });
});
