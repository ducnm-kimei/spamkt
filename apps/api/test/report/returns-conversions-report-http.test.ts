// S33-06b; CLAUDE.md invariants 1, 2, 7: GET /reports/returns-conversions over real HTTP, spa_app
// under RLS. Returns and conversions are made through the real API; only the midnight case writes
// rows directly, to pin `created_at`. The world is shared, so most cases compare before and after.
import {
  customerOrderSchema,
  customerPackageSaleSchema,
  customerPackageUsageListSchema,
  PLAN_FEATURE_CUSTOMER_APP,
  type ReturnsConversionsReport,
  returnsConversionsReportSchema,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
  request,
} from '../customer/customer-profile-fixture.js';
import { seedProduct, seedStock, seedWarehouse } from '../customer/sale-stock-fixture.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';

let w: ProfileWorld;
let serviceId: string;
const warehouseOf = new Map<string, string>();

const UNIT = 100_000;
const SERVICE_PRICE = 300_000;
const TOTAL = 3 * UNIT + SERVICE_PRICE;
const PACKAGE_PRICE = 800_000;

type Amounts = Omit<ReturnsConversionsReport, 'from' | 'to' | 'timeZone' | 'byBranch'>;
/** The eight numbers, the ones not named being zero. */
const amounts = (n: Partial<Amounts> = {}): Amounts => ({
  restockedQuantity: 0,
  discardedQuantity: 0,
  serviceQuantity: 0,
  returnValueVnd: 0,
  convertedSessions: 0,
  conversionValueVnd: 0,
  reversedSessions: 0,
  reversedValueVnd: 0,
  ...n,
});
const KEYS = Object.keys(amounts()) as (keyof Amounts)[];
const added = (after: Amounts, before: Amounts): Amounts =>
  Object.fromEntries(KEYS.map((key) => [key, after[key] - before[key]])) as unknown as Amounts;

const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;

const get = (as: Key = 'owner', query = '') =>
  request(w, as, 'GET', `/reports/returns-conversions${query === '' ? '' : `?${query}`}`);
const report = async (as: Key = 'owner', query = '') => {
  const reply = await get(as, query);
  expect(reply.status, reply.text).toBe(200);
  return returnsConversionsReportSchema.parse(JSON.parse(reply.text));
};
const branchRow = (r: ReturnsConversionsReport, branchId: string): Amounts => {
  const row = r.byBranch.find((b) => b.branchId === branchId);
  if (row === undefined) return amounts();
  return Object.fromEntries(KEYS.map((key) => [key, row[key]])) as unknown as Amounts;
};

