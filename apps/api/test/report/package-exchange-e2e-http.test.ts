// S33-07a (CLAUDE.md invariants 1, 2, 9, 11): the package exchange flow end to end over real HTTP +
// Postgres (real RLS, permissions): sell a package -> use a session at the desk -> convert two
// sessions -> buy goods with the balance -> return goods -> fix a payment -> spend the balance.
// After every step the API, the four reports and the ledgers agree on one row of the table below.
// One sequential flow, one customer.
import {
  balanceReportBalanced,
  billingSummarySchema,
  customerBalanceReportSchema,
  customerDebtReportSchema,
  type CustomerOrder,
  type CustomerPackage,
  orderReturnSchema,
  portalBalanceHistorySchema,
  portalOrderListSchema,
  portalPackageDetailSchema,
  portalPackageSessionListSchema,
  returnsConversionsReportSchema,
  revenueKindsBalanced,
  revenueReportSchema,
  stockBalancePageSchema,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import { rowsIn, todayPlus } from '../customer/customer-balance-fixture.js';
import { codeOf } from '../support/session-http.js';
import {
  bodyOf,
  type ExchangeWorld,
  exchangeWorld,
  type ReturnLine,
} from './package-exchange.fixture.js';

const K = 1000;
/** Many checks in one step. */
const LONG = 60_000;

/** One row of the flow table. Money is in thousands of VND. */
interface Row {
  ordered: number;
  collected: number;
  /** Paid with the balance. */
  applied: number;
  /** Signed: negative when the customer paid too much. */
  debt: number;
  /** Granted balance left. */
  balance: number;
  /** Overpaid cash. */
  cashCredit: number;
  /** Stock of the lots L1 and L2. */
  lots: [number, number];
  /** Balance granted so far. */
  issued: number;
  /** Net cash per order line kind; service and voucher stay 0. */
  packageNet: number;
  productNet: number;
  /** revenueWithCost, cost, returnedCost, grossProfit. */
  profit: [number, number, number, number];
  /** used, remaining, then remaining of svc1 and of svc2; null before the sale. */
  sessions: [number, number, number, number] | null;
  convertedSessions: number;
  conversionValue: number;
  restocked: number;
  discarded: number;
  returnValue: number;
}

// Written by hand before the first run; each row names only what its step changes.
const R0: Row = {
  ordered: 0,
  collected: 0,
  applied: 0,
  debt: 0,
  balance: 0,
  cashCredit: 0,
  lots: [3, 5],
  issued: 0,
  packageNet: 0,
  productNet: 0,
  profit: [0, 0, 0, 0],
  sessions: null,
  convertedSessions: 0,
  conversionValue: 0,
  restocked: 0,
  discarded: 0,
  returnValue: 0,
};
const R1: Row = { ...R0, ordered: 2400, debt: 2400, sessions: [0, 6, 4, 2] };
const R2: Row = { ...R1, collected: 2400, debt: 0, packageNet: 2400 };
const R3: Row = { ...R2, sessions: [1, 5, 3, 2] };
const R4: Row = {
  ...R3,
  balance: 600,
  issued: 600,
  sessions: [1, 3, 1, 2],
  convertedSessions: 2,
  conversionValue: 600,
};
const R5: Row = { ...R4, ordered: 3400, debt: 1000, lots: [0, 3] };
const R6: Row = { ...R5, applied: 600, debt: 400, balance: 0 };
const R7: Row = { ...R6, collected: 2800, debt: 0, productNet: 400, profit: [400, 88, 0, 312] };
const R8: Row = {
  ...R7,
  balance: 300,
  issued: 900,
  lots: [2, 3],
  profit: [400, 56, 32, 344],
  restocked: 2,
  returnValue: 300,
};
const R9: Row = { ...R8, balance: 400, issued: 1000, discarded: 1, returnValue: 400 };
const R11: Row = {
  ...R9,
  collected: 3200,
  debt: -400,
  cashCredit: 400,
  productNet: 800,
  profit: [800, 112, 64, 688],
};
const R13: Row = { ...R9, ordered: 3650, applied: 850, balance: 150 };

let e: ExchangeWorld;
/** What the earlier steps made. */
const s = {} as {
  pkg: CustomerPackage;
  item1: string;
  packageOrderId: string;
  goods: CustomerOrder;
  cashId: string;
  restock: { line: ReturnLine; key: string; reply: unknown };
};

const numberOf = async (query: SQL) => (await rowsIn<{ n: number }>(e.w.f.ta, query))[0]!.n;

/** Cash revenue of the tenant, straight from the ledger. */
const ledgerRevenue = () =>
  numberOf(sql`SELECT coalesce(sum(CASE kind WHEN 'payment' THEN amount_vnd
      WHEN 'reversal' THEN -amount_vnd ELSE 0 END), 0)::float8 AS n
    FROM customer_payments`);
/** Granted balance of the tenant, straight from the ledger. */
const ledgerBalance = () =>
  numberOf(sql`SELECT coalesce(sum(CASE
        WHEN p.kind = 'grant' THEN p.amount_vnd
        WHEN p.kind = 'grant_close' THEN -p.amount_vnd
        WHEN p.kind = 'credit' AND p.grant_id IS NOT NULL AND o.status = 'active'
          THEN -p.amount_vnd
        ELSE 0 END), 0)::float8 AS n
    FROM customer_payments p
    LEFT JOIN customer_orders o ON o.tenant_id = p.tenant_id AND o.id = p.order_id`);
/** Balances that differ from the sum of their movements, in either direction (must be none). */
const ledgerMismatches = () =>
  withTenant(e.w.f.ta, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(sql`
      WITH m AS (SELECT warehouse_id, product_id, lot_code, sum(quantity) AS q FROM stock_movements
          WHERE product_id = ${e.productId}::uuid GROUP BY 1, 2, 3),
        b AS (SELECT warehouse_id, product_id, lot_code, quantity AS q FROM stock_balances
          WHERE product_id = ${e.productId}::uuid)
      SELECT count(*)::int AS n FROM m FULL JOIN b ON m.warehouse_id = b.warehouse_id
        AND m.product_id = b.product_id AND m.lot_code = b.lot_code
      WHERE m.q IS DISTINCT FROM b.q`);
    return rows[0]!.n;
  });

