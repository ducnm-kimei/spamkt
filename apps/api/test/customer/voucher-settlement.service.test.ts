// S32-05b: voucher grants are settled inside the payment, reversal and cancel transactions, through
// CustomerOrderService + CustomerPaymentService against real spa_app/RLS. Each test uses its own
// customer so balances do not mix (the permission cases use kB, which no other test sells to).
// rawGrant/rawCredit simulate time passing (an already expired voucher grant).
// S32-06: the billing summary names each voucher grant after the order line's snapshot.
import { maskPhonesInText } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { closeGrant } from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import { CustomerOrderService } from '../../src/modules/customer/billing/customer-order.service.js';
import { CustomerPaymentService } from '../../src/modules/customer/billing/customer-payment.service.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { type LedgerWorld, rawCredit, rawGrant, todayPlus } from './customer-balance-fixture.js';
import { buildProfileWorld, type Key, type ProfileWorld } from './customer-profile-fixture.js';

const M = 1_000_000;
let w: ProfileWorld;
let payments: CustomerPaymentService;
let orders: CustomerOrderService;
let serviceId: string;

const actorOf = (key: Key, tenantId = w.ta) => ({ tenantId, userId: w.actors[key].userId });
const owner = () => actorOf('owner');

async function query<T extends Record<string, unknown>>(statement: SQL) {
  return withTenant(w.ta, async (tx) => (await tx.execute<T>(statement)).rows);
}

async function expectFailure(run: () => Promise<unknown>, status: number, code: string) {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(AppException);
    if (!(error instanceof AppException)) throw error;
    expect([error.getStatus(), error.code]).toEqual([status, code]);
    return;
  }
  throw new Error('EXPECTED_FAILURE');
}

async function newCustomer(): Promise<string> {
  const id = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.insert(schema.customers).values({ id, tenantId: w.ta, source: 'manual' }),
  );
  return id;
}

type VoucherSpec = { price: number; face: number; validDays?: number | null; name?: string };
const STANDARD: VoucherSpec = { price: 7 * M, face: 10 * M };

/** One order with a voucher line per spec, sold from new catalogue rows. */
async function sell(customerId: string, specs: VoucherSpec[] = [STANDARD], branchId = w.B) {
  const lines: { voucherId: string; name: string; unitPriceVnd: number }[] = [];
  for (const spec of specs) {
    const voucherId = uuidv7();
    const name = spec.name ?? `Voucher ${voucherId}`;
    await query(sql`INSERT INTO vouchers
      (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days, created_by, updated_by)
      VALUES (${voucherId}, ${w.ta}, ${name}, ${spec.face}, ${spec.price}, ${spec.validDays ?? null},
        ${w.actors.owner.userId}, ${w.actors.owner.userId})`);
    lines.push({ voucherId, name, unitPriceVnd: spec.price });
  }
  const order = await orders.create(owner(), customerId, {
    branchId,
    items: lines.map(({ voucherId, unitPriceVnd }) => ({
      kind: 'voucher',
      voucherId,
      unitPriceVnd,
    })),
  });
  return { orderId: order.id, itemIds: order.items.map((item) => item.id), lines };
}

const pay = (
  customerId: string,
  orderId: string | null,
  amountVnd: number,
  extra: { method?: string; branchId?: string; actor?: ReturnType<typeof actorOf> } = {},
) =>
  payments.record(extra.actor ?? owner(), customerId, {
    branchId: extra.branchId ?? w.B,
    amountVnd,
    method: extra.method ?? 'cash',
    orderId,
  });

const reverse = (customerId: string, paymentId: string, actor = owner()) =>
  payments.reverse(actor, customerId, paymentId, { reason: 'Nhầm' });

const cancel = (customerId: string, orderId: string, reversePayments = false, actor = owner()) =>
  orders.cancel(actor, customerId, orderId, { reason: 'Đổi ý', reversePayments });

/** Spends `amountVnd` of the customer's balance on a new service order. */
async function spend(customerId: string, amountVnd: number) {
  const order = await orders.create(owner(), customerId, {
    branchId: w.B,
    items: [{ kind: 'service', serviceId, unitPriceVnd: amountVnd }],
  });
  return pay(customerId, order.id, amountVnd, { method: 'credit' });
}

