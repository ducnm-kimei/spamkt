// S33-03c (POST) and S33-05a (GET): /customers/:id/orders/:oid/returns over real HTTP, spa_app under RLS. Restocked goods
// go back to the lots they were sold from, discarded goods and services leave the stock alone, each
// valued line becomes a balance grant, and the order, its money and the revenue never change. Every
// test uses its own customer and product, so no two cases share a balance.
import {
  customerOrderSchema,
  type OrderReturnList,
  orderReturnListSchema,
  orderReturnSchema,
  revenueReportSchema,
  type RevenueReport,
  PLAN_FEATURE_CUSTOMER_APP,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { postGrant } from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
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
import { seedProduct, seedStock, seedWarehouse } from './sale-stock-fixture.js';

let w: ProfileWorld;
let ownerId: string;
let serviceId: string;
const warehouseOf = new Map<string, string>();

const REASON = 'zz-return-reason-marker';
const UNIT = 150_000;
const SERVICE_PRICE = 200_000;
const TOTAL = 3 * UNIT + SERVICE_PRICE;
const ROUNDS = 10;

type Reply = { status: number; text: string };
type Line = {
  orderItemId: string;
  quantity: number;
  valueVnd: number;
  handling?: 'restock' | 'discard' | null;
};

const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;

async function newCustomer(): Promise<string> {
  const id = uuidv7();
  await inTenant(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${w.ta}, 'manual')`,
  );
  return id;
}

interface Sold {
  customerId: string;
  orderId: string;
  branchId: string;
  productId: string;
  productItem: string;
  serviceItem: string;
}

/** An unpaid order: 3 of a fresh product (sold from lots L1: 2 and L2: 1) and one service. */
async function sell(opts: { customerId?: string; branchId?: string } = {}): Promise<Sold> {
  const customerId = opts.customerId ?? (await newCustomer());
  const branchId = opts.branchId ?? w.B;
  const productId = await seedProduct(w.ta, ownerId);
  await seedStock(w.ta, ownerId, {
    warehouseId: warehouseOf.get(branchId)!,
    productId,
    lots: [
      { lotCode: 'L1', quantity: '2', expiryDate: '2030-01-01', unitCostVnd: 10_000 },
      { lotCode: 'L2', quantity: '5', expiryDate: '2031-01-01', unitCostVnd: 12_000 },
    ],
  });
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/orders`, {
    branchId,
    items: [
      { kind: 'product', productId, quantity: 3, unitPriceVnd: UNIT },
      { kind: 'service', serviceId, unitPriceVnd: SERVICE_PRICE },
    ],
  });
  expect(reply.status, reply.text).toBe(201);
  const order = customerOrderSchema.parse(json(reply.text));
  const itemOf = (kind: string) => order.items.find((item) => item.kind === kind)!.id;
  return {
    customerId,
    orderId: order.id,
    branchId,
    productId,
    productItem: itemOf('product'),
    serviceItem: itemOf('service'),
  };
}

/** Collects money for the order (general when `orderId` is null) and returns the payment id. */
async function pay(
  o: Pick<Sold, 'customerId' | 'branchId'> & { orderId: string | null },
  amountVnd = TOTAL,
  method = 'cash',
): Promise<string> {
  const reply = await request(w, 'owner', 'POST', `/customers/${o.customerId}/payments`, {
    branchId: o.branchId,
    amountVnd,
    method,
    orderId: o.orderId,
  });
  expect(reply.status, reply.text).toBe(201);
  return json(reply.text).id as string;
}

async function paid(opts: { customerId?: string; branchId?: string } = {}): Promise<Sold> {
  const o = await sell(opts);
  await pay(o);
  return o;
}

const newKey = () => `ret-${uuidv7()}`;
/** `key: null` sends no Idempotency-Key. */
const giveBack = (
  o: Pick<Sold, 'customerId' | 'orderId'>,
  lines: Line[],
  opts: { as?: Key; key?: string | null; reason?: string } = {},
) => {
  const key = opts.key === undefined ? newKey() : opts.key;
  return request(
    w,
    opts.as ?? 'owner',
    'POST',
    `/customers/${o.customerId}/orders/${o.orderId}/returns`,
    { reason: opts.reason ?? REASON, lines },
    key === null ? [] : [['idempotency-key', key]],
  );
};
const returned = (reply: Reply, status: 200 | 201 = 201) => {
  expect(reply.status, reply.text).toBe(status);
  return orderReturnSchema.parse(json(reply.text));
};
const restock = (o: Sold, quantity = 1, valueVnd = 120_000): Line => ({
  orderItemId: o.productItem,
  quantity,
  valueVnd,
  handling: 'restock',
});
const discard = (o: Sold, quantity = 1, valueVnd = 50_000): Line => ({
  orderItemId: o.productItem,
  quantity,
  valueVnd,
  handling: 'discard',
});
const service = (o: Sold, valueVnd = 80_000): Line => ({
  orderItemId: o.serviceItem,
  quantity: 1,
  valueVnd,
});
const cancel = (o: Sold, body: Record<string, unknown> = {}) =>
  request(w, 'owner', 'POST', `/customers/${o.customerId}/orders/${o.orderId}/cancel`, {
    reason: 'Khach doi y',
    ...body,
  });
