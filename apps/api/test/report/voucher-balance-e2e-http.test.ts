// S32-08d (CLAUDE.md invariants 1, 2, 9, 11): the voucher balance flow end to end over real HTTP +
// Postgres (real RLS, permissions): buy a voucher -> pay a service with the balance -> cancel ->
// expire -> void. After every step revenue, the grant balance report and each customer's balance are
// reconciled against the ledger; the debt report follows along. One sequential flow.
import { createLogger } from '@spamkt/logger';
import {
  balanceReportBalanced,
  billingSummarySchema,
  customerBalanceReportSchema,
  customerDebtReportSchema,
  customerOrderSchema,
  revenueKindsBalanced,
  revenueReportSchema,
  voucherSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createCustomerBalanceExpiryHandlers,
  CUSTOMER_BALANCE_EXPIRY_JOB,
  grantExpiryStart,
} from '../../src/modules/customer/billing/customer-balance-expiry.job.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import {
  type LedgerWorld,
  rawCredit,
  rawGrant,
  rowsIn,
  todayPlus,
} from '../customer/customer-balance-fixture.js';
import {
  buildProfileWorld,
  type ProfileWorld,
  request,
} from '../customer/customer-profile-fixture.js';
import { json } from '../support/session-http.js';

const M = 1_000_000;
const PRICE = 7 * M;
const FACE = 10 * M;
const REASON = 'zz-voucher-e2e-reason';

let w: ProfileWorld;
let serviceId: string;
let voucherId: string;
let ledger: LedgerWorld;

const get = async (path: string) => {
  const reply = await request(w, 'owner', 'GET', path);
  expect(reply.status, reply.text).toBe(200);
  return json(reply.text);
};

const createVoucher = async () => {
  const reply = await request(w, 'owner', 'POST', '/vouchers', {
    name: `Voucher e2e ${uuidv7()}`,
    faceValueVnd: FACE,
    salePriceVnd: PRICE,
    validDays: 30,
  });
  expect(reply.status, reply.text).toBe(201);
  return voucherSchema.parse(json(reply.text)).id;
};

const order = async (customerId: string, item: Record<string, unknown>) => {
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/orders`, {
    branchId: w.B,
    items: [item],
  });
  expect(reply.status, reply.text).toBe(201);
  return customerOrderSchema.parse(json(reply.text));
};
const voucherOrder = (customerId: string, id = voucherId) =>
  order(customerId, { kind: 'voucher', voucherId: id, unitPriceVnd: PRICE });
const serviceOrder = (customerId: string, amountVnd: number) =>
  order(customerId, { kind: 'service', serviceId, unitPriceVnd: amountVnd });

const pay = async (
  customerId: string,
  orderId: string,
  amountVnd: number,
  method: 'cash' | 'credit' = 'cash',
) => {
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/payments`, {
    branchId: w.B,
    amountVnd,
    method,
    orderId,
  });
  expect(reply.status, reply.text).toBe(201);
};

const cancel = (customerId: string, orderId: string, extra: { reversePayments?: boolean } = {}) =>
  request(w, 'owner', 'POST', `/customers/${customerId}/orders/${orderId}/cancel`, {
    reason: REASON,
    ...extra,
  });

const billing = async (customerId: string) =>
  billingSummarySchema.parse(await get(`/customers/${customerId}/billing`));

const debtOf = async (customerId: string) => {
  const report = customerDebtReportSchema.parse(await get('/reports/customer-debt'));
  return report.items.find((item) => item.customerId === customerId)?.debtVnd;
};

const revenue = async () => {
  const day = await todayPlus(ledger, 0);
  const report = revenueReportSchema.parse(await get(`/reports/revenue?from=${day}&to=${day}`));
  expect(revenueKindsBalanced(report)).toBe(true);
  return report;
};
const kindNet = async (kind: 'service' | 'voucher') =>
  (await revenue()).byKind.find((k) => k.kind === kind)!.netVnd;