async function newCustomer(): Promise<string> {
  const id = uuidv7();
  await inTenant(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${w.ta}, 'manual')`,
  );
  return id;
}

/** A paid order: 3 of a fresh product and one service. */
async function paidOrder(branchId = w.B) {
  const customerId = await newCustomer();
  const ownerId = w.actors.owner.userId;
  const productId = await seedProduct(w.ta, ownerId);
  await seedStock(w.ta, ownerId, {
    warehouseId: warehouseOf.get(branchId)!,
    productId,
    lots: [{ lotCode: 'L1', quantity: '5', expiryDate: '2030-01-01', unitCostVnd: 10_000 }],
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
  const paid = await request(w, 'owner', 'POST', `/customers/${customerId}/payments`, {
    branchId,
    amountVnd: TOTAL,
    method: 'cash',
    orderId: order.id,
  });
  expect(paid.status, paid.text).toBe(201);
  return {
    customerId,
    orderId: order.id,
    branchId,
    productItem: itemOf('product'),
    serviceItem: itemOf('service'),
  };
}
type Order = Awaited<ReturnType<typeof paidOrder>>;

const giveBack = (o: Order, lines: Record<string, unknown>[], key = `ret-${uuidv7()}`) =>
  request(
    w,
    'owner',
    'POST',
    `/customers/${o.customerId}/orders/${o.orderId}/returns`,
    { reason: 'Khach tra hang', lines },
    [['idempotency-key', key]],
  );
const discard = (o: Order, quantity = 1, valueVnd = 50_000) => ({
  orderItemId: o.productItem,
  quantity,
  valueVnd,
  handling: 'discard',
});

interface SoldAt {
  /** The branch of the order. */
  readonly saleBranchId?: string;
  /** The package's own branch; null = any branch. */
  readonly packageBranchId?: string | null;
}

/** A paid package of four sessions, at branch B unless told otherwise. */
async function soldPackage({ saleBranchId = w.B, packageBranchId = saleBranchId }: SoldAt = {}) {
  const customerId = await newCustomer();
  await inTenant(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at)
    SELECT ${uuidv7()}::uuid, tenant_id, branch_id, channel_account_id, ${customerId}::uuid, 'user',
      ${`thr-${uuidv7()}`}, 'open', now(), now()
    FROM conversations WHERE id = ${w.cv.cvB}`);
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/package-sales`, {
    package: {
      title: 'Goi cham soc',
      branchId: packageBranchId,
      items: [{ serviceId, sessionsIncluded: 4, priceVnd: PACKAGE_PRICE }],
    },
    sale: { branchId: saleBranchId, discountVnd: 0 },
    payment: { amountVnd: PACKAGE_PRICE, method: 'cash' },
  });
  expect(reply.status, reply.text).toBe(201);
  const { package: pkg } = customerPackageSaleSchema.parse(json(reply.text));
  return { base: `/customers/${customerId}/packages/${pkg.id}`, pkg, saleBranchId };
}

async function convert(sessions: number, valuePerSessionVnd: number, at: SoldAt = {}) {
  const sold = await soldPackage(at);
  const reply = await request(w, 'owner', 'POST', `${sold.base}/convert`, {
    branchId: sold.saleBranchId,
    itemId: sold.pkg.items[0]!.id,
    sessions,
    valuePerSessionVnd,
    reason: 'Khach quy doi',
    version: sold.pkg.version,
  });
  expect(reply.status, reply.text).toBe(201);
  return sold;
}
async function reverse(sold: Awaited<ReturnType<typeof soldPackage>>) {
  const list = await request(w, 'owner', 'GET', `${sold.base}/usages`);
  expect(list.status, list.text).toBe(200);
  const usage = customerPackageUsageListSchema
    .parse(json(list.text))
    .items.find((item) => item.kind === 'conversion')!;
  const reply = await request(w, 'owner', 'POST', `${sold.base}/conversions/${usage.id}/reverse`, {
    reason: 'Hoan quy doi',
  });
  expect(reply.status, reply.text).toBe(201);
}
/** Moves the package itself to another branch; the order that sold it stays where it was. */
async function movePackage(sold: Awaited<ReturnType<typeof soldPackage>>, branchId: string) {
  const [row] = await inTenant<{ version: number }>(
    sql`SELECT version FROM customer_packages WHERE id = ${sold.pkg.id}::uuid`,
  );
  const reply = await request(w, 'owner', 'PATCH', sold.base, {
    branchId,
    version: row!.version,
  });
  expect(reply.status, reply.text).toBe(200);
  const [moved] = await inTenant<{ branchId: string }>(
    sql`SELECT branch_id::text AS "branchId" FROM customer_packages
      WHERE id = ${sold.pkg.id}::uuid`,
  );
  expect(moved!.branchId).toBe(branchId);
}

beforeAll(async () => {
  w = await buildProfileWorld('returns-conversions');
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
    VALUES (${w.ta}, ${w.B}, ${serviceId}), (${w.ta}, ${w.C}, ${serviceId})
    ON CONFLICT DO NOTHING`);
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('returns and conversions report HTTP', () => {
  it('counts restocked, discarded and service returns with their value; no-store', async () => {
    const before = await report();
    const o = await paidOrder();
    const reply = await giveBack(o, [
      {
        orderItemId: o.productItem,
        quantity: 1,
        valueVnd: 120_000,
        handling: 'restock',
      },
      discard(o, 2, 150_000),
      { orderItemId: o.serviceItem, quantity: 1, valueVnd: 80_000 },
    ]);
    expect(reply.status, reply.text).toBe(201);
    const answer = await get();
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(answer.text).not.toContain(o.customerId);
    const expected = amounts({
      restockedQuantity: 1,
      discardedQuantity: 2,
      serviceQuantity: 1,
      returnValueVnd: 350_000,
    });
    const after = await report();
    expect(added(after, before)).toEqual(expected);
    expect(added(branchRow(after, w.B), branchRow(before, w.B))).toEqual(expected);
  });

  it('counts a conversion and its reversal', async () => {
    const before = await report();
    const sold = await convert(2, 100_000);
    await reverse(sold);
    expect(added(await report(), before)).toEqual(
      amounts({
        convertedSessions: 2,
        conversionValueVnd: 200_000,
        reversedSessions: 2,
        reversedValueVnd: 200_000,
      }),
    );
  });

  it('counts the sessions of a conversion worth nothing', async () => {
    const before = await report();
    await convert(1, 0);
    expect(added(await report(), before)).toEqual(amounts({ convertedSessions: 1 }));
  });

  it('counts a worthless conversion of a branchless package at the selling branch', async () => {
    const before = await report();
    const sold = await convert(1, 0, { packageBranchId: null });
    expect(sold.pkg.branchId).toBeNull();
    await reverse(sold);
    const after = await report();
    const expected = amounts({ convertedSessions: 1, reversedSessions: 1 });
    expect(added(after, before)).toEqual(expected);
    expect(added(branchRow(after, w.B), branchRow(before, w.B))).toEqual(expected);
  });

  it('keeps a worthless conversion at the selling branch after the package moves', async () => {
    const before = await report();
    const sold = await convert(1, 0);
    await movePackage(sold, w.C);
    await reverse(sold);
    const after = await report();
    expect(added(branchRow(after, w.B), branchRow(before, w.B))).toEqual(
      amounts({ convertedSessions: 1, reversedSessions: 1 }),
    );
    expect(branchRow(after, w.C)).toEqual(branchRow(before, w.C));
  });

  it('hides a worthless conversion sold at another branch from a branch manager', async () => {
    const before = await report();
    const manager = await report('mgrB');
    // The package now sits at the manager's branch, but branch C sold it.
    await movePackage(await convert(1, 0, { saleBranchId: w.C }), w.B);
    expect(await report('mgrB')).toEqual(manager);
    expect(added(branchRow(await report(), w.C), branchRow(before, w.C))).toEqual(
      amounts({ convertedSessions: 1 }),
    );
  });

  it('refuses to cancel a returned order and leaves the report as it was', async () => {
    const o = await paidOrder();
    expect((await giveBack(o, [discard(o)])).status).toBe(201);
    const before = await report();
    const reply = await request(
      w,
      'owner',
      'POST',
      `/customers/${o.customerId}/orders/${o.orderId}/cancel`,
      { reason: 'Khach doi y' },
    );
    expect(codeOf(reply)).toBe('409 ORDER_NOT_EDITABLE');
    expect(await report()).toEqual(before);
  });

  it('counts a replayed return once', async () => {
    const before = await report();
    const o = await paidOrder();
    const key = `ret-${uuidv7()}`;
    expect((await giveBack(o, [discard(o)], key)).status).toBe(201);
    expect((await giveBack(o, [discard(o)], key)).status).toBe(200);
    expect(added(await report(), before)).toEqual(
      amounts({ discardedQuantity: 1, returnValueVnd: 50_000 }),
    );
  });

  it('answers zeros for a period with nothing', async () => {
    expect(await report('owner', 'from=2026-01-01&to=2026-01-05')).toEqual({
      from: '2026-01-01',
      to: '2026-01-05',
      timeZone: 'Asia/Ho_Chi_Minh',
      ...amounts(),
      byBranch: [],
    });
  });

  it('splits the period at midnight in Vietnam', async () => {
    const o = await paidOrder();
    await asOwnerTenant(w.ta, async (client) => {
      for (const [quantity, createdAt] of [
        [1, '2025-12-09T16:59:59.999Z'],
        [2, '2025-12-09T17:00:00Z'],
      ] as const) {
        await client.query(
          `INSERT INTO customer_order_returns
            (id, tenant_id, branch_id, order_item_id, quantity, value_vnd, handling, reason,
             idempotency_key, request_hash, line_no, actor_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, 0, 'discard', 'Boundary', $6, 'hash', 1, $7, $8::timestamptz)`,
          [
            uuidv7(),
            w.ta,
            o.branchId,
            o.productItem,
            quantity,
            uuidv7(),
            w.actors.owner.userId,
            createdAt,
          ],
        );
      }
    });
    expect(await report('owner', 'from=2025-12-10&to=2025-12-10')).toMatchObject(
      amounts({ discardedQuantity: 2 }),
    );
    expect(await report('owner', 'from=2025-12-09&to=2025-12-09')).toMatchObject(
      amounts({ discardedQuantity: 1 }),
    );
  });

  it('shows the owner every branch and a branch manager only their own', async () => {
    const before = await report();
    const o = await paidOrder(w.C);
    expect((await giveBack(o, [discard(o)])).status).toBe(201);
    const owner = await report();
    const atC = amounts({ discardedQuantity: 1, returnValueVnd: 50_000 });
    expect(added(branchRow(owner, w.C), branchRow(before, w.C))).toEqual(atC);
    expect(added(owner, before)).toEqual(atC);
    expect(owner.byBranch.map((row) => row.branchName)).toEqual(['Branch B', 'Branch C']);

    const reply = await get('mgrB');
    expect(reply.status, reply.text).toBe(200);
    expect(reply.text).not.toContain(w.C);
    const manager = await report('mgrB');
    expect(manager.byBranch.map((row) => row.branchId)).toEqual([w.B]);
    expect(manager).toMatchObject(branchRow(manager, w.B));
    expect(await report('mgrB', `branchIds=${w.C}`)).toMatchObject({ ...amounts(), byBranch: [] });
  });

  it('403 without report.view and right after it is revoked', async () => {
    expect(codeOf(await get('chatOnly'))).toBe('403 PERMISSION_DENIED');
    expect((await get('mgrB')).status).toBe(200);
    await inTenant(sql`DELETE FROM role_permissions WHERE permission_key = 'report.view'
      AND role_id IN (SELECT role_id FROM user_branch_roles
        WHERE user_id = ${w.actors.mgrB.userId}::uuid)`);
    expect(codeOf(await get('mgrB'))).toBe('403 PERMISSION_DENIED');
  });

  it('answers zeros to another tenant', async () => {
    expect((await report()).byBranch.length).toBeGreaterThan(0);
    expect(await report('ownerT2')).toMatchObject({ ...amounts(), byBranch: [] });
    expect(await report('ownerT2', `branchIds=${w.B}`)).toMatchObject({
      ...amounts(),
      byBranch: [],
    });
  });

  it('refuses a reversed range and unknown keys', async () => {
    for (const query of ['from=2026-01-03&to=2026-01-02', 'foo=1']) {
      expect(codeOf(await get('owner', query)), query).toBe('400 BAD_REQUEST');
    }
  });
});
