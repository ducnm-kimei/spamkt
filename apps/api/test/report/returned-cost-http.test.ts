// S33-06a (CLAUDE.md invariants 1, 2, 9): the cost of restocked returns leaves the product cost of the
// revenue report, in the same cash proportion it was added. Real HTTP + Postgres (RLS). The report sums
// the whole tenant, so every case compares the report before and after its own actions.
import { customerOrderSchema, revenueReportSchema, type RevenueReport } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postGrant } from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import { postSaleReturn } from '../../src/modules/customer/billing/sale-return.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
  request,
} from '../customer/customer-profile-fixture.js';
import { seedProduct, seedStock, seedWarehouse } from '../customer/sale-stock-fixture.js';

const UNIT = 150_000;
const COST = 10_000;
const SOLD = 4;
const TOTAL = SOLD * UNIT;

let w: ProfileWorld;
let ownerId: string;
let warehouseId: string;

const inTenant = <T extends Record<string, unknown>>(query: SQL) =>
  withTenant(w.ta, async (tx) => (await tx.execute<T>(query)).rows);

const day = (offset = 0) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() + offset * 86_400_000));

const report = async (offset = 0, key: Key = 'owner'): Promise<RevenueReport> => {
  const d = day(offset);
  const reply = await request(w, key, 'GET', `/reports/revenue?from=${d}&to=${d}`);
  expect(reply.status, reply.text).toBe(200);
  return revenueReportSchema.parse(json(reply.text));
};
const profitOf = (r: RevenueReport) => r.productProfit!;
/** What changed in the profit block and the total between two reports of the same day. */
const delta = (before: RevenueReport, after: RevenueReport) => ({
  total: after.totalVnd - before.totalVnd,
  cost: profitOf(after).costVnd - profitOf(before).costVnd,
  returned: profitOf(after).returnedCostVnd - profitOf(before).returnedCostVnd,
  gross: profitOf(after).grossProfitVnd - profitOf(before).grossProfitVnd,
});

interface Sold {
  customerId: string;
  orderId: string;
  productId: string;
  itemId: string;
}

async function sell(opts: { cost?: number | null } = {}): Promise<Sold> {
  const customerId = uuidv7();
  await inTenant(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${customerId}, ${w.ta}, 'manual')`,
  );
  const productId = await seedProduct(w.ta, ownerId);
  const cost = opts.cost === undefined ? COST : opts.cost;
  await seedStock(w.ta, ownerId, {
    warehouseId,
    productId,
    lots: [{ lotCode: 'L1', quantity: '10', ...(cost === null ? {} : { unitCostVnd: cost }) }],
  });
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/orders`, {
    branchId: w.B,
    warehouseId,
    items: [{ kind: 'product', productId, quantity: SOLD, unitPriceVnd: UNIT }],
  });
  expect(reply.status, reply.text).toBe(201);
  const order = customerOrderSchema.parse(json(reply.text));
  return { customerId, orderId: order.id, productId, itemId: order.items[0]!.id };
}

async function pay(o: Sold, amountVnd = TOTAL, method = 'cash'): Promise<string> {
  const reply = await request(w, 'owner', 'POST', `/customers/${o.customerId}/payments`, {
    branchId: w.B,
    amountVnd,
    method,
    orderId: o.orderId,
  });
  expect(reply.status, reply.text).toBe(201);
  return json(reply.text).id as string;
}

/** A cash payment stamped on another day (the API stamps the server clock). */
const payOn = (o: Sold, offset: number, amountVnd = TOTAL) =>
  asOwnerTenant(w.ta, (client) =>
    client.query(
      `INSERT INTO customer_payments (id, tenant_id, customer_id, order_id, branch_id, amount_vnd,
         method, kind, actor_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'cash', 'payment', $7, $8::timestamptz)`,
      [
        uuidv7(),
        w.ta,
        o.customerId,
        o.orderId,
        w.B,
        amountVnd,
        ownerId,
        `${day(offset)}T05:00:00Z`,
      ],
    ),
  );

const giveBack = (o: Sold, handling: 'restock' | 'discard' = 'restock') =>
  request(
    w,
    'owner',
    'POST',
    `/customers/${o.customerId}/orders/${o.orderId}/returns`,
    { reason: 'Doi y', lines: [{ orderItemId: o.itemId, quantity: 1, valueVnd: 0, handling }] },
    [['idempotency-key', `ret-${uuidv7()}`]],
  );
