// S33-06d; CLAUDE.md invariants 1, 2, 7: the return and conversion items of GET
// /customers/:id/timeline over real HTTP, spa_app under RLS. Every return, conversion and
// reversal is made through the real API. No external service.
import {
  customerOrderSchema,
  customerPackageSaleSchema,
  customerPackageUsageListSchema,
  customerTimelinePageSchema,
  maskPhonesInText,
  PLAN_FEATURE_CUSTOMER_APP,
  type TimelineItem,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';
import { seedProduct, seedStock, seedWarehouse } from './sale-stock-fixture.js';

let w: ProfileWorld;
let serviceId: string;
let warehouseId: string;
let planId: string;

const UNIT = 100_000;
const SERVICE_PRICE = 300_000;
const PACKAGE_PRICE = 800_000;
const PHONE_TITLE = 'Goi 0912 345 678';
const RETURN_REASON = 'Ly do tra hang bi mat';
const CONVERT_REASON = 'Ly do quy doi bi mat';
const REVERSE_REASON = 'Ly do hoan bi mat';

const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;
const get = (key: Key, id: string, query = '?kinds=order_return,package_conversion') =>
  request(w, key, 'GET', `/customers/${id}/timeline${query}`);
async function page(id: string, query?: string, key: Key = 'owner') {
  const reply = await get(key, id, query);
  expect(reply.status, reply.text).toBe(200);
  return { text: reply.text, ...customerTimelinePageSchema.parse(json(reply.text)) };
}
const returnsOf = (items: readonly TimelineItem[]) =>
  items.flatMap((i) => (i.kind === 'order_return' ? [i] : []));
const conversionsOf = (items: readonly TimelineItem[]) =>
  items.flatMap((i) => (i.kind === 'package_conversion' ? [i] : []));
const setPlan = (id: string) =>
  asOwnerTenant(w.ta, (client) =>
    client.query('UPDATE subscriptions SET plan_id = $2 WHERE tenant_id = $1', [w.ta, id]),
  );
const rename = (table: 'products' | 'services', id: string, name: string) =>
  asOwnerTenant(w.ta, (client) =>
    client.query(`UPDATE ${table} SET name = $2 WHERE id = $1`, [id, name]),
  );
const idem = (): [string, string][] => [['idempotency-key', `tl-${uuidv7()}`]];

/** A customer, belonging to the branch of `conversation` when one is given. */
async function newCustomer(conversation?: string): Promise<string> {
  const id = uuidv7();
  await inTenant(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${w.ta}, 'manual')`,
  );
  if (conversation !== undefined)
    await inTenant(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      SELECT ${uuidv7()}::uuid, tenant_id, branch_id, channel_account_id, ${id}::uuid, 'user',
        ${`thr-${uuidv7()}`}, 'open', now(), now()
      FROM conversations WHERE id = ${conversation}::uuid`);
  return id;
}

/** A paid order at branch B (3 of a fresh product and one service), then one two-line return.
 * Answers the product's id. */
async function returned(customerId: string): Promise<string> {
  const ownerId = w.actors.owner.userId;
  const productId = await seedProduct(w.ta, ownerId);
  await seedStock(w.ta, ownerId, {
    warehouseId,
    productId,
    lots: [{ lotCode: 'L1', quantity: '5', expiryDate: '2030-01-01', unitCostVnd: 10_000 }],
  });
  const created = await request(w, 'owner', 'POST', `/customers/${customerId}/orders`, {
    branchId: w.B,
    items: [
      { kind: 'product', productId, quantity: 3, unitPriceVnd: UNIT },
      { kind: 'service', serviceId, unitPriceVnd: SERVICE_PRICE },
    ],
  });
  expect(created.status, created.text).toBe(201);
  const order = customerOrderSchema.parse(json(created.text));
  const itemOf = (kind: string) => order.items.find((item) => item.kind === kind)!.id;
  const paid = await request(w, 'owner', 'POST', `/customers/${customerId}/payments`, {
    branchId: w.B,
    amountVnd: 3 * UNIT + SERVICE_PRICE,
    method: 'cash',
    orderId: order.id,
  });
  expect(paid.status, paid.text).toBe(201);
  const reply = await request(
    w,
    'owner',
    'POST',
    `/customers/${customerId}/orders/${order.id}/returns`,
    {
      reason: RETURN_REASON,
      lines: [
        { orderItemId: itemOf('product'), quantity: 2, valueVnd: 150_000, handling: 'restock' },
        { orderItemId: itemOf('service'), quantity: 1, valueVnd: 80_000 },
      ],
    },
    idem(),
  );
  expect(reply.status, reply.text).toBe(201);
  return productId;
}

