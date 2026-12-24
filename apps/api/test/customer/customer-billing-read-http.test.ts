// S20-01a: the customer payment list and debt summary over real HTTP, spa_app under RLS,
// permissions reloaded per call (CLAUDE.md invariants 1, 2, 7; permissions.md §7.14). Four cases:
// customer.view in scope 200, missing permission 403, out of scope 404, another tenant 404 with
// the same body. The kC sequence runs before any other write to kC. No external service.
import {
  billingSummarySchema,
  customerOrderSchema,
  customerPaymentListSchema,
  customerPaymentSchema,
} from '@spamkt/shared';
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
import { seedStock, seedWarehouse } from './sale-stock-fixture.js';

let w: ProfileWorld;
let serviceId: string;
let productId: string;

const get = (key: Key, customerId: string, path: 'payments' | 'billing', query = '') =>
  request(w, key, 'GET', `/customers/${customerId}/${path}${query}`);
const payments = async (key: Key, customerId: string, query = '') => {
  const reply = await get(key, customerId, 'payments', query);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return customerPaymentListSchema.parse(json(reply.text));
};
const billing = async (key: Key, customerId: string) => {
  const reply = await get(key, customerId, 'billing');
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return billingSummarySchema.parse(json(reply.text));
};
const record = async (customerId: string, amountVnd = 100_000) => {
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/payments`, {
    branchId: w.B,
    amountVnd,
    method: 'cash',
  });
  expect(reply.status, reply.text).toBe(201);
  return customerPaymentSchema.parse(json(reply.text));
};
const reverse = async (customerId: string, paymentId: string, reason = 'Khach doi lich') => {
  const path = `/customers/${customerId}/payments/${paymentId}/reverse`;
  const reply = await request(w, 'owner', 'POST', path, { reason });
  expect(reply.status, reply.text).toBe(201);
  return customerPaymentSchema.parse(json(reply.text));
};
const totals = (orderedVnd: number, collectedVnd: number, creditAvailableVnd = 0) => ({
  orderedVnd,
  collectedVnd,
  debtVnd: orderedVnd - collectedVnd,
  creditVnd: Math.max(0, collectedVnd - orderedVnd),
  creditAvailableVnd,
  cashCreditVnd: creditAvailableVnd,
  grantCreditVnd: 0,
  grantAppliedVnd: 0,
  grants: [],
});

beforeAll(async () => {
  w = await buildProfileWorld('customer-billing-read');
  serviceId = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, 'Treatment', 30, 0)`),
  );
  productId = uuidv7();
  const planId = await createTestPlan(3, 10, { features: ['inventory'] });
  await insertSubscription(w.ta, { planId, branchQuota: 3, userQuota: 10 });
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
      VALUES (${productId}, ${w.ta}, ${`R-${productId.slice(-12)}`}, 'Serum', 'retail', 'cai',
        ${w.actors.owner.userId})`),
  );
  const warehouseId = await seedWarehouse(w.ta, {
    branchId: w.B,
    name: 'Billing default',
    isDefault: true,
  });
  await seedStock(w.ta, w.actors.owner.userId, {
    warehouseId,
    productId,
    lots: [{ lotCode: 'L1', quantity: '50', unitCostVnd: 12_000 }],
  });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('customer billing read routes', () => {
  it('owner reads an empty ledger of kC (first test, before any write)', async () => {
    expect(await payments('owner', w.k.kC)).toEqual({ items: [], nextCursor: null });
    expect(await billing('owner', w.k.kC)).toEqual(totals(0, 0));
  });

  it('follows the ledger of kC: order, pay, overpay, reverse, cancel', async () => {
    const created = await request(w, 'owner', 'POST', `/customers/${w.k.kC}/orders`, {
      branchId: w.B,
      items: [{ kind: 'service', serviceId, unitPriceVnd: 100_000 }],
    });
    expect(created.status, created.text).toBe(201);
    const order = customerOrderSchema.parse(json(created.text));
    expect(await billing('owner', w.k.kC)).toEqual(totals(100_000, 0));

    await record(w.k.kC, 100_000);
    expect(await billing('owner', w.k.kC)).toEqual(totals(100_000, 100_000, 100_000));

    const extra = await record(w.k.kC, 50_000);
    expect(await billing('owner', w.k.kC)).toEqual(totals(100_000, 150_000, 150_000));

    await reverse(w.k.kC, extra.id);
    expect(await billing('owner', w.k.kC)).toEqual(totals(100_000, 100_000, 100_000));
    const listed = (await payments('owner', w.k.kC)).items;
    expect(listed.find((item) => item.id === extra.id)?.reversed).toBe(true);
    expect(listed.filter((item) => item.reversesPaymentId === extra.id)).toHaveLength(1);

    const cancelled = await request(
      w,
      'owner',
      'POST',
      `/customers/${w.k.kC}/orders/${order.id}/cancel`,
      { reason: 'Khach doi lich' },
    );
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(await billing('owner', w.k.kC)).toEqual(totals(0, 100_000, 100_000));
  });

  it.each([
    ['owner', 'kB'],
    ['mgrB', 'kB'],
    ['saleB', 'kSale'],
    ['ktvB', 'kB'],
  ] as const)('%s reads payments and billing of %s (200, no-store)', async (key, customer) => {
    await payments(key, w.k[customer]);
    await billing(key, w.k[customer]);
  });

  it.each([
    ['saleB', 'kB'],
    ['ktvB', 'kC'],
  ] as const)('%s on %s answers 404 on both routes', async (key, customer) => {
    for (const path of ['payments', 'billing'] as const)
      expect(codeOf(await get(key, w.k[customer], path))).toBe('404 NOT_FOUND');
  });

  it('another tenant, a foreign customer and a malformed id give the same 404 body', async () => {
    for (const path of ['payments', 'billing'] as const) {
      const misses = [
        await get('ownerT2', w.k.kB, path),
        await get('owner', w.k.kForeign, path),
        await get('owner', 'not-a-uuid', path),
      ];
      for (const reply of misses) expect(reply.status, reply.text).toBe(404);
      const bodies = misses.map((reply) => problemOf(reply.text));
      for (const body of bodies.slice(1)) expect(body).toEqual(bodies[0]);
    }
  });

  it.each(['?limit=0', '?limit=51', '?cursor=abc', '?x=1'])(
    'the payment list rejects %s with 400 BAD_REQUEST',
    async (query) => {
      expect(codeOf(await get('owner', w.k.kB, 'payments', query))).toBe('400 BAD_REQUEST');
    },
  );

  it('pages 3 payments by 2 without repeating a row', async () => {
    for (let i = 0; i < 3; i += 1) await record(w.k.kSale);
    const first = await payments('owner', w.k.kSale, '?limit=2');
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await payments('owner', w.k.kSale, `?limit=2&cursor=${first.nextCursor}`);
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const ids = [...first.items, ...second.items].map((item) => item.id);
    expect(new Set(ids).size).toBe(3);
  });

  it('masks a phone in a listed reversal reason', async () => {
    const payment = await record(w.k.kB);
    const reversal = await reverse(w.k.kB, payment.id, 'goi 0901234567');
    const listed = (await payments('owner', w.k.kB)).items.find((item) => item.id === reversal.id);
    expect(listed?.reason).toBeTruthy();
    expect(listed?.reason).not.toContain('0901234567');
  });

  it('counts a mixed service + product order in the debt: pay, reverse, cancel (S25-02c)', async () => {
    const base = await billing('owner', w.k.kB);
    const created = await request(w, 'owner', 'POST', `/customers/${w.k.kB}/orders`, {
      branchId: w.B,
      items: [
        { kind: 'service', serviceId, unitPriceVnd: 300_000 },
        { kind: 'product', productId, quantity: 2, unitPriceVnd: 150_000 },
      ],
    });
    expect(created.status, created.text).toBe(201);
    const order = customerOrderSchema.parse(json(created.text));
    expect(order.totalVnd).toBe(600_000);
    const shifted = (ordered: number, collected: number, available = 0) =>
      totals(
        base.orderedVnd + ordered,
        base.collectedVnd + collected,
        base.creditAvailableVnd + available,
      );
    expect(await billing('owner', w.k.kB)).toEqual(shifted(600_000, 0));

    const paid = await record(w.k.kB, 200_000);
    expect(await billing('owner', w.k.kB)).toEqual(shifted(600_000, 200_000, 200_000));
    expect((await billing('owner', w.k.kB)).debtVnd - base.debtVnd).toBe(400_000);

    await reverse(w.k.kB, paid.id);
    expect(await billing('owner', w.k.kB)).toEqual(shifted(600_000, 0));
    expect((await billing('owner', w.k.kB)).debtVnd - base.debtVnd).toBe(600_000);

    const cancelled = await request(
      w,
      'owner',
      'POST',
      `/customers/${w.k.kB}/orders/${order.id}/cancel`,
      { reason: 'Khach doi lich' },
    );
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(await billing('owner', w.k.kB)).toEqual(shifted(0, 0));
  });

  it('denies saleB both reads after customer.view is deleted from the sale role (last)', async () => {
    await billing('saleB', w.k.kSale);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions
        WHERE tenant_id = ${w.ta} AND permission_key = 'customer.view'
          AND role_id = (
            SELECT role_id FROM user_branch_roles
            WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.saleB.userId}
          )`),
    );
    for (const path of ['payments', 'billing'] as const)
      expect(codeOf(await get('saleB', w.k.kSale, path))).toBe('403 PERMISSION_DENIED');
  });
});