const reversePayment = (o: Sold, paymentId: string, as: Key = 'owner') =>
  request(w, as, 'POST', `/customers/${o.customerId}/payments/${paymentId}/reverse`, {
    reason: 'Ghi nham',
  });

const lotsOf = async (o: Sold) =>
  Object.fromEntries(
    (
      await inTenant<{ lot: string; quantity: number }>(sql`SELECT lot_code AS lot,
        quantity::float8 AS quantity FROM stock_balances WHERE product_id = ${o.productId}::uuid`)
    ).map((row) => [row.lot, row.quantity]),
  );
/** Balances whose quantity differs from the sum of their movements (must be none). */
const driftOf = (o: Sold) =>
  inTenant(sql`SELECT b.lot_code FROM stock_balances b
    WHERE b.product_id = ${o.productId}::uuid AND b.quantity <> coalesce((
      SELECT sum(m.quantity) FROM stock_movements m WHERE m.warehouse_id = b.warehouse_id
        AND m.product_id = b.product_id AND m.lot_code = b.lot_code), 0)`);
const grantsOf = (o: Sold) =>
  inTenant<{
    id: string;
    source: string;
    amount: number;
    expiresOn: string | null;
    branchId: string;
    reason: string;
  }>(sql`SELECT id::text AS id, grant_source AS source, amount_vnd::float8 AS amount,
      expires_on::text AS "expiresOn", branch_id::text AS "branchId", reason
    FROM customer_payments WHERE kind = 'grant' AND customer_id = ${o.customerId}::uuid
    ORDER BY amount_vnd DESC, id`);
const returnDocumentsOf = (o: Sold) =>
  inTenant<{ id: string; warehouseId: string }>(sql`SELECT id::text AS id,
      warehouse_id::text AS "warehouseId" FROM stock_documents
    WHERE kind = 'sale_return' AND customer_order_id = ${o.orderId}::uuid ORDER BY id`);
const returnRowsOf = (o: Sold) =>
  inTenant(sql`SELECT r.id::text AS id, r.quantity, r.grant_id::text AS "grantId"
    FROM customer_order_returns r JOIN customer_order_items i ON i.id = r.order_item_id
    WHERE i.order_id = ${o.orderId}::uuid ORDER BY r.id`);
/** The order, its lines and the money really collected: a return must never touch them. */
const saleOf = async (o: Sold) => ({
  order: await inTenant(sql`SELECT status, version, updated_at::text AS "updatedAt"
    FROM customer_orders WHERE id = ${o.orderId}::uuid`),
  items: await inTenant(sql`SELECT id::text AS id, quantity, unit_price_vnd::text AS price,
      cost_total_vnd::text AS cost
    FROM customer_order_items WHERE order_id = ${o.orderId}::uuid ORDER BY id`),
  money: await inTenant(sql`SELECT id::text AS id, kind, amount_vnd::text AS amount
    FROM customer_payments WHERE customer_id = ${o.customerId}::uuid
      AND kind IN ('payment', 'reversal', 'credit') ORDER BY id`),
});
const auditsOf = (o: Sold) =>
  inTenant<{ action: string; objectId: string; after: Record<string, unknown> }>(sql`
    SELECT action, object_id::text AS "objectId", after FROM audit_logs
    WHERE (action = 'customer.order_returned' AND object_id = ${o.orderId}::uuid)
      OR (action = 'customer.balance_granted' AND after->>'customerId' = ${o.customerId})
      OR (action = 'inventory.document_posted' AND after->>'customerOrderId' = ${o.orderId}
        AND after->>'kind' = 'sale_return')
    ORDER BY action, id`);