/** A paid package of four sessions at branch B, `sessions` of them converted. */
async function converted(customerId: string, sessions: number, valuePerSessionVnd: number) {
  const sale = await request(w, 'owner', 'POST', `/customers/${customerId}/package-sales`, {
    package: {
      title: PHONE_TITLE,
      branchId: w.B,
      items: [{ serviceId, sessionsIncluded: 4, priceVnd: PACKAGE_PRICE }],
    },
    sale: { branchId: w.B, discountVnd: 0 },
    payment: { amountVnd: PACKAGE_PRICE, method: 'cash' },
  });
  expect(sale.status, sale.text).toBe(201);
  const { package: pkg } = customerPackageSaleSchema.parse(json(sale.text));
  const base = `/customers/${customerId}/packages/${pkg.id}`;
  const reply = await request(
    w,
    'owner',
    'POST',
    `${base}/convert`,
    {
      branchId: w.B,
      itemId: pkg.items[0]!.id,
      sessions,
      valuePerSessionVnd,
      reason: CONVERT_REASON,
      version: pkg.version,
    },
    idem(),
  );
  expect(reply.status, reply.text).toBe(201);
  return base;
}
async function reverse(base: string) {
  const list = await request(w, 'owner', 'GET', `${base}/usages`);
  expect(list.status, list.text).toBe(200);
  const usage = customerPackageUsageListSchema
    .parse(json(list.text))
    .items.find((item) => item.kind === 'conversion')!;
  const reply = await request(
    w,
    'owner',
    'POST',
    `${base}/conversions/${usage.id}/reverse`,
    { reason: REVERSE_REASON },
    idem(),
  );
  expect(reply.status, reply.text).toBe(201);
}