/** The billing summary and the debt report. */
async function checkBilling(row: Row) {
  const { customerId } = e.x;
  const billing = billingSummarySchema.parse(await e.read(`${e.base}/billing`));
  expect(billing).toMatchObject({
    orderedVnd: row.ordered * K,
    collectedVnd: row.collected * K,
    grantAppliedVnd: row.applied * K,
    debtVnd: row.debt * K,
    grantCreditVnd: row.balance * K,
    cashCreditVnd: row.cashCredit * K,
    creditAvailableVnd: (row.balance + row.cashCredit) * K,
  });
  const debt = customerDebtReportSchema.parse(await e.read('/reports/customer-debt'));
  expect(debt.items.map((item) => [item.customerId, item.debtVnd])).toEqual(
    row.debt > 0 ? [[customerId, row.debt * K]] : [],
  );
}

/** The revenue, balance and exchange reports from the first day of the flow to today. */
async function checkReports(row: Row) {
  const range = `from=${e.startDay}&to=${await todayPlus({ tenantId: e.w.f.ta }, 0)}`;

  const revenue = revenueReportSchema.parse(await e.read(`/reports/revenue?${range}`));
  expect(revenueKindsBalanced(revenue), JSON.stringify(revenue)).toBe(true);
  expect(revenue.unallocatedVnd).toBe(0);
  expect(revenue.totalVnd).toBe(row.collected * K);
  expect(Object.fromEntries(revenue.byKind.map((kind) => [kind.kind, kind.netVnd]))).toEqual({
    service: 0,
    package: row.packageNet * K,
    product: row.productNet * K,
    voucher: 0,
  });
  const [revenueWithCost, cost, returnedCost, grossProfit] = row.profit;
  expect(revenue.productProfit).toEqual({
    revenueWithCostVnd: revenueWithCost * K,
    costVnd: cost * K,
    returnedCostVnd: returnedCost * K,
    grossProfitVnd: grossProfit * K,
    revenueWithoutCostVnd: 0,
    linesWithoutCost: 0,
  });

  const balance = customerBalanceReportSchema.parse(
    await e.read(`/reports/customer-balance?${range}`),
  );
  expect(balanceReportBalanced(balance), JSON.stringify(balance)).toBe(true);
  expect(balance).toMatchObject({
    openingVnd: 0,
    issuedVnd: row.issued * K,
    spentVnd: row.applied * K,
    expiredVnd: 0,
    voidedVnd: 0,
    closingVnd: row.balance * K,
  });

  const exchange = returnsConversionsReportSchema.parse(
    await e.read(`/reports/returns-conversions?${range}`),
  );
  expect(exchange).toMatchObject({
    restockedQuantity: row.restocked,
    discardedQuantity: row.discarded,
    serviceQuantity: 0,
    returnValueVnd: row.returnValue * K,
    convertedSessions: row.convertedSessions,
    conversionValueVnd: row.conversionValue * K,
    reversedSessions: 0,
    reversedValueVnd: 0,
  });
}