/** Everything a refused, failed or replayed call must leave as it was. */
const stateOf = async (o: Sold) => ({
  sale: await saleOf(o),
  lots: await lotsOf(o),
  grants: await grantsOf(o),
  returns: await returnRowsOf(o),
  documents: await returnDocumentsOf(o),
  audits: await auditsOf(o),
});
async function refused(o: Sold, code: string, call: () => Promise<Reply>): Promise<void> {
  const before = await stateOf(o);
  expect(codeOf(await call())).toBe(code);
  expect(await stateOf(o)).toEqual(before);
}
async function revenueToday(): Promise<RevenueReport> {
  const [day] = await inTenant<{ today: string }>(
    sql`SELECT ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS today`,
  );
  const path = `/reports/revenue?from=${day!.today}&to=${day!.today}`;
  const reply = await request(w, 'owner', 'GET', path);
  expect(reply.status, reply.text).toBe(200);
  return revenueReportSchema.parse(json(reply.text));
}
const grantRefund = (key: Key, scope: 'all' | 'branch') =>
  inTenant(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
    SELECT tenant_id, role_id, 'customer.refund', ${scope} FROM user_branch_roles
    WHERE tenant_id = ${w.ta} AND user_id = ${w.actors[key].userId}`);

beforeAll(async () => {
  w = await buildProfileWorld('order-returns');
  ownerId = w.actors.owner.userId;
  const planId = await createTestPlan(3, 10, {
    features: ['inventory', PLAN_FEATURE_CUSTOMER_APP],
  });
  for (const tenantId of [w.ta, w.tb])
    await insertSubscription(tenantId, { planId, branchQuota: 3, userQuota: 10 });
  for (const branchId of [w.B, w.C])
    warehouseOf.set(
      branchId,
      await seedWarehouse(w.ta, { branchId, name: `Kho ${branchId}`, isDefault: true }),
    );
  serviceId = uuidv7();
  await inTenant(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
    VALUES (${serviceId}, ${w.ta}, 'Treatment', 30, 0)`);
  await inTenant(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
    VALUES (${w.ta}, ${w.B}, ${serviceId}) ON CONFLICT DO NOTHING`);
  // editB: refunds at branch B without any inventory permission. viewAll: refunds everywhere, taken
  // away again by the revocation test.
  await grantRefund('editB', 'branch');
  await grantRefund('viewAll', 'all');
}, 60_000);

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('what a return writes', () => {
  it('restock: the goods go back to the first lot sold, the customer gets a grant, the sale stays', async () => {
    const o = await paid();
    expect(await lotsOf(o)).toEqual({ L1: 0, L2: 4 });
    const [sale, revenue] = [await saleOf(o), await revenueToday()];
    const answer = returned(await giveBack(o, [restock(o)]));
    expect(await lotsOf(o)).toEqual({ L1: 1, L2: 4 });
    expect(await driftOf(o)).toEqual([]);
    const grants = await grantsOf(o);
    expect(grants).toEqual([
      {
        id: expect.any(String),
        source: 'product_return',
        amount: 120_000,
        expiresOn: null,
        branchId: w.B,
        reason: REASON,
      },
    ]);
    expect(answer).toEqual({
      orderId: o.orderId,
      totalValueVnd: 120_000,
      lines: [
        {
          id: expect.any(String),
          lineNo: 1,
          orderItemId: o.productItem,
          quantity: 1,
          valueVnd: 120_000,
          handling: 'restock',
          grantId: grants[0]!.id,
        },
      ],
    });
    expect(await saleOf(o)).toEqual(sale);
    // Revenue stays; only the product cost drops by the restocked L1 unit (S33-06a).
    const profit = revenue.productProfit!;
    expect(await revenueToday()).toEqual({
      ...revenue,
      productProfit: {
        ...profit,
        costVnd: profit.costVnd - 10_000,
        returnedCostVnd: profit.returnedCostVnd + 10_000,
        grossProfitVnd: profit.grossProfitVnd + 10_000,
      },
    });
  });

  it('discard: a grant, no stock document and the same stock', async () => {
    const o = await paid();
    const lots = await lotsOf(o);
    returned(await giveBack(o, [discard(o)]));
    expect(await lotsOf(o)).toEqual(lots);
    expect(await returnDocumentsOf(o)).toEqual([]);
    expect(await grantsOf(o)).toMatchObject([{ source: 'product_return', amount: 50_000 }]);
  });

  it('one restocked and one discarded unit: one stock document, two grants', async () => {
    const o = await paid();
    const answer = returned(await giveBack(o, [restock(o), discard(o)]));
    expect(answer.totalValueVnd).toBe(170_000);
    expect(await returnDocumentsOf(o)).toHaveLength(1);
    expect(await lotsOf(o)).toEqual({ L1: 1, L2: 4 });
    expect(await driftOf(o)).toEqual([]);
    const grants = await grantsOf(o);
    expect(grants.map((grant) => grant.amount)).toEqual([120_000, 50_000]);
    expect(answer.lines.map((line) => line.grantId)).toEqual(grants.map((grant) => grant.id));
  });

  it('a service: a service_return grant, no stock document', async () => {
    const o = await paid();
    expect(returned(await giveBack(o, [service(o)])).lines[0]).toMatchObject({ handling: null });
    expect(await returnDocumentsOf(o)).toEqual([]);
    expect(await grantsOf(o)).toMatchObject([{ source: 'service_return', amount: 80_000 }]);
  });

  it('value 0 with restock: a stock document, no grant', async () => {
    const o = await paid();
    expect(returned(await giveBack(o, [restock(o, 1, 0)])).lines[0]).toMatchObject({
      grantId: null,
    });
    expect(await returnDocumentsOf(o)).toHaveLength(1);
    expect(await lotsOf(o)).toEqual({ L1: 1, L2: 4 });
    expect(await driftOf(o)).toEqual([]);
    expect(await grantsOf(o)).toEqual([]);
  });

  it('adds up over calls: 2, then 1, then nothing is left to return', async () => {
    const o = await paid();
    returned(await giveBack(o, [restock(o, 2)]));
    expect(await lotsOf(o)).toEqual({ L1: 2, L2: 4 });
    returned(await giveBack(o, [restock(o, 1)]));
    expect(await lotsOf(o)).toEqual({ L1: 2, L2: 5 });
    expect(await driftOf(o)).toEqual([]);
    await refused(o, '409 RETURN_QUANTITY_EXCEEDED', () => giveBack(o, [restock(o)]));
  });
});

describe('which orders can be returned', () => {
  it('refuses an order short of 1 VND, even for a value of 0', async () => {
    const o = await sell();
    await pay(o, TOTAL - 1);
    await refused(o, '409 ORDER_RETURN_UNPAID', () => giveBack(o, [restock(o)]));
    await refused(o, '409 ORDER_RETURN_UNPAID', () => giveBack(o, [restock(o, 1, 0)]));
    await pay(o, 1);
    returned(await giveBack(o, [restock(o)]));
  });

  it('refuses an order whose payment was just reversed', async () => {
    const o = await sell();
    expect((await reversePayment(o, await pay(o))).status).toBe(201);
    await refused(o, '409 ORDER_RETURN_UNPAID', () => giveBack(o, [restock(o)]));
  });

  it('accepts an order paid in full with granted balance', async () => {
    const o = await sell();
    await withTenant(w.ta, (tx) =>
      postGrant(tx, {
        kept: o.customerId,
        branchId: w.B,
        amountVnd: TOTAL,
        source: 'adjustment',
        reason: 'Fixture',
        expiresOn: null,
        orderItemId: null,
        actorUserId: ownerId,
      }),
    );
    await pay(o, TOTAL, 'credit');
    returned(await giveBack(o, [restock(o)]));
  });

  it('refuses a cancelled order', async () => {
    const o = await sell();
    expect((await cancel(o)).status).toBe(200);
    await refused(o, '409 ORDER_NOT_EDITABLE', () => giveBack(o, [restock(o)]));
  });

  it('refuses a package line, a line of another order and a wrong handling', async () => {
    const o = await paid();
    const sale = await request(w, 'owner', 'POST', `/customers/${o.customerId}/package-sales`, {
      package: {
        title: 'Goi',
        branchId: w.B,
        items: [{ serviceId, sessionsIncluded: 3, priceVnd: 300_000 }],
      },
      sale: { branchId: w.B, discountVnd: 0 },
    });
    expect(sale.status, sale.text).toBe(201);
    const packageOrder = customerOrderSchema.parse(json(sale.text).order);
    const line = { quantity: 1, valueVnd: 1_000 };
    expect(
      codeOf(
        await giveBack({ customerId: o.customerId, orderId: packageOrder.id }, [
          { ...line, orderItemId: packageOrder.items[0]!.id },
        ]),
      ),
    ).toBe('422 RETURN_ITEM_NOT_RETURNABLE');
    await refused(o, '422 RETURN_ITEM_NOT_FOUND', () =>
      giveBack(o, [{ ...line, orderItemId: packageOrder.items[0]!.id }]),
    );
    await refused(o, '422 RETURN_HANDLING_INVALID', () =>
      giveBack(o, [{ ...service(o), handling: 'discard' }]),
    );
    await refused(o, '422 RETURN_HANDLING_INVALID', () =>
      giveBack(o, [{ ...line, orderItemId: o.productItem }]),
    );
  });

  it('refuses to restock an archived product with 422, but lets it be discarded', async () => {
    const o = await paid();
    await inTenant(sql`UPDATE products SET status = 'archived', archived_at = now()
      WHERE id = ${o.productId}::uuid`);
    await refused(o, '422 PRODUCT_ARCHIVED', () => giveBack(o, [restock(o)]));
    returned(await giveBack(o, [discard(o)]));
  });
});

describe('Idempotency-Key', () => {
  it('replays the same request with 200 and writes nothing', async () => {
    const o = await paid();
    const key = newKey();
    const first = returned(await giveBack(o, [restock(o)], { key }));
    const state = await stateOf(o);
    expect(returned(await giveBack(o, [restock(o)], { key }), 200)).toEqual(first);
    expect(await stateOf(o)).toEqual(state);
  });

  it('refuses the key for another body with 409', async () => {
    const o = await paid();
    const key = newKey();
    returned(await giveBack(o, [restock(o)], { key }));
    await refused(o, '409 IDEMPOTENCY_KEY_REUSED', () => giveBack(o, [discard(o)], { key }));
  });

  it('is required, and must be printable ASCII without spaces', async () => {
    const o = await paid();
    for (const key of [null, 'a b', 'k'.repeat(101)])
      await refused(o, '400 BAD_REQUEST', () => giveBack(o, [restock(o)], { key }));
  });
});

describe('permissions and scope', () => {
  it('needs customer.refund: 403 before the body is read', async () => {
    const o = await paid({ customerId: w.k.kSale });
    await refused(o, '403 PERMISSION_DENIED', () => giveBack(o, [discard(o)], { as: 'saleB' }));
    await refused(o, '403 PERMISSION_DENIED', () => giveBack(o, [], { as: 'saleB' }));
  });

  it('stops working as soon as the permission is revoked', async () => {
    const o = await paid();
    returned(await giveBack(o, [discard(o)], { as: 'viewAll' }));
    // Straight in the database: a cached grant must not be enough, the service reads it again.
    await inTenant(sql`DELETE FROM role_permissions WHERE permission_key = 'customer.refund'
      AND role_id IN (SELECT role_id FROM user_branch_roles
        WHERE user_id = ${w.actors.viewAll.userId}::uuid)`);
    await refused(o, '403 PERMISSION_DENIED', () => giveBack(o, [discard(o)], { as: 'viewAll' }));
  });

  it('without an inventory permission: restock 403, discard and service 201', async () => {
    const o = await paid({ customerId: w.k.kB });
    await refused(o, '403 PERMISSION_DENIED', () => giveBack(o, [restock(o)], { as: 'editB' }));
    returned(await giveBack(o, [discard(o), service(o)], { as: 'editB' }));
  });

  it('answers 404 for an order of a branch outside the scope', async () => {
    const o = await paid({ customerId: w.k.kB, branchId: w.C });
    // editB refunds at B only; mgrB reads the stock of B only.
    await refused(o, '404 NOT_FOUND', () => giveBack(o, [discard(o)], { as: 'editB' }));
    await refused(o, '404 NOT_FOUND', () => giveBack(o, [restock(o)], { as: 'mgrB' }));
  });

  it("answers the same 404 for another tenant, another customer's order and an unknown order", async () => {
    const o = await paid();
    const other = await newCustomer();
    const unknown = await giveBack({ customerId: o.customerId, orderId: uuidv7() }, [discard(o)]);
    expect(codeOf(unknown)).toBe('404 NOT_FOUND');
    const before = await stateOf(o);
    for (const reply of [
      await giveBack(o, [discard(o)], { as: 'ownerT2' }),
      await giveBack({ customerId: other, orderId: o.orderId }, [discard(o)]),
    ]) {
      expect(reply.status).toBe(404);
      expect(problemOf(reply.text)).toEqual(problemOf(unknown.text));
    }
    expect(await stateOf(o)).toEqual(before);
  });
});

describe('GET returns', () => {
  const read = (o: Pick<Sold, 'customerId' | 'orderId'>, query = '', as: Key = 'owner') =>
    request(w, as, 'GET', `/customers/${o.customerId}/orders/${o.orderId}/returns${query}`);
  const listed = (reply: Reply): OrderReturnList => {
    expect(reply.status, reply.text).toBe(200);
    return orderReturnListSchema.parse(json(reply.text));
  };
  const NOTHING = { returned: [], cancelBlockedBy: null, items: [], nextCursor: null };

  it('is empty for an order without returns, and never cached', async () => {
    const reply = await read(await paid());
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(listed(reply)).toEqual(NOTHING);
  });

  it('adds up the line over two returns, newest first, and says why a cancel is refused', async () => {
    const o = await paid();
    returned(await giveBack(o, [restock(o)]));
    returned(await giveBack(o, [discard(o)], { reason: 'Hop bi mop' }));
    const entry = {
      id: expect.any(String),
      orderItemId: o.productItem,
      quantity: 1,
      actorName: expect.any(String),
      createdAt: expect.any(String),
    };
    expect(listed(await read(o))).toEqual({
      returned: [{ orderItemId: o.productItem, quantity: 2 }],
      cancelBlockedBy: 'returned',
      items: [
        { ...entry, valueVnd: 50_000, handling: 'discard', reason: 'Hop bi mop' },
        { ...entry, valueVnd: 120_000, handling: 'restock', reason: REASON },
      ],
      nextCursor: null,
    });
    expect(codeOf(await cancel(o))).toBe('409 ORDER_NOT_EDITABLE');
  });

  it('a returned service has no handling', async () => {
    const o = await paid();
    returned(await giveBack(o, [service(o)]));
    const list = listed(await read(o));
    expect(list.returned).toEqual([{ orderItemId: o.serviceItem, quantity: 1 }]);
    expect(list.items).toMatchObject([{ orderItemId: o.serviceItem, handling: null }]);
  });

  it('pages without a gap or a repeat, with the full returned count on every page', async () => {
    const o = await paid();
    const made: string[] = [];
    for (let i = 0; i < 3; i += 1)
      made.unshift(returned(await giveBack(o, [discard(o)])).lines[0]!.id);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 1; page <= 3; page += 1) {
      const query: string =
        cursor === null ? '?limit=1' : `?limit=1&cursor=${encodeURIComponent(cursor)}`;
      const list = listed(await read(o, query));
      expect(list.items).toHaveLength(1);
      expect(list.returned).toEqual([{ orderItemId: o.productItem, quantity: 3 }]);
      expect(list.cancelBlockedBy).toBe('returned');
      seen.push(list.items[0]!.id);
      cursor = list.nextCursor;
      expect(cursor === null).toBe(page === 3);
    }
    expect(seen).toEqual(made);
  });

  it('reads a cancelled order: nothing blocks a cancel any more', async () => {
    const o = await sell();
    expect((await cancel(o)).status).toBe(200);
    expect(listed(await read(o))).toEqual(NOTHING);
  });

  it('masks a phone in the reason', async () => {
    const phone = '0912345678';
    const o = await paid();
    returned(await giveBack(o, [discard(o)], { reason: `Goi ${phone} nhe` }));
    const reply = await read(o);
    expect(listed(reply).items[0]!.reason).toMatch(/^Goi .+ nhe$/);
    expect(reply.text).not.toContain(phone);
  });

  it.each(['?limit=0', '?limit=51', '?cursor=hong', '?page=1'])(
    'refuses %s with 400',
    async (q) => {
      expect(codeOf(await read(await sell(), q))).toBe('400 BAD_REQUEST');
    },
  );

  it('needs customer.view only, and stops as soon as it is revoked', async () => {
    const o = await paid();
    returned(await giveBack(o, [discard(o)]));
    expect(codeOf(await read(o, '', 'chatOnly'))).toBe('403 PERMISSION_DENIED');
    // viewPhoneB holds customer.view everywhere and never customer.refund.
    expect(codeOf(await giveBack(o, [discard(o)], { as: 'viewPhoneB' }))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(listed(await read(o, '', 'viewPhoneB')).items).toHaveLength(1);
    // Straight in the database: a cached grant must not be enough, the service reads it again.
    const [revoked] = await inTenant<{ roleId: string }>(sql`DELETE FROM role_permissions
      WHERE permission_key = 'customer.view' AND role_id IN (SELECT role_id FROM user_branch_roles
        WHERE user_id = ${w.actors.viewPhoneB.userId}::uuid)
      RETURNING role_id::text AS "roleId"`);
    try {
      expect(codeOf(await read(o, '', 'viewPhoneB'))).toBe('403 PERMISSION_DENIED');
    } finally {
      await inTenant(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        VALUES (${w.ta}, ${revoked!.roleId}, 'customer.view', 'all')`);
    }
  });

  it('answers the same 404 out of scope, for another tenant, another customer and a bad id', async () => {
    const o = await paid();
    returned(await giveBack(o, [discard(o)]));
    const unknown = await read({ customerId: o.customerId, orderId: uuidv7() });
    expect(codeOf(unknown)).toBe('404 NOT_FOUND');
    for (const reply of [
      // editB views the customers of branch B; this one has no conversation or appointment there.
      await read(o, '', 'editB'),
      await read(o, '', 'ownerT2'),
      await read({ customerId: w.k.kForeign, orderId: o.orderId }, '', 'ownerT2'),
      await read({ customerId: await newCustomer(), orderId: o.orderId }),
      await read({ customerId: o.customerId, orderId: 'not-a-uuid' }),
    ]) {
      expect(reply.status, reply.text).toBe(404);
      expect(problemOf(reply.text)).toEqual(problemOf(unknown.text));
    }
  });

  it('follows a merge: the old and the kept id read the same returns', async () => {
    const o = await paid();
    returned(await giveBack(o, [discard(o)]));
    const kept = await newCustomer();
    await inTenant(sql`UPDATE customers SET merged_into_id = ${kept}, merged_at = now()
      WHERE id = ${o.customerId}`);
    const byKept = listed(await read({ customerId: kept, orderId: o.orderId }));
    expect(byKept.items).toHaveLength(1);
    expect(listed(await read(o))).toEqual(byKept);
  });
});

