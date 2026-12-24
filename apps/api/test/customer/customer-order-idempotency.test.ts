// S25-03d: an optional Idempotency-Key makes order creation safe to repeat (per user): the same key
// and body returns the stored order (200, nothing written); another body is 409. Real HTTP,
// spa_app under RLS. Every test uses its own product and its own key.
import { customerOrderSchema } from '@spamkt/shared';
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
let otherB: string;

const keyHeader = (key: string) => [['idempotency-key', key]] as const;
const orderBody = (
  branchId: string,
  lines: { productId: string; quantity: number; unitPriceVnd?: number }[],
  warehouseId?: string,
) => ({
  branchId,
  items: lines.map((line) => ({ kind: 'product', unitPriceVnd: 150_000, ...line })),
  ...(warehouseId === undefined ? {} : { warehouseId }),
});
const create = (key: Key, customerId: string, body: unknown, idempotencyKey?: string) =>
  request(
    w,
    key,
    'POST',
    `/customers/${customerId}/orders`,
    body,
    idempotencyKey === undefined ? [] : keyHeader(idempotencyKey),
  );
const orderOf = (reply: { status: number; text: string }, status: 200 | 201) => {
  expect(reply.status, reply.text).toBe(status);
  return customerOrderSchema.parse(json(reply.text));
};
const stocked = async (quantity = '50') => {
  const productId = await seedProduct(w.ta, ownerId);
  await seedStock(w.ta, ownerId, {
    warehouseId: defaultB,
    productId,
    lots: [{ lotCode: 'I-1', quantity, unitCostVnd: 10_000 }],
  });
  return productId;
};
const newKey = () => `key-${uuidv7()}`;
const ordersWithKey = (key: string) =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM customer_orders WHERE idempotency_key = ${key}`,
    );
    return rows[0]!.n;
  });
const auditCount = () =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM audit_logs
        WHERE action IN ('customer.order_created', 'inventory.document_posted')`,
    );
    return rows[0]!.n;
  });