/** The package and the stock per lot (a lot without stock is not listed). */
async function checkGoods(row: Row) {
  if (row.sessions !== null) {
    const pkg = await e.packageOf(s.pkg);
    const left = (serviceId: string) =>
      pkg.items.find((item) => item.serviceId === serviceId)!.remaining;
    expect(pkg.status).toBe('active');
    expect([pkg.usedSessions, pkg.remainingSessions, left(e.svc1), left(e.svc2)]).toEqual(
      row.sessions,
    );
  }
  const stock = stockBalancePageSchema.parse(
    await e.read(`/inventory/balances?warehouseId=${e.warehouseId}&productId=${e.productId}`),
  );
  const lots = Object.fromEntries(stock.items.map((lot) => [lot.lotCode, Number(lot.quantity)]));
  expect([lots.L1 ?? 0, lots.L2 ?? 0]).toEqual(row.lots);
}

/** API, reports and ledgers all match the row. */
async function check(row: Row) {
  await checkBilling(row);
  await checkReports(row);
  await checkGoods(row);
  expect(await ledgerRevenue()).toBe(row.collected * K);
  expect(await ledgerBalance()).toBe(row.balance * K);
  expect(await ledgerMismatches()).toBe(0);
}

/** GET of the customer app as `x`; must answer 200. */
const portal = async (path: string) =>
  bodyOf(await e.w.call('a', 'GET', path, { cookie: e.x.cookie }), 200);

beforeAll(async () => {
  e = await exchangeWorld();
}, 120_000);

afterAll(async () => {
  await e?.w.close();
});