/** One row of the flow table, in millions; the opening balance is 0 throughout. */
interface Expected {
  revenue: number;
  issued: number;
  spent: number;
  expired: number;
  voided: number;
  closing: number;
}

/** Revenue and balance report match the row, and the report closes on the customers' balances. */
async function check(expected: Expected) {
  const day = await todayPlus(ledger, 0);
  const balance = customerBalanceReportSchema.parse(
    await get(`/reports/customer-balance?from=${day}&to=${day}`),
  );
  expect(balanceReportBalanced(balance), JSON.stringify(balance)).toBe(true);
  let grantCredit = 0;
  for (const customerId of [w.k.kB, w.k.kC, w.k.kSale])
    grantCredit += (await billing(customerId)).grantCreditVnd;
  expect(balance.closingVnd).toBe(grantCredit);
  expect({
    revenue: (await revenue()).totalVnd,
    opening: balance.openingVnd,
    issued: balance.issuedVnd,
    spent: balance.spentVnd,
    expired: balance.expiredVnd,
    voided: balance.voidedVnd,
    closing: balance.closingVnd,
  }).toEqual({
    revenue: expected.revenue * M,
    opening: 0,
    issued: expected.issued * M,
    spent: expected.spent * M,
    expired: expected.expired * M,
    voided: expected.voided * M,
    closing: expected.closing * M,
  });
}

const closes = () =>
  rowsIn<{ grantId: string; amount: number; actor: string | null; reason: string }>(
    w.ta,
    sql`SELECT grant_id::text AS "grantId", amount_vnd::int AS "amount",
        actor_user_id::text AS "actor", close_reason AS "reason"
      FROM customer_payments WHERE kind = 'grant_close' ORDER BY created_at`,
  );

/** One run of the daily expiry job for this tenant, as of 00:05 today. */
async function runExpiryJob() {
  const day = await todayPlus(ledger, 0);
  const lines: string[] = [];
  const handlers = createCustomerBalanceExpiryHandlers({
    now: () => grantExpiryStart(day),
    logger: createLogger('warn', { write: (line) => void lines.push(String(line)) }),
  });
  const delay = vi.fn(async (ms: number): Promise<never> => {
    throw new Error(`DELAYED ${ms}`);
  });
  await (handlers[CUSTOMER_BALANCE_EXPIRY_JOB]![1] as JobRunner).run(
    { day },
    {
      tenantId: w.ta,
      jobId: uuidv7(),
      inTenant: (fn) => withTenant(w.ta, fn),
      delay,
      rateLimit: delay,
    },
  );
  expect(lines).toEqual([]);
}