const returned = async (o: Sold, handling: 'restock' | 'discard' = 'restock') => {
  const reply = await giveBack(o, handling);
  expect(reply.status, reply.text).toBe(201);
};

beforeAll(async () => {
  w = await buildProfileWorld('returned-cost');
  ownerId = w.actors.owner.userId;
  const planId = await createTestPlan(3, 10, { features: ['inventory'] });
  for (const tenantId of [w.ta, w.tb])
    await insertSubscription(tenantId, { planId, branchQuota: 3, userQuota: 10 });
  warehouseId = await seedWarehouse(w.ta, { branchId: w.B, name: 'Kho B', isDefault: true });
  // chatOnly also manages branch C, a branch with no sale here.
  await inTenant(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
    SELECT ${uuidv7()}, tenant_id, ${w.actors.chatOnly.userId}, role_id, ${w.C}
      FROM user_branch_roles WHERE user_id = ${w.actors.mgrB.userId}`);
}, 120_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('cost of restocked returns', () => {
  it('takes each restocked unit out of the cost and leaves the revenue', async () => {
    const o = await sell();
    await pay(o);
    const before = await report();
    await returned(o);
    const first = await report();
    expect(delta(before, first)).toEqual({ total: 0, cost: -COST, returned: COST, gross: COST });
    await returned(o);
    expect(delta(before, await report())).toEqual({
      total: 0,
      cost: -2 * COST,
      returned: 2 * COST,
      gross: 2 * COST,
    });
  });

  it('keeps the cost of discarded goods', async () => {
    const o = await sell();
    await pay(o);
    const before = await report();
    await returned(o, 'discard');
    expect(delta(before, await report())).toEqual({ total: 0, cost: 0, returned: 0, gross: 0 });
  });

  it('takes the cash share only when half of the order was paid with granted balance', async () => {
    const o = await sell();
    await withTenant(w.ta, (tx) =>
      postGrant(tx, {
        kept: o.customerId,
        branchId: w.B,
        amountVnd: TOTAL / 2,
        source: 'adjustment',
        reason: 'Fixture',
        expiresOn: null,
        orderItemId: null,
        actorUserId: ownerId,
      }),
    );
    await pay(o, TOTAL / 2, 'credit');
    await pay(o, TOTAL / 2);
    const before = await report();
    await returned(o);
    expect(delta(before, await report()).returned).toBe(COST / 2);
  });

  it('follows the net cash after pay, reverse and pay again', async () => {
    const o = await sell();
    const first = await pay(o);
    const reversed = await request(
      w,
      'owner',
      'POST',
      `/customers/${o.customerId}/payments/${first}/reverse`,
      { reason: 'Ghi nham' },
    );
    expect(reversed.status, reversed.text).toBe(201);
    await pay(o);
    const before = await report();
    await returned(o);
    expect(delta(before, await report()).returned).toBe(COST);
  });

  it('refuses cancel and reversal after a return, and the report does not move', async () => {
    const o = await sell();
    const paymentId = await pay(o);
    await returned(o);
    const before = await report();
    const base = `/customers/${o.customerId}`;
    const cancelled = await request(w, 'owner', 'POST', `${base}/orders/${o.orderId}/cancel`, {
      reason: 'Doi y',
    });
    expect(codeOf(cancelled)).toBe('409 ORDER_NOT_EDITABLE');
    const reversed = await request(w, 'owner', 'POST', `${base}/payments/${paymentId}/reverse`, {
      reason: 'Ghi nham',
    });
    expect(codeOf(reversed)).toBe('409 PAYMENT_NOT_REVERSIBLE');
    expect(await report()).toEqual(before);
  });

  it('is back where it was after a mistyped payment is recorded and reversed (Q-107)', async () => {
    const o = await sell();
    await pay(o);
    await returned(o);
    const before = await report();
    const wrong = await pay(o, TOTAL * 10);
    expect((await report()).totalVnd).toBe(before.totalVnd + TOTAL * 10);
    const reversed = await request(
      w,
      'owner',
      'POST',
      `/customers/${o.customerId}/payments/${wrong}/reverse`,
      { reason: 'Ghi nham' },
    );
    expect(reversed.status, reversed.text).toBe(201);
    expect(await report()).toEqual(before);
  });

  it('splits over two periods when half is collected before and half after the return', async () => {
    const o = await sell();
    await pay(o, TOTAL / 2);
    const [today, tomorrow] = [await report(), await report(1)];
    // The API only returns fully paid orders, so the restock document is posted directly.
    await withTenant(w.ta, (tx) =>
      postSaleReturn(tx, {
        orderId: o.orderId,
        actorUserId: ownerId,
        lines: [{ productId: o.productId, quantity: 1 }],
      }),
    );
    await payOn(o, 1, TOTAL / 2);
    expect(delta(today, await report()).returned).toBe(COST / 2);
    expect(delta(tomorrow, await report(1)).returned).toBe(COST / 2);
  });

  it('ignores a line without cost', async () => {
    const o = await sell({ cost: null });
    await pay(o);
    const before = await report();
    await returned(o);
    expect(delta(before, await report())).toEqual({ total: 0, cost: 0, returned: 0, gross: 0 });
  });

  it('never takes out more than the rounded payment shares counted', async () => {
    const serviceId = uuidv7();
    await inTenant(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, 'Treatment', 30, 0)`);
    const customerId = uuidv7();
    await inTenant(
      sql`INSERT INTO customers (id, tenant_id, source) VALUES (${customerId}, ${w.ta}, 'manual')`,
    );
    const productId = await seedProduct(w.ta, ownerId);
    await seedStock(w.ta, ownerId, {
      warehouseId,
      productId,
      lots: [{ lotCode: 'L1', quantity: '10', unitCostVnd: 100_000 }],
    });
    const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/orders`, {
      branchId: w.B,
      warehouseId,
      items: [
        { kind: 'product', productId, quantity: 1, unitPriceVnd: 1 },
        { kind: 'service', serviceId, unitPriceVnd: 1_000_000 },
      ],
    });
    expect(reply.status, reply.text).toBe(201);
    const order = customerOrderSchema.parse(json(reply.text));
    const itemId = order.items.find((item) => item.kind === 'product')!.id;
    const o = { customerId, orderId: order.id, productId, itemId };
    const before = await report();
    // Each share of the 1đ line rounds to 0, so no cost is ever counted.
    for (const amount of [333_334, 333_334, 333_333]) await pay(o, amount);
    await returned(o);
    expect(delta(before, await report())).toMatchObject({ cost: 0, returned: 0 });
  });

  it('books a later return in its own period as a negative cost', async () => {
    const o = await sell();
    await payOn(o, -1);
    const [yesterday, today] = [await report(-1), await report()];
    await returned(o);
    expect(delta(today, await report())).toEqual({
      total: 0,
      cost: -COST,
      returned: COST,
      gross: COST,
    });
    expect(await report(-1)).toEqual(yesterday);
  });
});

describe('who sees the deduction', () => {
  it('not a manager of another branch, another tenant or a user without cost_view', async () => {
    const o = await sell();
    await pay(o);
    await returned(o);
    for (const key of ['chatOnly', 'ownerT2'] as const)
      expect(profitOf(await report(0, key))).toMatchObject({ costVnd: 0, returnedCostVnd: 0 });
    expect(profitOf(await report(0, 'mgrB')).returnedCostVnd).toBeGreaterThan(0);
    expect(await report(0, 'saleB')).not.toHaveProperty('productProfit');
  });

  it('403 without report.view, and on the next request after it is revoked', async () => {
    const path = `/reports/revenue?from=${day()}&to=${day()}`;
    const get = () => request(w, 'phoneOnly', 'GET', path);
    expect(codeOf(await get())).toBe('403 PERMISSION_DENIED');
    await inTenant(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT tenant_id, role_id, 'report.view', 'all' FROM user_branch_roles
      WHERE user_id = ${w.actors.phoneOnly.userId}`);
    expect((await get()).status).toBe(200);
    await inTenant(sql`DELETE FROM role_permissions WHERE permission_key = 'report.view'
      AND role_id IN (SELECT role_id FROM user_branch_roles
        WHERE user_id = ${w.actors.phoneOnly.userId})`);
    expect(codeOf(await get())).toBe('403 PERMISSION_DENIED');
  });
});