type GrantRow = {
  id: string;
  amount: string;
  customerId: string;
  branchId: string;
  expiresOn: string | null;
  itemId: string;
  source: string;
  reason: string;
  closeReason: string | null;
};
const grantsOf = (customerId: string) =>
  query<GrantRow>(sql`SELECT g.id::text AS "id", g.amount_vnd::text AS "amount",
      g.customer_id::text AS "customerId", g.branch_id::text AS "branchId",
      g.expires_on::text AS "expiresOn", g.order_item_id::text AS "itemId",
      g.grant_source AS "source", g.reason, c.close_reason AS "closeReason"
    FROM customer_payments g
    LEFT JOIN customer_payments c
      ON c.tenant_id = g.tenant_id AND c.kind = 'grant_close' AND c.grant_id = g.id
    WHERE g.kind = 'grant' AND g.customer_id = ${customerId}
    ORDER BY g.amount_vnd, g.id`);

async function audits(customerId: string, action: string): Promise<number> {
  const [row] = await query<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_logs
    WHERE action = ${action} AND after->>'customerId' = ${customerId}`);
  return row!.n;
}
const granted = (customerId: string) => audits(customerId, 'customer.balance_granted');
const closedAudits = (customerId: string) => audits(customerId, 'customer.balance_grant_closed');

/** Everything a refused call must leave as it was (tests in one file run one at a time). */
async function snapshot(orderId: string) {
  const [row] = await query<Record<string, unknown>>(sql`SELECT
    (SELECT count(*)::int FROM customer_payments) AS "ledger",
    (SELECT count(*)::int FROM audit_logs) AS "audits",
    (SELECT count(*)::int FROM outbox_events) AS "outbox",
    (SELECT status FROM customer_orders WHERE id = ${orderId}) AS "status"`);
  return row!;
}

async function revenueOf(customerId: string): Promise<number> {
  const [row] = await query<{ net: string }>(sql`SELECT coalesce(sum(CASE kind
      WHEN 'payment' THEN amount_vnd WHEN 'reversal' THEN -amount_vnd ELSE 0 END), 0)::text AS net
    FROM customer_payments WHERE customer_id = ${customerId}`);
  return Number(row!.net);
}

/** The day the order was sold in Vietnam plus `days`. */
async function saleDayPlus(orderId: string, days: number): Promise<string> {
  const [row] = await query<{ day: string }>(sql`SELECT
      (((created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) + ${days}::int)::text AS day
    FROM customer_orders WHERE id = ${orderId}`);
  return row!.day;
}

/** A paid voucher order whose grant is past its last day, partly spent and closed as expired. */
async function expiredSpentGrant(spentVnd: number) {
  const customerId = await newCustomer();
  const sold = await sell(customerId);
  const ledger: LedgerWorld = {
    tenantId: w.ta,
    branchId: w.B,
    userId: w.actors.owner.userId,
    kept: customerId,
  };
  const grantId = await rawGrant(ledger, {
    expiresOn: await todayPlus(ledger, -1),
    amountVnd: 10 * M,
    orderItemId: sold.itemIds[0]!,
  });
  const payment = await pay(customerId, sold.orderId, 7 * M);
  if (spentVnd > 0) {
    const order = await orders.create(owner(), customerId, {
      branchId: w.B,
      items: [{ kind: 'service', serviceId, unitPriceVnd: spentVnd }],
    });
    await rawCredit(ledger, { orderId: order.id, grantId, amountVnd: spentVnd });
  }
  const closed = await withTenant(w.ta, (tx) =>
    closeGrant(tx, { grantId, reason: 'expired', actorUserId: null }),
  );
  expect(closed).toMatchObject({ ok: true, status: 'closed' });
  return { customerId, orderId: sold.orderId, paymentId: payment.id };
}

beforeAll(async () => {
  w = await buildProfileWorld('voucher-settlement');
  payments = new CustomerPaymentService(new AuditWriter());
  orders = new CustomerOrderService(new AuditWriter());
  serviceId = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, ${`Settlement service ${serviceId}`}, 30, 0)`);
    await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT tenant_id, role_id, 'customer.payment', 'branch'
      FROM user_branch_roles
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId}`);
  });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('granting on full payment', () => {
  it('sells 7M for a 10M face value: grant, spend 3M, 7M left, revenue 7M, no debt', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId, [{ ...STANDARD, validDays: 30 }]);
    await pay(customerId, sold.orderId, 7 * M);
    expect(await grantsOf(customerId)).toEqual([
      {
        id: expect.any(String),
        amount: String(10 * M),
        customerId,
        branchId: w.B,
        expiresOn: await saleDayPlus(sold.orderId, 30),
        itemId: sold.itemIds[0],
        source: 'voucher',
        reason: `Bán voucher ${sold.lines[0]!.name}`,
        closeReason: null,
      },
    ]);
    expect(await granted(customerId)).toBe(1);

    await spend(customerId, 3 * M);
    const balance = await payments.balance(owner(), customerId);
    expect(balance).toMatchObject({
      grantCreditVnd: 7 * M,
      creditAvailableVnd: 7 * M,
      debtVnd: 0,
    });
    expect(await revenueOf(customerId)).toBe(7 * M);
  });

  it('paying in instalments grants once, when the order becomes fully paid', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId);
    await pay(customerId, sold.orderId, 3 * M);
    expect(await grantsOf(customerId)).toEqual([]);
    await pay(customerId, sold.orderId, 4 * M);
    expect(await grantsOf(customerId)).toHaveLength(1);
    await pay(customerId, sold.orderId, M);
    expect(await grantsOf(customerId)).toHaveLength(1);
    expect(await granted(customerId)).toBe(1);
  });

  it.each([
    ['two instalments', 3 * M, 4 * M],
    ['two full payments', 7 * M, 7 * M],
  ])('concurrent %s: exactly one grant and one audit row', async (_name, first, second) => {
    const customerId = await newCustomer();
    const sold = await sell(customerId);
    await Promise.all([
      pay(customerId, sold.orderId, first),
      pay(customerId, sold.orderId, second),
    ]);
    expect(await grantsOf(customerId)).toHaveLength(1);
    expect(await granted(customerId)).toBe(1);
  });

  it('two lines get two grants only when the whole order is paid, also by leftover cash', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId, [STANDARD, { price: 2 * M, face: 2_500_000 }]);
    await pay(customerId, null, 4 * M);
    await pay(customerId, sold.orderId, 5 * M);
    expect(await grantsOf(customerId)).toEqual([]);
    await pay(customerId, sold.orderId, 4 * M, { method: 'credit' });
    expect((await grantsOf(customerId)).map((g) => g.amount)).toEqual(['2500000', String(10 * M)]);
    expect(await granted(customerId)).toBe(2);
  });
});

describe('undoing an unspent sale', () => {
  it.each([
    ['reversing the payment', 'reverse'],
    ['cancelling the order', 'cancel'],
    ['cancelling with reversePayments', 'cancelAndRefund'],
  ] as const)('%s voids the grant once, with its audit', async (_name, how) => {
    const customerId = await newCustomer();
    const sold = await sell(customerId);
    const payment = await pay(customerId, sold.orderId, 7 * M);
    if (how === 'reverse') await reverse(customerId, payment.id);
    else await cancel(customerId, sold.orderId, how === 'cancelAndRefund');
    expect((await grantsOf(customerId)).map((g) => g.closeReason)).toEqual(['voided']);
    expect(await closedAudits(customerId)).toBe(1);
    expect((await payments.balance(owner(), customerId)).grantCreditVnd).toBe(0);
  });

  it('reversing only the overpaid part keeps the grant', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId);
    await pay(customerId, sold.orderId, 7 * M);
    const extra = await pay(customerId, sold.orderId, M);
    await reverse(customerId, extra.id);
    expect((await grantsOf(customerId)).map((g) => g.closeReason)).toEqual([null]);
    expect(await closedAudits(customerId)).toBe(0);
  });

  it('reversing a mistyped payment after the right one keeps the spent grant open', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId);
    const wrong = await pay(customerId, sold.orderId, 70 * M);
    await spend(customerId, 3 * M);
    await pay(customerId, sold.orderId, 7 * M);
    await reverse(customerId, wrong.id);
    expect((await grantsOf(customerId)).map((g) => g.closeReason)).toEqual([null]);
    expect(await granted(customerId)).toBe(1);
    expect(await closedAudits(customerId)).toBe(0);
    expect(await revenueOf(customerId)).toBe(7 * M);
    expect((await payments.balance(owner(), customerId)).grantCreditVnd).toBe(7 * M);
  });
});

describe('undoing a sale whose balance was spent', () => {
  it.each(['reverse', 'cancel', 'cancelAndRefund'] as const)(
    '%s: 409 VOUCHER_IN_USE and nothing changes',
    async (how) => {
      const customerId = await newCustomer();
      const sold = await sell(customerId);
      const payment = await pay(customerId, sold.orderId, 7 * M);
      await spend(customerId, 3 * M);
      const before = await snapshot(sold.orderId);
      await expectFailure(
        () =>
          how === 'reverse'
            ? reverse(customerId, payment.id)
            : cancel(customerId, sold.orderId, how === 'cancelAndRefund'),
        409,
        'VOUCHER_IN_USE',
      );
      expect(await snapshot(sold.orderId)).toEqual(before);
      expect(before.status).toBe('active');
    },
  );

  it('an expired grant that was partly spent still blocks reversal and cancel', async () => {
    const { customerId, orderId, paymentId } = await expiredSpentGrant(3 * M);
    const before = await snapshot(orderId);
    await expectFailure(() => reverse(customerId, paymentId), 409, 'VOUCHER_IN_USE');
    await expectFailure(() => cancel(customerId, orderId), 409, 'VOUCHER_IN_USE');
    expect(await snapshot(orderId)).toEqual(before);
  });

  it('spending races reversing: exactly one side wins', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId);
    const payment = await pay(customerId, sold.orderId, 7 * M);
    const order = await orders.create(owner(), customerId, {
      branchId: w.B,
      items: [{ kind: 'service', serviceId, unitPriceVnd: 3 * M }],
    });
    const results = await Promise.allSettled([
      pay(customerId, order.id, 3 * M, { method: 'credit' }),
      reverse(customerId, payment.id),
    ]);
    const [spent, reversed] = results;
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((lost.reason as AppException).code).toBe(
      spent.status === 'fulfilled' ? 'VOUCHER_IN_USE' : 'CREDIT_INSUFFICIENT',
    );
    expect((await grantsOf(customerId)).map((g) => g.closeReason)).toEqual([
      reversed.status === 'fulfilled' ? 'voided' : null,
    ]);
  });
});

describe('voided and expired vouchers', () => {
  it.each([
    ['in full', 7 * M],
    ['in part', M],
  ])(
    'collecting again %s after voided: 409 VOUCHER_VOIDED, nothing written',
    async (_n, amount) => {
      const customerId = await newCustomer();
      const sold = await sell(customerId);
      const payment = await pay(customerId, sold.orderId, 7 * M);
      await reverse(customerId, payment.id);
      const before = await snapshot(sold.orderId);
      await expectFailure(() => pay(customerId, sold.orderId, amount), 409, 'VOUCHER_VOIDED');
      expect(await snapshot(sold.orderId)).toEqual(before);
    },
  );

  it('past its last day at full payment: 409 VOUCHER_EXPIRED, nothing written', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId, [{ ...STANDARD, validDays: 1 }]);
    await asOwnerTenant(w.ta, (client) =>
      client.query(
        "UPDATE customer_orders SET created_at = now() - interval '10 days' WHERE id = $1",
        [sold.orderId],
      ),
    );
    const before = await snapshot(sold.orderId);
    await expectFailure(() => pay(customerId, sold.orderId, 7 * M), 409, 'VOUCHER_EXPIRED');
    expect(await snapshot(sold.orderId)).toEqual(before);
  });

  it('a further payment after the grant expired succeeds and grants nothing more', async () => {
    const { customerId, orderId } = await expiredSpentGrant(0);
    await pay(customerId, orderId, M);
    expect((await grantsOf(customerId)).map((g) => g.closeReason)).toEqual(['expired']);
    expect(await granted(customerId)).toBe(0);
  });
});

describe('snapshot, lineage and branch', () => {
  it('a catalogue change after the sale does not change the grant', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId, [{ ...STANDARD, validDays: 30 }]);
    const { voucherId } = sold.lines[0]!;
    await query(sql`UPDATE vouchers SET sale_price_vnd = 8000000, face_value_vnd = 12000000,
      valid_days = 5, version = version + 1 WHERE id = ${voucherId}`);
    await query(sql`UPDATE vouchers SET status = 'archived', archived_at = now(),
      version = version + 1 WHERE id = ${voucherId}`);
    await pay(customerId, sold.orderId, 7 * M);
    expect(await grantsOf(customerId)).toMatchObject([
      { amount: String(10 * M), expiresOn: await saleDayPlus(sold.orderId, 30) },
    ]);
  });

  it('a merge between the sale and the full payment puts the balance on the kept profile', async () => {
    const merged = await newCustomer();
    const kept = await newCustomer();
    const sold = await sell(merged);
    await pay(merged, sold.orderId, 3 * M);
    await query(sql`UPDATE customers SET merged_into_id = ${kept}, merged_at = now()
      WHERE id = ${merged}`);
    await pay(kept, sold.orderId, 4 * M);
    expect(await grantsOf(kept)).toMatchObject([{ customerId: kept, amount: String(10 * M) }]);
    expect((await payments.balance(owner(), kept)).grantCreditVnd).toBe(10 * M);
  });

  it('a payment taken at another branch grants at the order branch', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId);
    await pay(customerId, sold.orderId, 7 * M, { branchId: w.C });
    expect((await grantsOf(customerId)).map((g) => g.branchId)).toEqual([w.B]);
  });

  it('an order branch archived after the sale still carries the grant', async () => {
    const customerId = await newCustomer();
    const branchId = uuidv7();
    await query(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${w.ta}, ${`Closing ${branchId}`})`);
    const sold = await sell(customerId, [STANDARD], branchId);
    await query(sql`UPDATE branches SET status = 'archived', archived_at = now()
      WHERE id = ${branchId}`);
    await pay(customerId, sold.orderId, 7 * M);
    expect((await grantsOf(customerId)).map((g) => g.branchId)).toEqual([branchId]);
  });
});

