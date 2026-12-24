// S19-04b: the customer payment routes (record and reverse) over real HTTP, spa_app under RLS,
// permissions reloaded per call (CLAUDE.md invariants 1, 2, 7, 8; permissions.md §7.14). Four cases:
// customer.payment and customer.view in scope 201, missing permission 403, out of scope 404,
// another tenant 404 with the same body; malformed params answer the same 404. No external service.
import { customerOrderSchema, customerPaymentSchema } from '@spamkt/shared';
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

const REASON = 'Khach doi lich';
const paymentBody = (patch: Record<string, unknown> = {}) => ({
  branchId: w.B,
  amountVnd: 100_000,
  method: 'cash',
  ...patch,
});
const record = (key: Key, customerId: string, body: unknown = paymentBody()) =>
  request(w, key, 'POST', `/customers/${customerId}/payments`, body);
const reverse = (
  key: Key,
  customerId: string,
  paymentId: string,
  body: unknown = { reason: REASON },
) => request(w, key, 'POST', `/customers/${customerId}/payments/${paymentId}/reverse`, body);
const createOrder = async (customerId: string) => {
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/orders`, {
    branchId: w.B,
    items: [{ kind: 'service', serviceId, unitPriceVnd: 100_000 }],
  });
  expect(reply.status, reply.text).toBe(201);
  return customerOrderSchema.parse(json(reply.text));
};

beforeAll(async () => {
  w = await buildProfileWorld('customer-payments');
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

describe('customer payment routes', () => {
  it.each([
    ['owner', 'kB'],
    ['mgrB', 'kB'],
    ['saleB', 'kSale'],
  ] as const)(
    '%s records and reverses a payment of %s (201/201, no-store)',
    async (key, customer) => {
      const customerId = w.k[customer];
      const created = await record(key, customerId);
      expect(created.status, created.text).toBe(201);
      expect(created.headers['cache-control']).toBe('no-store');
      const payment = customerPaymentSchema.parse(json(created.text));
      expect(payment).toMatchObject({
        orderId: null,
        branchId: w.B,
        amountVnd: 100_000,
        method: 'cash',
        kind: 'payment',
        reversesPaymentId: null,
        reason: null,
        actorUserId: w.actors[key].userId,
        reversed: false,
      });

      const reversed = await reverse(key, customerId, payment.id);
      expect(reversed.status, reversed.text).toBe(201);
      expect(reversed.headers['cache-control']).toBe('no-store');
      const reversal = customerPaymentSchema.parse(json(reversed.text));
      expect(reversal).toMatchObject({
        orderId: null,
        branchId: w.B,
        amountVnd: 100_000,
        method: 'cash',
        kind: 'reversal',
        reversesPaymentId: payment.id,
        reason: REASON,
        actorUserId: w.actors[key].userId,
        reversed: false,
      });
      expect(reversal.id).not.toBe(payment.id);
    },
  );

  it('ktvB and doctor are denied both routes (403 PERMISSION_DENIED)', async () => {
    for (const key of ['ktvB', 'doctor'] as const) {
      expect(codeOf(await record(key, w.k.kB))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await reverse(key, w.k.kB, uuidv7()))).toBe('403 PERMISSION_DENIED');
    }
  });

  it('saleB on kB answers 404 on both routes', async () => {
    const payment = customerPaymentSchema.parse(json((await record('owner', w.k.kB)).text));
    expect(codeOf(await record('saleB', w.k.kB))).toBe('404 NOT_FOUND');
    expect(codeOf(await reverse('saleB', w.k.kB, payment.id))).toBe('404 NOT_FOUND');
  });

  it('out of scope, another tenant, malformed ids and another customer payment give the same 404 body', async () => {
    const paymentB = customerPaymentSchema.parse(json((await record('owner', w.k.kB)).text));
    const paymentC = customerPaymentSchema.parse(json((await record('owner', w.k.kC)).text));

    const recordMisses = [
      await record('ownerT2', w.k.kB),
      await record('owner', w.k.kForeign),
      await record('owner', 'not-a-uuid'),
    ];
    for (const reply of recordMisses) expect(reply.status, reply.text).toBe(404);
    const recordBodies = recordMisses.map((reply) => problemOf(reply.text));
    for (const body of recordBodies.slice(1)) expect(body).toEqual(recordBodies[0]);

    const reverseMisses = [
      await reverse('ownerT2', w.k.kB, paymentB.id),
      await reverse('owner', w.k.kForeign, uuidv7()),
      await reverse('owner', 'not-a-uuid', uuidv7()),
      await reverse('owner', w.k.kB, uuidv7()),
      await reverse('owner', w.k.kB, 'not-a-uuid'),
      await reverse('owner', w.k.kB, paymentC.id),
    ];
    for (const reply of reverseMisses) expect(reply.status, reply.text).toBe(404);
    const reverseBodies = reverseMisses.map((reply) => problemOf(reply.text));
    for (const body of reverseBodies.slice(1)) expect(body).toEqual(reverseBodies[0]);
  });

  it.each([
    ['amountVnd 0', { amountVnd: 0 }],
    ['amountVnd -1', { amountVnd: -1 }],
    ['amountVnd 1.5', { amountVnd: 1.5 }],
    ['amountVnd string', { amountVnd: '100' }],
    ['method momo', { method: 'momo' }],
    ['extra field', { note: 'x' }],
  ])('record rejects %s with 400 BAD_REQUEST', async (_name, patch) => {
    expect(codeOf(await record('owner', w.k.kB, paymentBody(patch)))).toBe('400 BAD_REQUEST');
  });

  it('reverse rejects a blank reason with 400 BAD_REQUEST', async () => {
    const payment = customerPaymentSchema.parse(json((await record('owner', w.k.kB)).text));
    for (const reason of ['', '   '])
      expect(codeOf(await reverse('owner', w.k.kB, payment.id, { reason }))).toBe(
        '400 BAD_REQUEST',
      );
  });

  it('foreign order, second reverse and reversing a reversal answer 422/409/409 with their codes', async () => {
    const foreignOrder = await createOrder(w.k.kC);
    expect(codeOf(await record('owner', w.k.kB, paymentBody({ orderId: foreignOrder.id })))).toBe(
      '422 ORDER_CUSTOMER_MISMATCH',
    );

    const ownOrder = await createOrder(w.k.kB);
    const linked = await record('owner', w.k.kB, paymentBody({ orderId: ownOrder.id }));
    expect(linked.status, linked.text).toBe(201);
    const linkedPayment = customerPaymentSchema.parse(json(linked.text));
    expect(linkedPayment.orderId).toBe(ownOrder.id);

    const first = await reverse('owner', w.k.kB, linkedPayment.id);
    expect(first.status, first.text).toBe(201);
    const reversal = customerPaymentSchema.parse(json(first.text));
    expect(reversal.kind).toBe('reversal');
    expect(reversal.reversesPaymentId).toBe(linkedPayment.id);
    expect(codeOf(await reverse('owner', w.k.kB, linkedPayment.id))).toBe(
      '409 PAYMENT_ALREADY_REVERSED',
    );
    expect(codeOf(await reverse('owner', w.k.kB, reversal.id))).toBe('409 PAYMENT_NOT_REVERSIBLE');
  });

  it('two parallel reverses of one payment answer one 201 and one 409', async () => {
    const payment = customerPaymentSchema.parse(json((await record('owner', w.k.kB)).text));
    const replies = await Promise.all([
      reverse('owner', w.k.kB, payment.id),
      reverse('owner', w.k.kB, payment.id),
    ]);
    expect(replies.map((reply) => reply.status).sort((a, b) => a - b)).toEqual([201, 409]);
    const conflict = replies.find((reply) => reply.status === 409)!;
    expect(codeOf(conflict)).toBe('409 PAYMENT_ALREADY_REVERSED');
    const ok = replies.find((reply) => reply.status === 201)!;
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(customerPaymentSchema.parse(json(ok.text)).kind).toBe('reversal');
  });

  it('denies saleB record after customer.payment is deleted from the sale role (last)', async () => {
    expect((await record('saleB', w.k.kSale)).status).toBe(201);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions
        WHERE tenant_id = ${w.ta} AND permission_key = 'customer.payment'
          AND role_id = (
            SELECT role_id FROM user_branch_roles
            WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.saleB.userId}
          )`),
    );
    expect(codeOf(await record('saleB', w.k.kSale))).toBe('403 PERMISSION_DENIED');
  });
});
