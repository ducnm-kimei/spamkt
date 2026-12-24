// S33-03c: POST /customers/:id/orders/:oid/returns over real HTTP, spa_app under RLS. Restocked goods
// go back to the lots they were sold from, discarded goods and services leave the stock alone, each
// valued line becomes a balance grant, and the order, its money and the revenue never change. Every
// test uses its own customer and product, so no two cases share a balance.
import { customerOrderSchema, orderReturnSchema, PLAN_FEATURE_CUSTOMER_APP } from '@spamkt/shared';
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

/** Collects money for the order and returns the payment id. */
async function pay(o: Sold, amountVnd = TOTAL, method = 'cash'): Promise<string> {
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
const reversePayment = (o: Sold, paymentId: string) =>
  request(w, 'owner', 'POST', `/customers/${o.customerId}/payments/${paymentId}/reverse`, {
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
async function revenueToday(): Promise<unknown> {
  const [day] = await inTenant<{ today: string }>(
    sql`SELECT ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS today`,
  );
  const path = `/reports/revenue?from=${day!.today}&to=${day!.today}`;
  const reply = await request(w, 'owner', 'GET', path);
  expect(reply.status, reply.text).toBe(200);
  return json(reply.text);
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
    expect(await revenueToday()).toEqual(revenue);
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
