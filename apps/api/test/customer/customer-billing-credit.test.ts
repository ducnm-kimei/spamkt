// Apply a customer's existing credit to an active order through the payment route, over real HTTP,
// spa_app under RLS, permissions reloaded per call. Four cases: allowed in scope 201, missing
// permission 403, out of scope 404, another tenant 404 with the same body. No external service.
import {
  billingSummarySchema,
  customerOrderSchema,
  customerPaymentListSchema,
  customerPaymentSchema,
  revenueReportSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
let serviceId: string;

const freshCustomer = () =>
  withTenant(w.ta, async (tx) => {
    const id = uuidv7();
    await tx.insert(schema.customers).values({ id, tenantId: w.ta, source: 'manual' });
    return id;
  });

const createOrder = async (customerId: string, unitPriceVnd: number) => {
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/orders`, {
    branchId: w.B,
    items: [{ kind: 'service', serviceId, unitPriceVnd }],
  });
  expect(reply.status, reply.text).toBe(201);
  return customerOrderSchema.parse(json(reply.text));
};

const record = (key: Key, customerId: string, body: Record<string, unknown>) =>
  request(w, key, 'POST', `/customers/${customerId}/payments`, body);
const recordCash = async (customerId: string, amountVnd: number, orderId: string | null = null) => {
  const reply = await record('owner', customerId, {
    branchId: w.B,
    amountVnd,
    method: 'cash',
    orderId,
  });
  expect(reply.status, reply.text).toBe(201);
  return customerPaymentSchema.parse(json(reply.text));
};
const applyCredit = (
  key: Key,
  customerId: string,
  orderId: string,
  amountVnd: number,
  branchId = w.B,
) =>
  record(key, customerId, {
    branchId,
    amountVnd,
    method: 'credit',
    orderId,
  });
const billing = async (customerId: string) => {
  const reply = await request(w, 'owner', 'GET', `/customers/${customerId}/billing`);
  expect(reply.status, reply.text).toBe(200);
  return billingSummarySchema.parse(json(reply.text));
};
const payments = async (customerId: string) => {
  const reply = await request(w, 'owner', 'GET', `/customers/${customerId}/payments?limit=50`);
  expect(reply.status, reply.text).toBe(200);
  return customerPaymentListSchema.parse(json(reply.text)).items;
};

beforeAll(async () => {
  w = await buildProfileWorld('customer-billing-credit');
  serviceId = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, 'Treatment', 30, 0)`),
  );
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('applying customer credit to an order', () => {
  it('settles a new order from an earlier overpayment without collecting more cash', async () => {
    const customerId = await freshCustomer();
    const first = await createOrder(customerId, 500_000);
    await recordCash(customerId, 800_000, first.id);
    expect(await billing(customerId)).toEqual({
      orderedVnd: 500_000,
      collectedVnd: 800_000,
      debtVnd: -300_000,
      creditVnd: 300_000,
      creditAvailableVnd: 300_000,
    });

    const second = await createOrder(customerId, 300_000);
    expect(await billing(customerId)).toEqual({
      orderedVnd: 800_000,
      collectedVnd: 800_000,
      debtVnd: 0,
      creditVnd: 0,
      creditAvailableVnd: 300_000,
    });

    const revenue = async () => {
      const reply = await request(w, 'owner', 'GET', '/reports/revenue');
      expect(reply.status, reply.text).toBe(200);
      return revenueReportSchema.parse(json(reply.text)).totalVnd;
    };
    const revenueBefore = await revenue();
    const applied = await applyCredit('owner', customerId, second.id, 300_000);
    expect(applied.status, applied.text).toBe(201);
    expect(await revenue()).toBe(revenueBefore);
    expect(applied.headers['cache-control']).toBe('no-store');
    const credit = customerPaymentSchema.parse(json(applied.text));
    expect(credit).toMatchObject({
      orderId: second.id,
      branchId: w.B,
      amountVnd: 300_000,
      method: 'credit',
      kind: 'credit',
      reversesPaymentId: null,
      reason: null,
      reversed: false,
    });
    expect(await billing(customerId)).toEqual({
      orderedVnd: 800_000,
      collectedVnd: 800_000,
      debtVnd: 0,
      creditVnd: 0,
      creditAvailableVnd: 0,
    });
    expect((await payments(customerId)).find((row) => row.id === credit.id)?.kind).toBe('credit');
    const audit = await withTenant(
      w.ta,
      async (tx) =>
        (
          await tx.execute<{ method: string }>(
            sql`SELECT after ->> 'method' AS method FROM audit_logs
            WHERE action = 'customer.payment_recorded' AND object_id = ${credit.id}`,
          )
        ).rows,
    );
    expect(audit).toEqual([{ method: 'credit' }]);
    const reverseCredit = await request(
      w,
      'owner',
      'POST',
      `/customers/${customerId}/payments/${credit.id}/reverse`,
      { reason: 'Nhap nham' },
    );
    expect(codeOf(reverseCredit)).toBe('409 PAYMENT_NOT_REVERSIBLE');
  });

  it('rejects insufficient credit, more than the order remaining and missing order', async () => {
    const customerId = await freshCustomer();
    const order = await createOrder(customerId, 100_000);
    expect(codeOf(await applyCredit('owner', customerId, order.id, 100_000))).toBe(
      '422 CREDIT_INSUFFICIENT',
    );

    await recordCash(customerId, 100_000);
    expect(codeOf(await applyCredit('owner', customerId, order.id, 150_000))).toBe(
      '422 CREDIT_EXCEEDS_REMAINING',
    );

    const noOrder = await record('owner', customerId, {
      branchId: w.B,
      amountVnd: 100_000,
      method: 'credit',
    });
    expect(codeOf(noOrder)).toBe('400 BAD_REQUEST');

    const foreignOrder = await createOrder(w.k.kC, 50_000);
    expect(codeOf(await applyCredit('owner', customerId, foreignOrder.id, 50_000))).toBe(
      '422 ORDER_CUSTOMER_MISMATCH',
    );

    const cancelled = await createOrder(customerId, 50_000);
    const cancelReply = await request(
      w,
      'owner',
      'POST',
      `/customers/${customerId}/orders/${cancelled.id}/cancel`,
      { reason: 'Nhap nham' },
    );
    expect(cancelReply.status, cancelReply.text).toBe(200);
    expect(codeOf(await applyCredit('owner', customerId, cancelled.id, 50_000))).toBe(
      '409 ORDER_NOT_EDITABLE',
    );
  });

  it('refuses to reverse a payment whose credit is in use, then allows it after cancel', async () => {
    const customerId = await freshCustomer();
    const first = await createOrder(customerId, 100_000);
    const second = await createOrder(customerId, 100_000);
    const paid = await recordCash(customerId, 200_000, first.id);
    expect((await applyCredit('owner', customerId, second.id, 100_000)).status).toBe(201);

    const blocked = await request(
      w,
      'owner',
      'POST',
      `/customers/${customerId}/payments/${paid.id}/reverse`,
      { reason: 'Nhap nham' },
    );
    expect(codeOf(blocked)).toBe('409 PAYMENT_CREDIT_IN_USE');

    const cancelReply = await request(
      w,
      'owner',
      'POST',
      `/customers/${customerId}/orders/${second.id}/cancel`,
      { reason: 'Nhap nham' },
    );
    expect(cancelReply.status, cancelReply.text).toBe(200);
    const reversed = await request(
      w,
      'owner',
      'POST',
      `/customers/${customerId}/payments/${paid.id}/reverse`,
      { reason: 'Nhap nham' },
    );
    expect(reversed.status, reversed.text).toBe(201);
    expect(customerPaymentSchema.parse(json(reversed.text)).kind).toBe('reversal');
  });

  it('ktvB and doctor are denied (403), out of scope and another tenant answer the same 404', async () => {
    const customerId = await freshCustomer();
    const order = await createOrder(customerId, 100_000);
    await recordCash(customerId, 100_000);

    for (const key of ['ktvB', 'doctor'] as const)
      expect(codeOf(await applyCredit(key, customerId, order.id, 50_000))).toBe(
        '403 PERMISSION_DENIED',
      );

    // kB is outside saleB's assigned scope; the ownerT2 request is another tenant.
    const kBOrder = await createOrder(w.k.kB, 100_000);
    await recordCash(w.k.kB, 100_000);
    const misses = [
      await applyCredit('saleB', w.k.kB, kBOrder.id, 50_000),
      await applyCredit('ownerT2', w.k.kB, kBOrder.id, 50_000),
      await applyCredit('owner', 'not-a-uuid', kBOrder.id, 50_000),
    ];
    for (const reply of misses) expect(reply.status, reply.text).toBe(404);
    const bodies = misses.map((reply) => problemOf(reply.text));
    for (const body of bodies.slice(1)) expect(body).toEqual(bodies[0]);
  });
});