describe('voucher names on the billing summary (S32-06)', () => {
  const namesByAmount = async (customerId: string) =>
    (await payments.balance(owner(), customerId)).grants
      .map(({ amountVnd, voucherName }) => ({ amountVnd, voucherName }))
      .sort((a, b) => a.amountVnd - b.amountVnd);

  it('names each grant after its own line; nothing before the order is paid', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId, [STANDARD, { price: 2 * M, face: 2_500_000 }]);
    await pay(customerId, sold.orderId, 7 * M);
    expect((await payments.balance(owner(), customerId)).grants).toEqual([]);
    await pay(customerId, sold.orderId, 2 * M);
    expect(await namesByAmount(customerId)).toEqual([
      { amountVnd: 2_500_000, voucherName: maskPhonesInText(sold.lines[1]!.name) },
      { amountVnd: 10 * M, voucherName: maskPhonesInText(sold.lines[0]!.name) },
    ]);
  });

  it('keeps the name sold after the catalogue renames the voucher', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId);
    await query(sql`UPDATE vouchers SET name = ${`Renamed ${uuidv7()}`}, version = version + 1
      WHERE id = ${sold.lines[0]!.voucherId}`);
    await pay(customerId, sold.orderId, 7 * M);
    expect(await namesByAmount(customerId)).toEqual([
      { amountVnd: 10 * M, voucherName: maskPhonesInText(sold.lines[0]!.name) },
    ]);
  });

  it('masks a phone number inside the name', async () => {
    const customerId = await newCustomer();
    const name = `Qua ${uuidv7().slice(-8)} sdt 0912345678`;
    const sold = await sell(customerId, [{ ...STANDARD, name }]);
    await pay(customerId, sold.orderId, 7 * M);
    const [named] = await namesByAmount(customerId);
    expect(named!.voucherName).toBe(maskPhonesInText(name));
    expect(named!.voucherName).not.toContain('0912345678');
  });

  it('keeps the name after a merge into the kept profile', async () => {
    const merged = await newCustomer();
    const kept = await newCustomer();
    const sold = await sell(merged);
    await pay(merged, sold.orderId, 7 * M);
    await query(sql`UPDATE customers SET merged_into_id = ${kept}, merged_at = now()
      WHERE id = ${merged}`);
    expect(await namesByAmount(kept)).toEqual([
      { amountVnd: 10 * M, voucherName: maskPhonesInText(sold.lines[0]!.name) },
    ]);
  });
});