describe('package exchange: sell -> use -> convert -> buy -> return -> spend', () => {
  it('0: nothing sold yet', async () => {
    await check(R0);
  });

  it('1: an unpaid package is a debt and cannot be converted', async () => {
    const sale = await e.sellPackage();
    s.pkg = sale.package;
    s.packageOrderId = sale.order.id;
    s.item1 = sale.package.items.find((item) => item.serviceId === e.svc1)!.id;
    await check(R1);
    expect(codeOf(await e.tryConvert(s.pkg, s.item1, 2, 300_000))).toBe('409 PACKAGE_ORDER_UNPAID');
    await check(R1);
  });

  it('2: paying it in cash is the revenue and settles the debt', async () => {
    await e.pay(s.packageOrderId, 2_400_000, 'cash');
    await check(R2);
  });

  it('3: a walk-in uses one session, once, and moves no money', async () => {
    const { appointmentId, key, body } = await e.useOneSession(s.item1);
    await check(R3);
    const [appointment] = await e.w.rows(sql`SELECT source, status,
        customer_id::text AS "customerId", performer_user_id::text AS "performerUserId"
      FROM appointments WHERE id = ${appointmentId}::uuid`);
    expect(appointment).toEqual({
      source: 'walk_in',
      status: 'completed',
      customerId: e.x.customerId,
      performerUserId: e.w.f.actors.tech.userId,
    });
    const used = [expect.objectContaining({ kind: 'auto', appointmentId, itemId: s.item1 })];
    expect(await e.usagesOf(s.pkg)).toEqual(used);

    const again = bodyOf(await e.walkIn('owner', e.x.customerId, body, key), 200);
    expect(again.id).toBe(appointmentId);
    expect(await e.w.count(sql`SELECT count(*)::int AS n FROM appointments`)).toBe(1);
    expect(await e.usagesOf(s.pkg)).toEqual(used);
    await check(R3);

    const sessions = portalPackageSessionListSchema.parse(
      await portal(`/portal/me/packages/${s.pkg.id}/sessions`),
    );
    expect(sessions.items.map((item) => item.source)).toEqual(['auto']);
  });

  it('4: converting two sessions grants balance and is not revenue', async () => {
    await e.convert(s.pkg, s.item1, 2, 300_000);
    await check(R4);
  });

  it('5: selling five products takes the lot that expires first', async () => {
    s.goods = await e.order({
      kind: 'product',
      productId: e.productId,
      quantity: 5,
      unitPriceVnd: 200_000,
    });
    await check(R5);
  });

  it('6: paying with the balance lowers the debt without revenue', async () => {
    await e.pay(s.goods.id, 600_000, 'credit');
    await check(R6);
  });

  it('7: the rest in cash is revenue with its share of the cost', async () => {
    s.cashId = await e.pay(s.goods.id, 400_000, 'cash');
    await check(R7);
  });

  it('8: returning two to stock grants balance and takes their cost back', async () => {
    const line: ReturnLine = {
      orderItemId: s.goods.items[0]!.id,
      quantity: 2,
      valueVnd: 300_000,
      handling: 'restock',
    };
    const key = 'exchange-restock';
    const reply = bodyOf(await e.returnGoods(s.goods.id, line, key), 201);
    expect(orderReturnSchema.parse(reply).totalValueVnd).toBe(300_000);
    s.restock = { line, key, reply };
    await check(R8);
  });

  it('9: returning one to throw away grants balance and leaves the stock alone', async () => {
    const line: ReturnLine = {
      orderItemId: s.goods.items[0]!.id,
      quantity: 1,
      valueVnd: 100_000,
      handling: 'discard',
    };
    bodyOf(await e.returnGoods(s.goods.id, line), 201);
    await check(R9);
  });

  it(
    '10: refused and replayed calls change nothing',
    async () => {
      const { line, key, reply } = s.restock;
      const tooMany = await e.returnGoods(s.goods.id, { ...line, quantity: 3 });
      expect(codeOf(tooMany)).toBe('409 RETURN_QUANTITY_EXCEEDED');
      await check(R9);

      expect(bodyOf(await e.returnGoods(s.goods.id, line, key), 200)).toEqual(reply);
      expect(await e.w.count(sql`SELECT count(*)::int AS n FROM customer_order_returns`)).toBe(2);
      await check(R9);

      const undo = await e.reverseConversion(s.pkg, await e.conversionIdOf(s.pkg));
      expect(codeOf(undo)).toBe('409 PACKAGE_CONVERSION_BALANCE_USED');
      await check(R9);

      // Q-106: an order with converted sessions or returned goods is not cancelled.
      for (const orderId of [s.packageOrderId, s.goods.id]) {
        expect(codeOf(await e.cancelOrder(orderId))).toBe('409 ORDER_NOT_EDITABLE');
        await check(R9);
      }

      // Q-107: an order with returned goods stays paid; the replacement is recorded first.
      expect(codeOf(await e.reversePayment(s.cashId))).toBe('409 PAYMENT_NOT_REVERSIBLE');
      await check(R9);
    },
    LONG,
  );

  it('11: recording the payment again by transfer overpays the order', async () => {
    await e.pay(s.goods.id, 400_000, 'transfer');
    await check(R11);
  });

  it('12: the mistyped cash payment can now be reversed', async () => {
    bodyOf(await e.reversePayment(s.cashId), 201);
    await check(R9);
  });

  it('13: the returned goods pay a service, and the customer app shows it', async () => {
    const service = await e.order({
      kind: 'service',
      serviceId: e.svc1,
      unitPriceVnd: 250_000,
    });
    await e.pay(service.id, 250_000, 'credit');
    await check(R13);

    expect(portalOrderListSchema.parse(await portal('/portal/me/orders'))).toMatchObject({
      creditAvailableVnd: 150_000,
      grantCreditVnd: 150_000,
      cashCreditVnd: 0,
    });
    const history = portalBalanceHistorySchema.parse(await portal('/portal/me/balance-history'));
    expect(history.items.map((item) => [item.kind, item.amountVnd, item.source])).toEqual([
      ['spend', 250_000, 'product_return'],
      ['grant', 100_000, 'product_return'],
      ['grant', 300_000, 'product_return'],
      ['spend', 600_000, 'session_conversion'],
      ['grant', 600_000, 'session_conversion'],
    ]);
    const pkg = portalPackageDetailSchema.parse(await portal(`/portal/me/packages/${s.pkg.id}`));
    expect(pkg.remainingSessions).toBe(3);
  });
});