beforeAll(async () => {
  w = await buildProfileWorld('order-idem');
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
  otherB = await seedWarehouse(w.ta, { branchId: w.B, name: 'Other B' });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('same key, same body', () => {
  it('returns the stored order (201 then 200): one order, one sale_issue, balance -2, no new audit', async () => {
    const productId = await stocked();
    const key = newKey();
    const body = orderBody(w.B, [{ productId, quantity: 2 }]);
    const first = orderOf(await create('owner', w.k.kB, body, key), 201);
    const audits = await auditCount();
    const second = orderOf(await create('owner', w.k.kB, body, key), 200);
    expect(second).toEqual(first);
    expect(await ordersWithKey(key)).toBe(1);
    expect((await saleRowsOf(w.ta, first.id)).documents).toHaveLength(1);
    expect(await balanceOf(w.ta, defaultB, productId)).toBe(48);
    expect(await auditCount()).toBe(audits);
  });

  it('a service-only order with a key replays 200 without a second order', async () => {
    const key = newKey();
    const body = { branchId: w.B, items: [{ kind: 'service', serviceId, unitPriceVnd: 100_000 }] };
    const before = await writeCounts(w.ta);
    const first = orderOf(await create('owner', w.k.kB, body, key), 201);
    const second = orderOf(await create('owner', w.k.kB, body, key), 200);
    expect(second.id).toBe(first.id);
    expect(await ordersWithKey(key)).toBe(1);
    const after = await writeCounts(w.ta);
    expect(after.orders).toBe(before.orders + 1);
    expect(after.documents).toBe(before.documents);
  });

  it('without the header every call makes an order and a document (unchanged)', async () => {
    const productId = await stocked();
    const body = orderBody(w.B, [{ productId, quantity: 1 }]);
    const first = orderOf(await create('owner', w.k.kB, body), 201);
    const second = orderOf(await create('owner', w.k.kB, body), 201);
    expect(second.id).not.toBe(first.id);
    expect((await saleRowsOf(w.ta, first.id)).documents).toHaveLength(1);
    expect((await saleRowsOf(w.ta, second.id)).documents).toHaveLength(1);
    expect(await balanceOf(w.ta, defaultB, productId)).toBe(48);
  });

  it('replays a cancelled order as cancelled without a new document', async () => {
    const productId = await stocked();
    const key = newKey();
    const body = orderBody(w.B, [{ productId, quantity: 1 }]);
    const first = orderOf(await create('owner', w.k.kB, body, key), 201);
    const cancelled = await request(
      w,
      'owner',
      'POST',
      `/customers/${w.k.kB}/orders/${first.id}/cancel`,
      { reason: 'replay cancel' },
    );
    expect(cancelled.status, cancelled.text).toBe(200);
    const documents = (await saleRowsOf(w.ta, first.id)).documents.length;
    const again = orderOf(await create('owner', w.k.kB, body, key), 200);
    expect(again.id).toBe(first.id);
    expect(again.status).toBe('cancelled');
    expect((await saleRowsOf(w.ta, first.id)).documents).toHaveLength(documents);
    expect(await ordersWithKey(key)).toBe(1);
  });
});

describe('same key, another body', () => {
  it('is 409 IDEMPOTENCY_KEY_REUSED for another quantity, price, branch, warehouse or customer and writes nothing', async () => {
    const productId = await stocked();
    const key = newKey();
    const body = orderBody(w.B, [{ productId, quantity: 2 }], defaultB);
    orderOf(await create('owner', w.k.kB, body, key), 201);
    const before = await writeCounts(w.ta);
    const others: [string, unknown][] = [
      [w.k.kB, orderBody(w.B, [{ productId, quantity: 3 }], defaultB)],
      [w.k.kB, orderBody(w.B, [{ productId, quantity: 2, unitPriceVnd: 150_001 }], defaultB)],
      [w.k.kB, orderBody(w.C, [{ productId, quantity: 2 }], defaultB)],
      [w.k.kB, orderBody(w.B, [{ productId, quantity: 2 }], otherB)],
      [w.k.kB, orderBody(w.B, [{ productId, quantity: 2 }])],
      [w.k.kSale, body],
    ];
    for (const [customerId, other] of others)
      expect(codeOf(await create('owner', customerId, other, key))).toBe(
        '409 IDEMPOTENCY_KEY_REUSED',
      );
    expect(await writeCounts(w.ta)).toEqual(before);
    expect(await ordersWithKey(key)).toBe(1);
  });

  it('keys are per user: another user with the same key makes its own order', async () => {
    const productId = await stocked();
    const key = newKey();
    const body = orderBody(w.B, [{ productId, quantity: 1 }], defaultB);
    const mine = orderOf(await create('owner', w.k.kB, body, key), 201);
    const theirs = orderOf(await create('mgrB', w.k.kB, body, key), 201);
    expect(theirs.id).not.toBe(mine.id);
    expect(await ordersWithKey(key)).toBe(2);
    expect(await balanceOf(w.ta, defaultB, productId)).toBe(48);
  });
});

describe('invalid key', () => {
  it.each([
    ['empty', ''],
    ['101 characters', 'k'.repeat(101)],
    ['a space', 'two words'],
  ])('%s is 400 BAD_REQUEST and writes nothing', async (_label, bad) => {
    const productId = await stocked();
    const before = await writeCounts(w.ta);
    const reply = await create(
      'owner',
      w.k.kB,
      orderBody(w.B, [{ productId, quantity: 1 }], defaultB),
      bad,
    );
    expect(codeOf(reply)).toBe('400 BAD_REQUEST');
    expect(await writeCounts(w.ta)).toEqual(before);
  });

  it('a user without the product permission still gets 403 first', async () => {
    const productId = await stocked();
    const reply = await create(
      'saleB',
      w.k.kSale,
      orderBody(w.B, [{ productId, quantity: 1 }], defaultB),
      'bad key',
    );
    expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
  });
});

describe('scope on replay', () => {
  it('a caller who lost the customer scope of the stored order gets 404, not the order', async () => {
    const key = newKey();
    const body = { branchId: w.B, items: [{ kind: 'service', serviceId, unitPriceVnd: 90_000 }] };
    const first = orderOf(await create('saleB', w.k.kSale, body, key), 201);
    // saleB (scope assigned) loses the assignment to the customer of the stored order.
    await withTenant(w.ta, (tx) =>
      tx.execute(
        sql`DELETE FROM customer_assignees
          WHERE tenant_id = ${w.ta} AND customer_id = ${w.k.kSale}
            AND user_id = ${w.actors.saleB.userId} AND kind = 'sale'`,
      ),
    );
    const reply = await create('saleB', w.k.kSale, body, key);
    expect(codeOf(reply)).toBe('404 NOT_FOUND');
    expect(reply.text).not.toContain(first.id);
  });

  it('tenant B with the same key and a tenant-A customer gets 404', async () => {
    const key = newKey();
    const body = { branchId: w.B, items: [{ kind: 'service', serviceId, unitPriceVnd: 80_000 }] };
    orderOf(await create('owner', w.k.kB, body, key), 201);
    expect(codeOf(await create('ownerT2', w.k.kB, body, key))).toBe('404 NOT_FOUND');
    expect(await ordersWithKey(key)).toBe(1);
  });
});

describe('permissions with a key', () => {
  it('owner 201 then 200; mgrB at B 201; saleB 403; mgrB at branch C 404; tenant B 404', async () => {
    const productId = await stocked();
    const body = orderBody(w.B, [{ productId, quantity: 1 }], defaultB);
    const key = newKey();
    orderOf(await create('owner', w.k.kB, body, key), 201);
    orderOf(await create('owner', w.k.kB, body, key), 200);
    orderOf(await create('mgrB', w.k.kB, body, newKey()), 201);
    expect(codeOf(await create('saleB', w.k.kSale, body, newKey()))).toBe('403 PERMISSION_DENIED');
    expect(
      codeOf(await create('mgrB', w.k.kC, orderBody(w.C, [{ productId, quantity: 1 }]), newKey())),
    ).toBe('404 NOT_FOUND');
    expect(codeOf(await create('ownerT2', w.k.kB, body, newKey()))).toBe('404 NOT_FOUND');
    expect(await balanceOf(w.ta, defaultB, productId)).toBe(48);
  });
});

describe('concurrency', () => {
  it('20 parallel creates with one key: exactly one 201, the rest 200 with the same id, one order', async () => {
    const productId = await stocked();
    const key = newKey();
    const body = orderBody(w.B, [{ productId, quantity: 1 }], defaultB);
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => create('owner', w.k.kB, body, key)),
    );
    const statuses = replies.map((reply) => reply.status).sort();
    expect(statuses.filter((status) => status === 201)).toHaveLength(1);
    expect(statuses.filter((status) => status === 200)).toHaveLength(19);
    const ids = new Set(replies.map((reply) => customerOrderSchema.parse(json(reply.text)).id));
    expect(ids.size).toBe(1);
    expect(await ordersWithKey(key)).toBe(1);
    expect(await balanceOf(w.ta, defaultB, productId)).toBe(49);
  }, 60_000);
});