beforeAll(async () => {
  w = await buildProfileWorld('voucher-e2e');
  ledger = { tenantId: w.ta, branchId: w.B, userId: w.actors.owner.userId, kept: w.k.kC };
  serviceId = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, ${`Voucher e2e service ${serviceId}`}, 30, 0)`),
  );
}, 120_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('voucher flow: buy -> spend -> cancel -> expire -> void', () => {
  const f = {} as {
    kBVoucher: string;
    kBService: string;
    kCVoucher: string;
    kCService: string;
    kCGrant: string;
    kSaleVoucher: string;
  };

  it('0: nothing sold yet', async () => {
    await check({ revenue: 0, issued: 0, spent: 0, expired: 0, voided: 0, closing: 0 });
  });

  it('1: an unpaid voucher order grants nothing and is a debt', async () => {
    voucherId = await createVoucher();
    f.kBVoucher = (await voucherOrder(w.k.kB)).id;
    await check({ revenue: 0, issued: 0, spent: 0, expired: 0, voided: 0, closing: 0 });
    expect(await debtOf(w.k.kB)).toBe(PRICE);
  });

  it('2: paying it in cash grants the face value and settles the debt', async () => {
    await pay(w.k.kB, f.kBVoucher, PRICE);
    await check({ revenue: 7, issued: 10, spent: 0, expired: 0, voided: 0, closing: 10 });
    expect(await debtOf(w.k.kB)).toBeUndefined();
  });

  it('3: a service paid with the balance adds no revenue and leaves no ghost debt', async () => {
    f.kBService = (await serviceOrder(w.k.kB, 3 * M)).id;
    await pay(w.k.kB, f.kBService, 3 * M, 'credit');
    await check({ revenue: 7, issued: 10, spent: 3, expired: 0, voided: 0, closing: 7 });
    expect(await debtOf(w.k.kB)).toBeUndefined();
    expect((await billing(w.k.kB)).debtVnd).toBe(0);
    expect(await kindNet('voucher')).toBe(PRICE);
    expect(await kindNet('service')).toBe(0);
  });

  it('4: cancelling that order gives the balance back', async () => {
    const reply = await cancel(w.k.kB, f.kBService);
    expect(reply.status, reply.text).toBe(200);
    await check({ revenue: 7, issued: 10, spent: 0, expired: 0, voided: 0, closing: 10 });
    expect(await debtOf(w.k.kB)).toBeUndefined();
  });

  it('5: an overdue voucher counts what is left of it as expired, before any job', async () => {
    const sold = await voucherOrder(w.k.kC);
    f.kCVoucher = sold.id;
    // Time passing: the grant of this line is already past its last day, so payment grants no more.
    f.kCGrant = await rawGrant(ledger, {
      expiresOn: await todayPlus(ledger, -1),
      amountVnd: FACE,
      orderItemId: sold.items[0]!.id,
    });
    await pay(w.k.kC, f.kCVoucher, PRICE);
    f.kCService = (await serviceOrder(w.k.kC, 3 * M)).id;
    await rawCredit(ledger, { orderId: f.kCService, grantId: f.kCGrant, amountVnd: 3 * M });
    await check({ revenue: 14, issued: 20, spent: 3, expired: 7, voided: 0, closing: 10 });
  });

  it('6: the expiry job writes one row, once, and changes no number', async () => {
    const expired = [{ grantId: f.kCGrant, amount: 7 * M, actor: null, reason: 'expired' }];
    await runExpiryJob();
    expect(await closes()).toEqual(expired);
    await runExpiryJob();
    expect(await closes()).toEqual(expired);
    await check({ revenue: 14, issued: 20, spent: 3, expired: 7, voided: 0, closing: 10 });
  });

  it('7: cancelling an order paid from an expired voucher does not revive the balance', async () => {
    const reply = await cancel(w.k.kC, f.kCService);
    expect(reply.status, reply.text).toBe(200);
    await check({ revenue: 14, issued: 20, spent: 0, expired: 10, voided: 0, closing: 10 });
    expect((await billing(w.k.kC)).grantCreditVnd).toBe(0);
  });

  it('8: another customer buys a second voucher', async () => {
    f.kSaleVoucher = (await voucherOrder(w.k.kSale, await createVoucher())).id;
    await pay(w.k.kSale, f.kSaleVoucher, PRICE);
    await check({ revenue: 21, issued: 30, spent: 0, expired: 10, voided: 0, closing: 20 });
  });

  it('9: cancelling that voucher with its payment voids the grant and returns the cash', async () => {
    const reply = await cancel(w.k.kSale, f.kSaleVoucher, { reversePayments: true });
    expect(reply.status, reply.text).toBe(200);
    expect((await closes()).filter((c) => c.reason === 'voided')).toEqual([
      expect.objectContaining({ amount: FACE, actor: w.actors.owner.userId }),
    ]);
    await check({ revenue: 14, issued: 30, spent: 0, expired: 10, voided: 10, closing: 10 });
    expect(await debtOf(w.k.kSale)).toBeUndefined();
  });

  it('10: an expired voucher order cannot be cancelled, and nothing moves', async () => {
    const reply = await cancel(w.k.kC, f.kCVoucher);
    expect(reply.status, reply.text).toBe(409);
    expect(json(reply.text).code).toBe('VOUCHER_EXPIRED');
    await check({ revenue: 14, issued: 30, spent: 0, expired: 10, voided: 10, closing: 10 });
  });
});