describe('audit', () => {
  it('records the return, each grant and the stock document, with ids and amounts only', async () => {
    const o = await paid();
    const reply = await giveBack(o, [restock(o), discard(o), service(o, 0)]);
    const answer = returned(reply);
    const [document] = await returnDocumentsOf(o);
    const audits = await auditsOf(o);
    const of = (action: string) => audits.filter((audit) => audit.action === action);
    expect(audits).toHaveLength(4);
    expect(of('customer.order_returned')).toEqual([
      {
        action: 'customer.order_returned',
        objectId: o.orderId,
        after: {
          customerId: o.customerId,
          branchId: w.B,
          totalValueVnd: 170_000,
          stockDocumentId: document!.id,
          lines: answer.lines.map(({ orderItemId, quantity, valueVnd, handling, grantId }) => ({
            orderItemId,
            quantity,
            valueVnd,
            handling,
            grantId,
          })),
        },
      },
    ]);
    const granted = of('customer.balance_granted');
    expect(new Map(granted.map((audit) => [audit.objectId, audit.after]))).toEqual(
      new Map(
        answer.lines
          .filter((line) => line.grantId !== null)
          .map((line) => [
            line.grantId,
            {
              customerId: o.customerId,
              branchId: w.B,
              amountVnd: line.valueVnd,
              source: 'product_return',
              expiresOn: null,
            },
          ]),
      ),
    );
    expect(of('inventory.document_posted')).toEqual([
      {
        action: 'inventory.document_posted',
        objectId: document!.id,
        after: {
          documentId: document!.id,
          kind: 'sale_return',
          source: 'manual',
          lineCount: 1,
          warehouseIds: [warehouseOf.get(w.B)],
          customerOrderId: o.orderId,
        },
      },
    ]);
    const [product] = await inTenant<{ name: string }>(
      sql`SELECT name FROM products WHERE id = ${o.productId}::uuid`,
    );
    for (const text of [reply.text, JSON.stringify(audits)]) {
      expect(text).not.toMatch(/reason|cost/i);
      expect(text).not.toContain(REASON);
      expect(text).not.toContain(product!.name);
    }
    expect(w.logs.join('')).not.toContain(REASON);
  });

  it.each(['customer.order_returned', 'customer.balance_granted', 'inventory.document_posted'])(
    'leaves nothing behind when recording %s fails',
    async (action) => {
      const o = await paid();
      const writer = w.server.app.get(AuditWriter);
      const record = writer.record.bind(writer);
      await refused(o, '500 INTERNAL_ERROR', async () => {
        const spy = vi
          .spyOn(writer, 'record')
          .mockImplementation((tx, entry) =>
            entry.action === action ? Promise.reject(new Error('INJECTED')) : record(tx, entry),
          );
        try {
          return await giveBack(o, [restock(o)]);
        } finally {
          spy.mockRestore();
        }
      });
    },
  );
});

