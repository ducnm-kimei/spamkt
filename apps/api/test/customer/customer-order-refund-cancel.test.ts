// Cancel an order with reversePayments: reverses every unreversed payment linked to the order in
// the same transaction, leaves general payments alone, requires customer.payment, and rolls back
// the whole cancel when a reversal cannot be written. Real HTTP, spa_app under RLS.
import {
  customerOrderListSchema,
  customerOrderSchema,
  customerPaymentListSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

const REASON = 'Khách đổi ý, hoàn tiền';
const createOrder = (key: Key, customerId: string, branchId = w.B) =>
  request(w, key, 'POST', `/customers/${customerId}/orders`, {
    branchId,
    items: [{ kind: 'service', serviceId, unitPriceVnd: 100_000 }],
  });
const orderOf = (reply: { status: number; text: string }) => {
  expect(reply.status, reply.text).toBe(201);
  return customerOrderSchema.parse(json(reply.text));
};
const recordPayment = (
  key: Key,
  customerId: string,
  body: { orderId?: string | null; amountVnd?: number; branchId?: string } = {},
) =>
  request(w, key, 'POST', `/customers/${customerId}/payments`, {
    branchId: body.branchId ?? w.B,
    amountVnd: body.amountVnd ?? 100_000,
    method: 'cash',
    ...(body.orderId === undefined ? {} : { orderId: body.orderId }),
  });
const reverse = (key: Key, customerId: string, paymentId: string) =>
  request(w, key, 'POST', `/customers/${customerId}/payments/${paymentId}/reverse`, {
    reason: 'Ghi nhầm',
  });
const cancel = (
  key: Key,
  customerId: string,
  orderId: string,
  body: Record<string, unknown> = { reason: REASON, reversePayments: true },
) => request(w, key, 'POST', `/customers/${customerId}/orders/${orderId}/cancel`, body);
const paymentsOf = async (key: Key, customerId: string) => {
  const reply = await request(w, key, 'GET', `/customers/${customerId}/payments`);
  expect(reply.status, reply.text).toBe(200);
  return customerPaymentListSchema.parse(json(reply.text)).items;
};
const orderStatus = (orderId: string) =>
  withTenant(
    w.ta,
    async (tx) =>
      (
        await tx.execute<{ status: string; cancelReason: string | null }>(
          sql`SELECT status, cancel_reason AS "cancelReason" FROM customer_orders
            WHERE id = ${orderId}::uuid`,
        )
      ).rows[0]!,
  );
const auditsOfOrder = (orderId: string) =>
  withTenant(
    w.ta,
    async (tx) =>
      (
        await tx.execute<{ action: string; after: Record<string, unknown> }>(sql`
          SELECT action, after FROM audit_logs
          WHERE (action = 'customer.order_cancelled' AND object_id = ${orderId}::uuid)
             OR (action = 'customer.payment_reversed' AND after->>'orderId' = ${orderId})
          ORDER BY created_at, id`)
      ).rows,
  );
async function newCustomer(): Promise<string> {
  const id = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${id}, ${w.ta}, 'manual')`),
  );
  return id;
}

beforeAll(async () => {
  w = await buildProfileWorld('order-refund-cancel');
  serviceId = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, 'Treatment', 30, 0)`);
    // editB gets scoped order+payment writes at branch B (for the out-of-scope rollback case).
    await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT tenant_id, role_id, p.key, 'branch'
      FROM user_branch_roles
      JOIN (VALUES ('customer.order'), ('customer.payment')) AS p(key) ON true
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId}`);
    // viewAll only gets customer.order: it can cancel, but not reverse payments.
    await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT tenant_id, role_id, 'customer.order', 'all'
      FROM user_branch_roles
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.viewAll.userId}`);
  });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('cancelCustomerOrder reversePayments', () => {
  it('reverses every unreversed linked payment in the cancel transaction, leaving general and already-reversed ones alone', async () => {
    const customerId = await newCustomer();
    const order = orderOf(await createOrder('owner', customerId));
    const first = await recordPayment('owner', customerId, {
      orderId: order.id,
      amountVnd: 60_000,
    });
    const second = await recordPayment('owner', customerId, {
      orderId: order.id,
      amountVnd: 40_000,
    });
    const general = await recordPayment('owner', customerId, { amountVnd: 50_000 });
    const already = await recordPayment('owner', customerId, {
      orderId: order.id,
      amountVnd: 10_000,
    });
    for (const reply of [first, second, general, already])
      expect(reply.status, reply.text).toBe(201);
    const paymentId = (reply: { text: string }) => json(reply.text).id as string;
    const pendingIds = [paymentId(first), paymentId(second)];
    expect((await reverse('owner', customerId, paymentId(already))).status).toBe(201);

    const cancelled = await cancel('owner', customerId, order.id);
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(customerOrderSchema.parse(json(cancelled.text)).status).toBe('cancelled');

    const after = await paymentsOf('owner', customerId);
    const byReverseId = new Map(
      after.filter((p) => p.kind === 'reversal').map((p) => [p.reversesPaymentId, p]),
    );
    for (const id of [...pendingIds, paymentId(already)]) {
      const reversal = byReverseId.get(id);
      expect(reversal).toBeDefined();
      expect(reversal).toMatchObject({
        orderId: order.id,
        branchId: w.B,
        amountVnd: id === paymentId(first) ? 60_000 : id === paymentId(second) ? 40_000 : 10_000,
        method: 'cash',
        kind: 'reversal',
        reversesPaymentId: id,
        reason: id === paymentId(already) ? 'Ghi nhầm' : REASON,
        actorUserId: w.actors.owner.userId,
        reversed: false,
      });
    }
    expect(byReverseId.has(paymentId(general))).toBe(false);
    expect(byReverseId.size).toBe(3);
    const generalAfter = after.find((p) => p.id === paymentId(general))!;
    expect(generalAfter.reversed).toBe(false);
    for (const p of after.filter((p) => pendingIds.includes(p.id))) expect(p.reversed).toBe(true);

    const audits = await auditsOfOrder(order.id);
    expect(audits.filter((a) => a.action === 'customer.order_cancelled')).toHaveLength(1);
    expect(audits.filter((a) => a.action === 'customer.payment_reversed')).toHaveLength(3);
    for (const audit of audits.filter((a) => a.action === 'customer.payment_reversed')) {
      expect(audit.after).toMatchObject({
        customerId,
        branchId: w.B,
        orderId: order.id,
        method: 'cash',
      });
    }
  });

  it('reverses nothing when reversePayments is false', async () => {
    const customerId = await newCustomer();
    const order = orderOf(await createOrder('owner', customerId));
    const payment = await recordPayment('owner', customerId, { orderId: order.id });
    expect(payment.status, payment.text).toBe(201);
    const cancelled = await cancel('owner', customerId, order.id, {
      reason: REASON,
      reversePayments: false,
    });
    expect(cancelled.status, cancelled.text).toBe(200);
    const after = await paymentsOf('owner', customerId);
    expect(after.some((p) => p.kind === 'reversal')).toBe(false);
    expect(after.find((p) => p.id === json(payment.text).id)?.reversed).toBe(false);
  });

  it('rejects reversePayments without customer.payment with 403 and leaves the order active', async () => {
    const customerId = await newCustomer();
    const order = orderOf(await createOrder('owner', customerId));
    const payment = await recordPayment('owner', customerId, { orderId: order.id });
    expect(payment.status, payment.text).toBe(201);

    expect(codeOf(await cancel('viewAll', customerId, order.id))).toBe('403 PERMISSION_DENIED');
    expect(await orderStatus(order.id)).toEqual({ status: 'active', cancelReason: null });
    expect((await paymentsOf('owner', customerId)).some((p) => p.kind === 'reversal')).toBe(false);
  });

  it('answers the same 404 for an out-of-scope actor, another tenant and an unknown order, and writes nothing', async () => {
    const order = orderOf(await createOrder('owner', w.k.kB, w.C));
    const payment = await recordPayment('owner', w.k.kB, {
      orderId: order.id,
      branchId: w.C,
    });
    expect(payment.status, payment.text).toBe(201);
    const paymentId = json(payment.text).id as string;

    const outOfScope = await cancel('editB', w.k.kB, order.id);
    const foreign = await cancel('ownerT2', w.k.kB, order.id);
    const unknown = await cancel('ownerT2', w.k.kB, uuidv7());
    for (const reply of [outOfScope, foreign, unknown]) {
      expect(reply.status, reply.text).toBe(404);
    }
    expect(problemOf(foreign.text)).toEqual(problemOf(unknown.text));
    expect(await orderStatus(order.id)).toEqual({ status: 'active', cancelReason: null });
    const after = await paymentsOf('owner', w.k.kB);
    expect(after.find((p) => p.id === paymentId)?.reversed).toBe(false);
  });

  it('rolls back the cancel and earlier reversals when a linked payment is outside the payment scope', async () => {
    // Owner records the payment at branch C while the order is at branch B. editB can cancel the
    // branch-B order but cannot write a reversal at branch C, so the whole transaction rolls back.
    const order = orderOf(await createOrder('owner', w.k.kB, w.B));
    const payment = await recordPayment('owner', w.k.kB, { orderId: order.id, branchId: w.C });
    expect(payment.status, payment.text).toBe(201);

    expect(codeOf(await cancel('editB', w.k.kB, order.id))).toBe('404 NOT_FOUND');
    expect(await orderStatus(order.id)).toEqual({ status: 'active', cancelReason: null });
    const listed = customerOrderListSchema.parse(
      json((await request(w, 'owner', 'GET', `/customers/${w.k.kB}/orders`)).text),
    );
    expect(listed.items.find((item) => item.id === order.id)?.status).toBe('active');
    const after = await paymentsOf('owner', w.k.kB);
    expect(after.find((p) => p.id === json(payment.text).id)?.reversed).toBe(false);
    expect(await auditsOfOrder(order.id)).toEqual([]);
  });
});