describe('permissions on the payment that would grant', () => {
  it('403 without customer.payment, 404 out of scope and across tenants: no grant', async () => {
    const sold = await sell(w.k.kB);
    const before = await snapshot(sold.orderId);
    const attempt = (actor: ReturnType<typeof actorOf>) => () =>
      pay(w.k.kB, sold.orderId, 7 * M, { actor });
    await expectFailure(attempt(actorOf('ktvB')), 403, 'PERMISSION_DENIED');
    await expectFailure(attempt(actorOf('saleB')), 404, 'NOT_FOUND');
    await expectFailure(attempt(actorOf('ownerT2', w.tb)), 404, 'NOT_FOUND');
    expect(await snapshot(sold.orderId)).toEqual(before);
    expect(await grantsOf(w.k.kB)).toEqual([]);
  });

  it('403 once the permission has just been revoked: no grant', async () => {
    const sold = await sell(w.k.kB);
    await pay(w.k.kB, sold.orderId, M, { actor: actorOf('editB') });
    await query(sql`DELETE FROM role_permissions
      WHERE tenant_id = ${w.ta} AND permission_key = 'customer.payment' AND role_id IN (
        SELECT role_id FROM user_branch_roles
        WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId})`);
    const before = await snapshot(sold.orderId);
    await expectFailure(
      () => pay(w.k.kB, sold.orderId, 6 * M, { actor: actorOf('editB') }),
      403,
      'PERMISSION_DENIED',
    );
    expect(await snapshot(sold.orderId)).toEqual(before);
    expect(await grantsOf(w.k.kB)).toEqual([]);
  });
});