beforeAll(async () => {
  w = await buildProfileWorld('timeline-exchange');
  planId = await createTestPlan(3, 10, {
    features: ['inventory', PLAN_FEATURE_CUSTOMER_APP],
  });
  for (const tenantId of [w.ta, w.tb])
    await insertSubscription(tenantId, { planId, branchQuota: 3, userQuota: 10 });
  warehouseId = await seedWarehouse(w.ta, { branchId: w.B, name: 'Kho B', isDefault: true });
  serviceId = uuidv7();
  await inTenant(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
    VALUES (${serviceId}, ${w.ta}, 'Treatment', 30, 0)`);
  await inTenant(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
    VALUES (${w.ta}, ${w.B}, ${serviceId}) ON CONFLICT DO NOTHING`);
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('GET /customers/:id/timeline returns and conversions', () => {
  it('shows one order_return item per returned line', async () => {
    const customerId = await newCustomer();
    const productId = await returned(customerId);
    const [product] = await inTenant<{ name: string }>(
      sql`SELECT name FROM products WHERE id = ${productId}::uuid`,
    );
    expect(product!.name).not.toBe('');
    const items = returnsOf((await page(customerId)).items);
    expect(items).toHaveLength(2);
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          itemName: product!.name,
          quantity: 2,
          valueVnd: 150_000,
          handling: 'restock',
        }),
        expect.objectContaining({
          itemName: 'Treatment',
          quantity: 1,
          valueVnd: 80_000,
          handling: null,
        }),
      ]),
    );
  });

  it('shows a conversion and its reversal with the same value, the package title masked', async () => {
    const customerId = await newCustomer(w.cv.cvB);
    await reverse(await converted(customerId, 2, 100_000));
    const { items, text } = await page(customerId);
    const shared = {
      serviceName: 'Treatment',
      packageTitle: maskPhonesInText(PHONE_TITLE),
      sessions: 2,
      valueVnd: 200_000,
    };
    expect(conversionsOf(items)).toEqual([
      expect.objectContaining({ ...shared, action: 'reversed' }),
      expect.objectContaining({ ...shared, action: 'converted' }),
    ]);
    for (const secret of ['0912 345 678', CONVERT_REASON, REVERSE_REASON])
      expect(text).not.toContain(secret);
    expect(text).not.toContain(w.actors.owner.userId);
  });

  it('masks a phone number inside a product name and a service name', async () => {
    const customerId = await newCustomer(w.cv.cvB);
    const productId = await returned(customerId);
    await converted(customerId, 1, 0);
    const productName = 'Kem 0987 654 321';
    const serviceName = 'Treatment 0933 222 111';
    await rename('products', productId, productName);
    await rename('services', serviceId, serviceName);
    try {
      const { items, text } = await page(customerId);
      expect(
        returnsOf(items)
          .map((i) => i.itemName)
          .sort(),
      ).toEqual([maskPhonesInText(productName), maskPhonesInText(serviceName)].sort());
      expect(conversionsOf(items).map((i) => i.serviceName)).toEqual([
        maskPhonesInText(serviceName),
      ]);
      for (const phone of ['0987 654 321', '0933 222 111']) expect(text).not.toContain(phone);
    } finally {
      await rename('services', serviceId, 'Treatment');
    }
  });

  it('leaves conversions out, not returns, once the plan loses the customer app', async () => {
    const customerId = await newCustomer(w.cv.cvB);
    await returned(customerId);
    await converted(customerId, 1, 0);
    expect(conversionsOf((await page(customerId)).items)).toHaveLength(1);
    await setPlan(await createTestPlan(3, 10, { features: ['inventory'] }));
    try {
      const { items, text } = await page(customerId);
      expect(conversionsOf(items)).toEqual([]);
      expect(returnsOf(items)).toHaveLength(2);
      expect(text).not.toContain(maskPhonesInText(PHONE_TITLE));
    } finally {
      await setPlan(planId);
    }
    expect(conversionsOf((await page(customerId)).items)).toHaveLength(1);
  });

  it('answers value 0 for a conversion paid nothing', async () => {
    const customerId = await newCustomer(w.cv.cvB);
    await converted(customerId, 1, 0);
    expect(conversionsOf((await page(customerId)).items)).toEqual([
      expect.objectContaining({ action: 'converted', sessions: 1, valueVnd: 0 }),
    ]);
  });

  it('pages one item at a time without a repeat or a gap; no reason or actor', async () => {
    const customerId = await newCustomer(w.cv.cvB);
    await returned(customerId);
    await reverse(await converted(customerId, 1, 50_000));
    const whole = (await page(customerId)).items.map((i) => i.id);
    expect(whole).toHaveLength(4);
    const walked: string[] = [];
    let cursor: string | null = null;
    do {
      const next: Awaited<ReturnType<typeof page>> = await page(
        customerId,
        `?kinds=order_return,package_conversion&limit=1${cursor === null ? '' : `&cursor=${cursor}`}`,
      );
      expect(next.text).not.toContain(RETURN_REASON);
      expect(next.text).not.toContain(w.actors.owner.userId);
      walked.push(...next.items.map((i) => i.id));
      cursor = next.nextCursor;
    } while (cursor !== null && walked.length <= 4);
    expect(walked).toEqual(whole);
  });

  it('shows a merged profile’s items on the kept profile', async () => {
    const kept = await newCustomer(w.cv.cvB);
    const merged = await newCustomer();
    await returned(merged);
    await converted(merged, 1, 0);
    await inTenant(sql`UPDATE customers SET merged_into_id = ${kept}::uuid, merged_at = now()
      WHERE id = ${merged}::uuid`);
    const { items } = await page(kept);
    expect(returnsOf(items)).toHaveLength(2);
    expect(conversionsOf(items)).toHaveLength(1);
  });

  it('answers an empty list for a customer with nothing', async () => {
    expect((await page(await newCustomer())).items).toEqual([]);
  });

  it('404 for an unassigned sale, another branch and another tenant; 403 without the key', async () => {
    const atB = await newCustomer(w.cv.cvB);
    await converted(atB, 1, 0);
    const atC = await newCustomer(w.cv.cvC);
    await returned(atC);
    expect(codeOf(await get('saleB', atB))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('editB', atC))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('ownerT2', atB))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('chatOnly', atB))).toBe('403 PERMISSION_DENIED');
  });

  it('403 on the next request once the role is taken away', async () => {
    const customerId = await newCustomer();
    await returned(customerId);
    expect(returnsOf((await page(customerId, undefined, 'viewAll')).items)).toHaveLength(2);
    await inTenant(
      sql`DELETE FROM user_branch_roles WHERE user_id = ${w.actors.viewAll.userId}::uuid`,
    );
    expect(codeOf(await get('viewAll', customerId))).toBe('403 PERMISSION_DENIED');
  });
});