describe('concurrency and what a return locks', () => {
  it('lets one of two returns of 2 out of 3 through', async () => {
    const o = await paid();
    const replies = await Promise.all([giveBack(o, [restock(o, 2)]), giveBack(o, [restock(o, 2)])]);
    expect(replies.map(codeOf).sort()).toEqual(['201', '409 RETURN_QUANTITY_EXCEEDED']);
    expect(await lotsOf(o)).toEqual({ L1: 2, L2: 4 });
    expect(await driftOf(o)).toEqual([]);
    expect(await grantsOf(o)).toHaveLength(1);
  });

  it.each([
    { name: 'a restocked product', line: (o: Sold) => restock(o) },
    { name: 'a discarded product', line: (o: Sold) => discard(o) },
    { name: 'a service only', line: (o: Sold) => service(o) },
  ])('never cancels an order after returning $name', async ({ line }) => {
    const o = await paid();
    returned(await giveBack(o, [line(o)]));
    await refused(o, '409 ORDER_NOT_EDITABLE', () => cancel(o));
    await refused(o, '409 ORDER_NOT_EDITABLE', () => cancel(o, { reversePayments: true }));
  });

  it('a return racing a cancel: exactly one wins, without a deadlock', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const o = await paid();
      const [back, off] = await Promise.all([giveBack(o, [restock(o)]), cancel(o)]);
      const outcome = [codeOf(back), codeOf(off)];
      expect([
        ['201', '409 ORDER_NOT_EDITABLE'],
        ['409 ORDER_NOT_EDITABLE', '200'],
      ]).toContainEqual(outcome);
      const won = outcome[0] === '201';
      expect(await lotsOf(o)).toEqual(won ? { L1: 1, L2: 4 } : { L1: 2, L2: 5 });
      expect(await driftOf(o)).toEqual([]);
      expect(await grantsOf(o)).toHaveLength(won ? 1 : 0);
    }
  }, 60_000);

  it('never reverses a payment of a returned order', async () => {
    const o = await sell();
    const paymentId = await pay(o);
    returned(await giveBack(o, [service(o)]));
    await refused(o, '409 PAYMENT_NOT_REVERSIBLE', () => reversePayment(o, paymentId));
  });
});