describe('voiding a voucher needs customer.refund (S32-07)', () => {
  // editB stands in for a Sale: customer.order + customer.payment at B, no customer.refund.
  const sale = () => actorOf('editB');
  const HOWS = ['reverse', 'cancel', 'cancelAndRefund'] as const;

  const undo = (
    how: (typeof HOWS)[number],
    customerId: string,
    sold: { orderId: string; paymentId: string },
    actor = sale(),
  ) =>
    how === 'reverse'
      ? reverse(customerId, sold.paymentId, actor)
      : cancel(customerId, sold.orderId, how === 'cancelAndRefund', actor);

  /** A customer of branch B (1-1 conversation on B's Zalo), so editB's branch scope covers them. */
  async function branchCustomer(): Promise<string> {
    const id = await newCustomer();
    await query(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      SELECT ${uuidv7()}::uuid, tenant_id, branch_id, channel_account_id, ${id}::uuid, 'user',
        ${`thr-${uuidv7()}`}, 'open', now(), now()
      FROM conversations WHERE id = ${w.cv.cvB}`);
    return id;
  }

  /** A voucher order of a branch B customer, sold and collected by the owner. */
  async function soldAndPaid(amountVnd = 7 * M) {
    const customerId = await branchCustomer();
    const sold = await sell(customerId);
    const payment = await pay(customerId, sold.orderId, amountVnd);
    return { customerId, orderId: sold.orderId, itemIds: sold.itemIds, paymentId: payment.id };
  }

  const grantRefund = () =>
    query(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT tenant_id, role_id, 'customer.refund', 'branch' FROM user_branch_roles
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId} AND branch_id = ${w.B}`);
  const revokeRefund = () =>
    query(sql`DELETE FROM role_permissions
      WHERE tenant_id = ${w.ta} AND permission_key = 'customer.refund' AND role_id IN (
        SELECT role_id FROM user_branch_roles
        WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId})`);

  beforeAll(async () => {
    await query(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT u.tenant_id, u.role_id, k.key, 'branch'
      FROM user_branch_roles u, (VALUES ('customer.order'), ('customer.payment')) AS k(key)
      WHERE u.tenant_id = ${w.ta} AND u.user_id = ${w.actors.editB.userId} AND u.branch_id = ${w.B}
      ON CONFLICT DO NOTHING`);
  });

  it.each(HOWS)('%s without customer.refund: 403 and nothing changes', async (how) => {
    const sold = await soldAndPaid();
    const before = await snapshot(sold.orderId);
    await expectFailure(() => undo(how, sold.customerId, sold), 403, 'PERMISSION_DENIED');
    expect(await snapshot(sold.orderId)).toEqual(before);
    expect(before.status).toBe('active');
  });

  it.each(HOWS)('%s of a voucher not fully paid needs no customer.refund', async (how) => {
    const sold = await soldAndPaid(M);
    await undo(how, sold.customerId, sold);
    expect(await grantsOf(sold.customerId)).toEqual([]);
  });

  it('reversing an overpayment that keeps the order paid needs no customer.refund', async () => {
    const sold = await soldAndPaid();
    const extra = await pay(sold.customerId, sold.orderId, M);
    await reverse(sold.customerId, extra.id, sale());
    expect((await grantsOf(sold.customerId)).map((g) => g.closeReason)).toEqual([null]);
  });

  it.each(HOWS)('%s with customer.refund at the order branch voids once', async (how) => {
    const sold = await soldAndPaid();
    await grantRefund();
    try {
      await undo(how, sold.customerId, sold);
    } finally {
      await revokeRefund();
    }
    expect((await grantsOf(sold.customerId)).map((g) => g.closeReason)).toEqual(['voided']);
    expect(await closedAudits(sold.customerId)).toBe(1);
  });

  it('404 when customer.refund is only held at another branch: nothing changes', async () => {
    const sold = await soldAndPaid();
    const roleId = uuidv7();
    await withTenant(w.ta, async (tx) => {
      await tx
        .insert(schema.roles)
        .values({ id: roleId, tenantId: w.ta, name: `Refund at C ${roleId}` });
      await tx.insert(schema.rolePermissions).values({
        tenantId: w.ta,
        roleId,
        permissionKey: 'customer.refund',
        scope: 'branch',
      });
      await tx
        .insert(schema.userBranchRoles)
        .values({ tenantId: w.ta, userId: w.actors.editB.userId, roleId, branchId: w.C });
    });
    try {
      const before = await snapshot(sold.orderId);
      for (const how of HOWS)
        await expectFailure(() => undo(how, sold.customerId, sold), 404, 'NOT_FOUND');
      expect(await snapshot(sold.orderId)).toEqual(before);
    } finally {
      await revokeRefund();
      await query(sql`DELETE FROM user_branch_roles
        WHERE tenant_id = ${w.ta} AND role_id = ${roleId}`);
    }
  });

  it('403 once customer.refund has just been revoked: nothing changes', async () => {
    const sold = await soldAndPaid();
    await grantRefund();
    await revokeRefund();
    const before = await snapshot(sold.orderId);
    await expectFailure(() => undo('cancel', sold.customerId, sold), 403, 'PERMISSION_DENIED');
    expect(await snapshot(sold.orderId)).toEqual(before);
  });

  it('404 from another tenant: nothing changes', async () => {
    const sold = await soldAndPaid();
    const before = await snapshot(sold.orderId);
    for (const how of HOWS)
      await expectFailure(
        () => undo(how, sold.customerId, sold, actorOf('ownerT2', w.tb)),
        404,
        'NOT_FOUND',
      );
    expect(await snapshot(sold.orderId)).toEqual(before);
  });
});

describe('an expired voucher cannot be undone (S32-07)', () => {
  it('closed as expired and unspent: 409 VOUCHER_EXPIRED for reversal and cancel', async () => {
    const { customerId, orderId, paymentId } = await expiredSpentGrant(0);
    const before = await snapshot(orderId);
    await expectFailure(() => reverse(customerId, paymentId), 409, 'VOUCHER_EXPIRED');
    await expectFailure(() => cancel(customerId, orderId), 409, 'VOUCHER_EXPIRED');
    await expectFailure(() => cancel(customerId, orderId, true), 409, 'VOUCHER_EXPIRED');
    expect(await snapshot(orderId)).toEqual(before);
  });

  it('past its last day but not closed yet: 409 VOUCHER_EXPIRED, no grant_close', async () => {
    const customerId = await newCustomer();
    const sold = await sell(customerId);
    const ledger: LedgerWorld = {
      tenantId: w.ta,
      branchId: w.B,
      userId: w.actors.owner.userId,
      kept: customerId,
    };
    await rawGrant(ledger, {
      expiresOn: await todayPlus(ledger, -1),
      amountVnd: 10 * M,
      orderItemId: sold.itemIds[0]!,
    });
    const payment = await pay(customerId, sold.orderId, 7 * M);
    const before = await snapshot(sold.orderId);
    await expectFailure(() => reverse(customerId, payment.id), 409, 'VOUCHER_EXPIRED');
    await expectFailure(() => cancel(customerId, sold.orderId), 409, 'VOUCHER_EXPIRED');
    expect(await snapshot(sold.orderId)).toEqual(before);
    expect((await grantsOf(customerId)).map((g) => g.closeReason)).toEqual([null]);
  });
});
