// Apply a customer's existing credit to an active order through the payment route, over real HTTP,
// spa_app under RLS, permissions reloaded per call. Four cases: allowed in scope 201, missing
// permission 403, out of scope 404, another tenant 404 with the same body. No external service.
import {
  billingSummarySchema,
  customerOrderSchema,
  customerPaymentListSchema,
  customerPaymentSchema,
  recordedCustomerPaymentSchema,
  revenueReportSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { closeGrant } from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import { billingWriteAccessOf } from '../../src/modules/customer/billing/customer-billing.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import {
  type BalanceWorld,
  makeVoucherOrder,
  rawCredit,
  rawGrant,
  rows,
  todayPlus,
} from './customer-balance-fixture.js';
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
      cashCreditVnd: 300_000,
      grantCreditVnd: 0,
      grantAppliedVnd: 0,
      grants: [],
    });

    const second = await createOrder(customerId, 300_000);
    expect(await billing(customerId)).toEqual({
      orderedVnd: 800_000,
      collectedVnd: 800_000,
      debtVnd: 0,
      creditVnd: 0,
      creditAvailableVnd: 300_000,
      cashCreditVnd: 300_000,
      grantCreditVnd: 0,
      grantAppliedVnd: 0,
      grants: [],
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
    const credit = recordedCustomerPaymentSchema.parse(json(applied.text));
    expect(credit.allocations).toEqual([{ grantId: null, amountVnd: 300_000 }]);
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
      cashCreditVnd: 0,
      grantCreditVnd: 0,
      grantAppliedVnd: 0,
      grants: [],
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

// S32-02c: the same route spends open grants first (V3), then cash; the balance, the debt and the
// payment list read from the ledger. A grant is written raw: nothing in the product creates one yet.
describe('applying a grant-funded balance through the payment route (S32-02c)', () => {
  const allScope = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
  /** The fixture world for `customerId` in this suite's tenant (raw ledger helpers only). */
  const ledgerOf = (customerId: string): BalanceWorld => ({
    tenantId: w.ta,
    branchId: w.B,
    userId: w.actors.owner.userId,
    serviceId,
    kept: customerId,
    merged: customerId,
    access: billingWriteAccessOf(
      { isOwner: false, permissions: { 'customer.view': allScope, 'customer.order': allScope } },
      w.actors.owner.userId,
      'customer.order',
    ),
  });
  const ledgerRows = (customerId: string) =>
    rows<{
      id: string;
      kind: string;
      grantId: string | null;
      amount: string;
      orderId: string | null;
    }>(
      ledgerOf(customerId),
      sql`SELECT id::text AS id, kind, grant_id::text AS "grantId", amount_vnd::text AS amount,
          order_id::text AS "orderId"
        FROM customer_payments WHERE customer_id = ${customerId}::uuid ORDER BY created_at, id`,
    );
  const revenueTotal = async () => {
    const reply = await request(w, 'owner', 'GET', '/reports/revenue');
    expect(reply.status, reply.text).toBe(200);
    return revenueReportSchema.parse(json(reply.text)).totalVnd;
  };

  it('spends a voucher grant on a later order: no revenue, debt 0, balance left', async () => {
    const customerId = await freshCustomer();
    const ledger = ledgerOf(customerId);
    const grantId = await rawGrant(ledger, { expiresOn: null, amountVnd: 10_000_000 });
    const paidOrder = await createOrder(customerId, 7_000_000);
    await recordCash(customerId, 7_000_000, paidOrder.id);
    const order = await createOrder(customerId, 3_000_000);
    const revenueBefore = await revenueTotal();
    const reply = await applyCredit('owner', customerId, order.id, 3_000_000);
    expect(reply.status, reply.text).toBe(201);
    const credit = recordedCustomerPaymentSchema.parse(json(reply.text));
    expect(credit).toMatchObject({ amountVnd: 3_000_000, kind: 'credit', method: 'credit' });
    expect(credit.allocations).toEqual([{ grantId, amountVnd: 3_000_000 }]);
    expect(await billing(customerId)).toEqual({
      orderedVnd: 10_000_000,
      collectedVnd: 7_000_000,
      debtVnd: 0,
      creditVnd: 0,
      creditAvailableVnd: 7_000_000,
      cashCreditVnd: 0,
      grantCreditVnd: 7_000_000,
      grantAppliedVnd: 3_000_000,
      grants: [
        {
          id: grantId,
          amountVnd: 10_000_000,
          remainingVnd: 7_000_000,
          expiresOn: null,
          open: true,
          voucherName: null,
        },
      ],
    });
    expect(await revenueTotal()).toBe(revenueBefore);
  });

  it('does not let grant balance buy a voucher and writes no ledger row', async () => {
    const customerId = await freshCustomer();
    const ledger = ledgerOf(customerId);
    await rawGrant(ledger, { expiresOn: null, amountVnd: 10_000_000 });
    const orderId = await makeVoucherOrder(ledger, 3_000_000);
    const before = await ledgerRows(customerId);
    const refused = await applyCredit('owner', customerId, orderId, 3_000_000);
    expect(codeOf(refused)).toBe('422 CREDIT_INSUFFICIENT');
    expect(await ledgerRows(customerId)).toEqual(before);
  });

  it('splits one credit into a grant row and a cash row, grant first', async () => {
    const customerId = await freshCustomer();
    const ledger = ledgerOf(customerId);
    const grantId = await rawGrant(ledger, { expiresOn: null, amountVnd: 4_000_000 });
    await recordCash(customerId, 8_000_000);
    const order = await createOrder(customerId, 10_000_000);
    const reply = await applyCredit('owner', customerId, order.id, 10_000_000);
    expect(reply.status, reply.text).toBe(201);
    expect(recordedCustomerPaymentSchema.parse(json(reply.text)).amountVnd).toBe(10_000_000);
    const credits = (await ledgerRows(customerId)).filter((row) => row.kind === 'credit');
    expect(credits).toHaveLength(2);
    expect(credits.map((row) => [row.grantId, row.amount]).sort()).toEqual(
      [
        [grantId, '4000000'],
        [null, '6000000'],
      ].sort(),
    );
    const list = await payments(customerId);
    expect(list.filter((row) => row.kind === 'credit')).toHaveLength(2);
    // V4: debt = ordered 10M - net cash 8M - grant spent 4M = -2M, the 2M of cash still unassigned
    expect(await billing(customerId)).toMatchObject({
      debtVnd: -2_000_000,
      creditVnd: 2_000_000,
      creditAvailableVnd: 2_000_000,
    });
  });

  const funds: [string, (id: string) => Promise<unknown>][] = [
    ['grant', (id) => rawGrant(ledgerOf(id), { expiresOn: null, amountVnd: 10_000_000 })],
    ['cash', (id) => recordCash(id, 10_000_000)],
  ];
  it.each(funds)(
    'lets exactly one of two concurrent credits win a %s balance',
    async (_name, fund) => {
      const customerId = await freshCustomer();
      await fund(customerId);
      const first = await createOrder(customerId, 10_000_000);
      const second = await createOrder(customerId, 10_000_000);
      const replies = await Promise.all([
        applyCredit('owner', customerId, first.id, 10_000_000),
        applyCredit('owner', customerId, second.id, 10_000_000),
      ]);
      expect(replies.map((reply) => reply.status).sort()).toEqual([201, 422]);
      const refused = replies.find((reply) => reply.status === 422)!;
      expect(codeOf(refused)).toBe('422 CREDIT_INSUFFICIENT');
      const spent = (await ledgerRows(customerId))
        .filter((row) => row.kind === 'credit')
        .reduce((total, row) => total + Number(row.amount), 0);
      expect(spent).toBe(10_000_000);
    },
  );

  it('keeps the four permission outcomes for a grant-funded credit', async () => {
    const customerId = await freshCustomer();
    await rawGrant(ledgerOf(customerId), { expiresOn: null, amountVnd: 1_000_000 });
    const order = await createOrder(customerId, 1_000_000);
    const creditRows = async () =>
      (await ledgerRows(customerId)).filter((row) => row.kind === 'credit').length;

    expect(codeOf(await applyCredit('ktvB', customerId, order.id, 100_000))).toBe(
      '403 PERMISSION_DENIED',
    );
    const misses = [
      await applyCredit('saleB', customerId, order.id, 100_000),
      await applyCredit('ownerT2', customerId, order.id, 100_000),
    ];
    for (const reply of misses) expect(reply.status, reply.text).toBe(404);
    expect(problemOf(misses[1]!.text)).toEqual(problemOf(misses[0]!.text));
    expect(await creditRows()).toBe(0);

    const allowed = await applyCredit('owner', customerId, order.id, 1_000_000);
    expect(allowed.status, allowed.text).toBe(201);
    expect(await creditRows()).toBe(1);
  });

  it('gives back an open grant on cancel and loses an expired one, with the amounts in the audit', async () => {
    const customerId = await freshCustomer();
    const ledger = ledgerOf(customerId);
    const openExpiry = await todayPlus(ledger, 30);
    const openGrant = await rawGrant(ledger, { expiresOn: openExpiry, amountVnd: 6_000_000 });
    const openOrder = await createOrder(customerId, 6_000_000);
    expect((await applyCredit('owner', customerId, openOrder.id, 6_000_000)).status).toBe(201);
    expect((await billing(customerId)).creditAvailableVnd).toBe(0);
    const cancelOpen = await request(
      w,
      'owner',
      'POST',
      `/customers/${customerId}/orders/${openOrder.id}/cancel`,
      { reason: 'Khach doi y' },
    );
    expect(cancelOpen.status, cancelOpen.text).toBe(200);
    expect(await billing(customerId)).toEqual({
      orderedVnd: 0,
      collectedVnd: 0,
      debtVnd: 0,
      creditVnd: 0,
      creditAvailableVnd: 6_000_000,
      cashCreditVnd: 0,
      grantCreditVnd: 6_000_000,
      grantAppliedVnd: 0,
      grants: [
        {
          id: openGrant,
          amountVnd: 6_000_000,
          remainingVnd: 6_000_000,
          expiresOn: openExpiry,
          open: true,
          voucherName: null,
        },
      ],
    });

    const expiredCustomer = await freshCustomer();
    const expiredLedger = ledgerOf(expiredCustomer);
    const expired = await rawGrant(expiredLedger, {
      expiresOn: await todayPlus(expiredLedger, -1),
      amountVnd: 3_000_000,
    });
    const expiredOrder = await createOrder(expiredCustomer, 3_000_000);
    await rawCredit(expiredLedger, {
      orderId: expiredOrder.id,
      grantId: expired,
      amountVnd: 3_000_000,
    });
    const cancelExpired = await request(
      w,
      'owner',
      'POST',
      `/customers/${expiredCustomer}/orders/${expiredOrder.id}/cancel`,
      { reason: 'Khach doi y' },
    );
    expect(cancelExpired.status, cancelExpired.text).toBe(200);
    expect((await billing(expiredCustomer)).creditAvailableVnd).toBe(0);
    const audit = await rows<{ after: Record<string, unknown> }>(
      expiredLedger,
      sql`SELECT after FROM audit_logs
        WHERE action = 'customer.order_cancelled' AND object_id = ${expiredOrder.id}`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.after).toMatchObject({ grantLostVnd: 3_000_000 });
    expect(audit[0]!.after).not.toHaveProperty('grantReturnedVnd');
  });

  it('shows no debt for an order paid entirely by a grant, before and after cancel', async () => {
    const customerId = await freshCustomer();
    await rawGrant(ledgerOf(customerId), { expiresOn: null, amountVnd: 5_000_000 });
    const order = await createOrder(customerId, 5_000_000);
    expect((await applyCredit('owner', customerId, order.id, 5_000_000)).status).toBe(201);
    expect(await billing(customerId)).toMatchObject({
      orderedVnd: 5_000_000,
      collectedVnd: 0,
      debtVnd: 0,
      creditVnd: 0,
    });
    const cancel = await request(
      w,
      'owner',
      'POST',
      `/customers/${customerId}/orders/${order.id}/cancel`,
      { reason: 'Khach doi y' },
    );
    expect(cancel.status, cancel.text).toBe(200);
    expect(await billing(customerId)).toMatchObject({ orderedVnd: 0, debtVnd: 0, creditVnd: 0 });
  });

  it('reverses cash that no credit depends on, refuses cash that funds a cash credit, and never a grant row', async () => {
    const customerId = await freshCustomer();
    const ledger = ledgerOf(customerId);
    const grantId = await rawGrant(ledger, { expiresOn: null, amountVnd: 4_000_000 });
    const order = await createOrder(customerId, 10_000_000);
    const cashPaid = await recordCash(customerId, 6_000_000, order.id);
    await rawCredit(ledger, { orderId: order.id, grantId, amountVnd: 4_000_000 });
    const reverse = (owner: string, id: string) =>
      request(w, 'owner', 'POST', `/customers/${owner}/payments/${id}/reverse`, {
        reason: 'Nhap nham',
      });
    expect(codeOf(await reverse(customerId, grantId))).toBe('409 PAYMENT_NOT_REVERSIBLE');
    const reversed = await reverse(customerId, cashPaid.id);
    expect(reversed.status, reversed.text).toBe(201);

    const other = await freshCustomer();
    const first = await createOrder(other, 100_000);
    const second = await createOrder(other, 100_000);
    const funding = await recordCash(other, 200_000, first.id);
    expect((await applyCredit('owner', other, second.id, 100_000)).status).toBe(201);
    expect(codeOf(await reverse(other, funding.id))).toBe('409 PAYMENT_CREDIT_IN_USE');
  });

  it('spends a grant created on a merged profile through the kept customer', async () => {
    const kept = await freshCustomer();
    const merged = await freshCustomer();
    await rawGrant(ledgerOf(kept), { expiresOn: null, amountVnd: 2_000_000, customerId: merged });
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${kept}::uuid, merged_at = now()
        WHERE id = ${merged}::uuid`),
    );
    const order = await createOrder(kept, 2_000_000);
    expect((await billing(kept)).creditAvailableVnd).toBe(2_000_000);
    const reply = await applyCredit('owner', kept, order.id, 2_000_000);
    expect(reply.status, reply.text).toBe(201);
    expect((await billing(kept)).creditAvailableVnd).toBe(0);
  });

  it('never lists grant or grant_close rows and keeps the list parseable', async () => {
    const customerId = await freshCustomer();
    const ledger = ledgerOf(customerId);
    const grantId = await rawGrant(ledger, { expiresOn: null, amountVnd: 1_000_000 });
    const closed = await withTenant(w.ta, (tx) =>
      closeGrant(tx, { grantId, reason: 'voided', actorUserId: w.actors.owner.userId }),
    );
    expect(closed).toMatchObject({ ok: true, status: 'closed' });
    await recordCash(customerId, 50_000);
    const reply = await request(w, 'owner', 'GET', `/customers/${customerId}/payments?limit=50`);
    expect(reply.status, reply.text).toBe(200);
    const items = customerPaymentListSchema.parse(json(reply.text)).items;
    expect(items.map((row) => row.kind)).toEqual(['payment']);
    expect(reply.text).not.toContain('grant');
  });

  // S32-03: the billing summary splits the balance and lists the grants; the credit reply carries
  // the allocations. Same ledger, no new write path.
  it('splits the balance in the billing summary and leaks no reason, actor or label', async () => {
    const customerId = await freshCustomer();
    const grantId = await rawGrant(ledgerOf(customerId), {
      expiresOn: null,
      amountVnd: 10_000_000,
    });
    const paidOrder = await createOrder(customerId, 7_000_000);
    await recordCash(customerId, 7_000_000, paidOrder.id);
    const order = await createOrder(customerId, 3_000_000);
    expect((await applyCredit('owner', customerId, order.id, 3_000_000)).status).toBe(201);

    const reply = await request(w, 'owner', 'GET', `/customers/${customerId}/billing`);
    expect(reply.status, reply.text).toBe(200);
    const body = billingSummarySchema.parse(json(reply.text));
    expect(body).toMatchObject({
      creditAvailableVnd: 7_000_000,
      cashCreditVnd: 0,
      grantCreditVnd: 7_000_000,
      grantAppliedVnd: 3_000_000,
      debtVnd: 0,
    });
    expect(body.grants).toHaveLength(1);
    expect(Object.keys(body.grants[0]!).sort()).toEqual([
      'amountVnd',
      'expiresOn',
      'id',
      'open',
      'remainingVnd',
      'voucherName',
    ]);
    expect(body.grants[0]).toEqual({
      id: grantId,
      amountVnd: 10_000_000,
      remainingVnd: 7_000_000,
      expiresOn: null,
      open: true,
      voucherName: null,
    });
    for (const leaked of ['raw test grant', 'reason', 'actor', 'orderItem', w.actors.owner.userId])
      expect(reply.text, leaked).not.toContain(leaked);
  });

  it('answers a credit with the allocations that match the ledger and the audit', async () => {
    const customerId = await freshCustomer();
    const grantId = await rawGrant(ledgerOf(customerId), { expiresOn: null, amountVnd: 4_000_000 });
    await recordCash(customerId, 2_000_000);
    const order = await createOrder(customerId, 5_000_000);
    const reply = await applyCredit('owner', customerId, order.id, 5_000_000);
    expect(reply.status, reply.text).toBe(201);
    const credit = recordedCustomerPaymentSchema.parse(json(reply.text));
    expect(credit.amountVnd).toBe(5_000_000);
    expect(credit.allocations).toEqual([
      { grantId, amountVnd: 4_000_000 },
      { grantId: null, amountVnd: 1_000_000 },
    ]);

    const credits = (await ledgerRows(customerId)).filter((row) => row.kind === 'credit');
    expect(credits).toHaveLength(2);
    // the reply id is the first ledger row: the grant slice (grants are spent before cash)
    expect(credits.find((row) => row.grantId === grantId)!.id).toBe(credit.id);
    expect(credits.map((row) => ({ grantId: row.grantId, amountVnd: Number(row.amount) }))).toEqual(
      expect.arrayContaining(credit.allocations!),
    );
    const audit = await rows<{ after: { allocations?: unknown; method: string } }>(
      ledgerOf(customerId),
      sql`SELECT after FROM audit_logs
        WHERE action = 'customer.payment_recorded' AND object_id = ${credit.id}`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.after.allocations).toEqual(credit.allocations);

    // 1M of cash left: a 2M credit is over the balance, refused, nothing written
    const next = await createOrder(customerId, 2_000_000);
    const before = (await ledgerRows(customerId)).length;
    const refused = await applyCredit('owner', customerId, next.id, 2_000_000);
    expect(codeOf(refused)).toBe('422 CREDIT_INSUFFICIENT');
    expect((await ledgerRows(customerId)).length).toBe(before);
    const auditCount = await rows<{ n: string }>(
      ledgerOf(customerId),
      sql`SELECT count(*)::text AS n FROM audit_logs
        WHERE action = 'customer.payment_recorded' AND after ->> 'orderId' = ${next.id}`,
    );
    expect(auditCount).toEqual([{ n: '0' }]);
  });

  it('does not add allocations to a cash payment reply', async () => {
    const customerId = await freshCustomer();
    const reply = await record('owner', customerId, {
      branchId: w.B,
      amountVnd: 100_000,
      method: 'cash',
    });
    expect(reply.status, reply.text).toBe(201);
    expect(json(reply.text)).not.toHaveProperty('allocations');
    expect(recordedCustomerPaymentSchema.parse(json(reply.text)).allocations).toBeUndefined();
  });

  it('keeps the four permission outcomes for the billing summary of a customer with grants', async () => {
    await rawGrant(ledgerOf(w.k.kB), { expiresOn: null, amountVnd: 1_000_000 });
    const get = (key: Key, id: string) => request(w, key, 'GET', `/customers/${id}/billing`);
    // chatOnly holds no customer.view; saleB is not assigned to kB; ownerT2 is another tenant
    expect(codeOf(await get('chatOnly', w.k.kB))).toBe('403 PERMISSION_DENIED');
    const misses = [await get('saleB', w.k.kB), await get('ownerT2', w.k.kB)];
    for (const reply of misses) expect(reply.status, reply.text).toBe(404);
    expect(problemOf(misses[1]!.text)).toEqual(problemOf(misses[0]!.text));
    for (const reply of misses) expect(reply.text).not.toContain('grant');
    const allowed = await get('owner', w.k.kB);
    expect(allowed.status, allowed.text).toBe(200);
    expect(billingSummarySchema.parse(json(allowed.text)).grants.length).toBeGreaterThan(0);
  });

  it('still lists the grants of a merged profile under the kept customer', async () => {
    const kept = await freshCustomer();
    const merged = await freshCustomer();
    const grantId = await rawGrant(ledgerOf(kept), {
      expiresOn: null,
      amountVnd: 2_000_000,
      customerId: merged,
    });
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${kept}::uuid, merged_at = now()
        WHERE id = ${merged}::uuid`),
    );
    const body = await billing(kept);
    expect(body.grants.map((g) => g.id)).toEqual([grantId]);
    expect(body).toMatchObject({ grantCreditVnd: 2_000_000, cashCreditVnd: 0 });
  });
});