describe('correcting a mistyped payment (Q-107)', () => {
  const WRONG = TOTAL * 10;
  const REFUND = 80_000;

  /** An order collected with one zero too many, whose service was then returned. */
  async function mistyped(opts: { customerId?: string; branchId?: string } = {}) {
    const o = await sell(opts);
    const wrong = await pay(o, WRONG);
    returned(await giveBack(o, [service(o, REFUND)]));
    return { o, wrong };
  }
  /** The same order after the right amount was collected too. */
  async function corrected(opts: { customerId?: string; branchId?: string } = {}) {
    const { o, wrong } = await mistyped(opts);
    return { o, wrong, right: await pay(o) };
  }
  const reversed = async (o: Sold, paymentId: string, as: Key = 'owner') => {
    const reply = await reversePayment(o, paymentId, as);
    expect(reply.status, reply.text).toBe(201);
  };
  /** A new service order of the same customer, paid in full with balance. */
  async function spendBalance(o: Sold, amountVnd: number): Promise<void> {
    const reply = await request(w, 'owner', 'POST', `/customers/${o.customerId}/orders`, {
      branchId: o.branchId,
      items: [{ kind: 'service', serviceId, unitPriceVnd: amountVnd }],
    });
    expect(reply.status, reply.text).toBe(201);
    const { id: orderId } = customerOrderSchema.parse(json(reply.text));
    await pay({ ...o, orderId }, amountVnd, 'credit');
  }

  it('reverses the wrong payment once the right one is recorded, and keeps the right one', async () => {
    const { o, wrong } = await mistyped();
    await refused(o, '409 PAYMENT_NOT_REVERSIBLE', () => reversePayment(o, wrong));
    const right = await pay(o);
    await reversed(o, wrong);

    const billing = await request(w, 'owner', 'GET', `/customers/${o.customerId}/billing`);
    expect(billing.status, billing.text).toBe(200);
    expect(json(billing.text)).toMatchObject({ cashCreditVnd: 0, grantCreditVnd: REFUND });
    expect(await grantsOf(o)).toMatchObject([{ source: 'service_return', amount: REFUND }]);
    const audits = await inTenant(sql`SELECT after->>'orderId' AS "orderId",
        (after->>'amountVnd')::float8 AS "amountVnd" FROM audit_logs
      WHERE action = 'customer.payment_reversed' AND after->>'reversesPaymentId' = ${wrong}`);
    expect(audits).toEqual([{ orderId: o.orderId, amountVnd: WRONG }]);

    await refused(o, '409 PAYMENT_NOT_REVERSIBLE', () => reversePayment(o, right));
  });

  it('refuses while the other payments of the order are 1 VND short', async () => {
    const { o, wrong } = await mistyped();
    await pay(o, TOTAL - 1);
    await refused(o, '409 PAYMENT_NOT_REVERSIBLE', () => reversePayment(o, wrong));
    await pay(o, 1);
    await reversed(o, wrong);
  });

  it('does not count a general payment as money of the order', async () => {
    const { o, wrong } = await mistyped();
    await pay({ ...o, orderId: null });
    await refused(o, '409 PAYMENT_NOT_REVERSIBLE', () => reversePayment(o, wrong));
  });

  it('reverses it after the customer spent only the balance of the return', async () => {
    const { o, wrong } = await corrected();
    await spendBalance(o, REFUND);
    await reversed(o, wrong);
  });

  it('refuses once the customer spent some of the money collected on top', async () => {
    const { o, wrong } = await corrected();
    await spendBalance(o, REFUND + 100_000);
    await refused(o, '409 PAYMENT_CREDIT_IN_USE', () => reversePayment(o, wrong));
  });

  it('needs customer.payment, the customer in scope and the branch of the payment', async () => {
    const own = await corrected();
    await refused(own.o, '403 PERMISSION_DENIED', () => reversePayment(own.o, own.wrong, 'ktvB'));
    // saleB holds customer.payment, but only for assigned customers.
    await refused(own.o, '404 NOT_FOUND', () => reversePayment(own.o, own.wrong, 'saleB'));
    await refused(own.o, '404 NOT_FOUND', () => reversePayment(own.o, own.wrong, 'ownerT2'));

    const atB = await corrected({ customerId: w.k.kB });
    const atC = await corrected({ customerId: w.k.kB, branchId: w.C });
    const revoke = () =>
      inTenant(sql`DELETE FROM role_permissions WHERE permission_key = 'customer.payment'
        AND role_id IN (SELECT role_id FROM user_branch_roles
          WHERE user_id = ${w.actors.editB.userId}::uuid)`);
    await inTenant(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT tenant_id, role_id, 'customer.payment', 'branch' FROM user_branch_roles
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId}`);
    try {
      await refused(atC.o, '404 NOT_FOUND', () => reversePayment(atC.o, atC.wrong, 'editB'));
      await reversed(atB.o, atB.wrong, 'editB');
      await revoke();
      await refused(atC.o, '403 PERMISSION_DENIED', () =>
        reversePayment(atC.o, atC.wrong, 'editB'),
      );
    } finally {
      await revoke();
    }
  });
});
