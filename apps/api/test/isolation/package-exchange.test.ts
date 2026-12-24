// S33-07b (CLAUDE.md invariants 1, 2, 11): another tenant, and another customer of the same tenant,
// reads and writes nothing through the eight exchange routes of S33 (convert, return, balance
// adjustment, report, balance history) and the walk-in route of S30. A refusal is the same as for an
// id that does not exist. The data is written over real HTTP under RLS.
import { readFileSync } from 'node:fs';
import {
  balanceAdjustmentSchema,
  customerBalanceReportSchema,
  customerDebtReportSchema,
  customerPackageUsageListSchema,
  customerTimelinePageSchema,
  orderReturnListSchema,
  portalBalanceHistorySchema,
  portalOrderListSchema,
  returnsConversionsReportSchema,
  revenueReportSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import { rowsIn, todayPlus } from '../customer/customer-balance-fixture.js';
import type { PortalUser } from '../portal/portal-booking.fixture.js';
import type { PortalActor } from '../portal/portal.fixture.js';
import {
  bodyOf,
  EXCHANGE_REASON,
  type ExchangeWorld,
  exchangeWorld,
} from '../report/package-exchange.fixture.js';
import { onFreshConnection, sqlState } from '../support/db.js';
import type { Reply } from '../support/http.js';
import { codeOf, json } from '../support/session-http.js';

/** Every id a request of this file can name. */
interface Ids {
  customerId: string;
  branchId: string;
  serviceId: string;
  packageId: string;
  itemId: string;
  usageId: string;
  orderId: string;
  orderItemId: string;
  grantId: string;
}
const CHILD_IDS = ['packageId', 'itemId', 'usageId', 'orderId', 'orderItemId', 'grantId'] as const;
const ALL_IDS = ['customerId', 'branchId', 'serviceId', ...CHILD_IDS] as const;

interface Route {
  method: 'GET' | 'POST';
  /** The path as in openapi.json. */
  template: string;
  path: (ids: Ids) => string;
  body?: (ids: Ids) => unknown;
  /** Sends a new Idempotency-Key. */
  keyed?: true;
}

let e: ExchangeWorld;
/** Another customer of tenant A, and a customer of tenant B. */
let y: PortalUser;
let z: PortalUser;
/** What tenant A and its customer `x` own. */
let own: Ids;
/** The current version of the package of `x`. */
let version: number;
let packageOrderId: string;

const CONVERT: Route = {
  method: 'POST',
  template: '/customers/{id}/packages/{pid}/convert',
  path: (i) => `/customers/${i.customerId}/packages/${i.packageId}/convert`,
  body: (i) => ({
    branchId: i.branchId,
    version,
    itemId: i.itemId,
    sessions: 1,
    valuePerSessionVnd: 1000,
    reason: EXCHANGE_REASON,
  }),
};
const REVERSE_CONVERSION: Route = {
  method: 'POST',
  template: '/customers/{id}/packages/{pid}/conversions/{uid}/reverse',
  path: (i) =>
    `/customers/${i.customerId}/packages/${i.packageId}/conversions/${i.usageId}/reverse`,
  body: () => ({ reason: EXCHANGE_REASON }),
};
const RETURN_GOODS: Route = {
  method: 'POST',
  template: '/customers/{id}/orders/{oid}/returns',
  path: (i) => `/customers/${i.customerId}/orders/${i.orderId}/returns`,
  body: (i) => ({
    reason: EXCHANGE_REASON,
    lines: [{ orderItemId: i.orderItemId, quantity: 1, valueVnd: 1000, handling: 'discard' }],
  }),
  keyed: true,
};
const LIST_RETURNS: Route = {
  method: 'GET',
  template: '/customers/{id}/orders/{oid}/returns',
  path: (i) => `/customers/${i.customerId}/orders/${i.orderId}/returns`,
};
const ADJUST: Route = {
  method: 'POST',
  template: '/customers/{id}/balance-adjustments',
  path: (i) => `/customers/${i.customerId}/balance-adjustments`,
  body: (i) => ({ branchId: i.branchId, amountVnd: 1000, reason: EXCHANGE_REASON }),
};
const VOID_ADJUSTMENT: Route = {
  method: 'POST',
  template: '/customers/{id}/balance-adjustments/{gid}/void',
  path: (i) => `/customers/${i.customerId}/balance-adjustments/${i.grantId}/void`,
  body: () => ({ reason: EXCHANGE_REASON }),
};
const EXCHANGE_REPORT: Route = {
  method: 'GET',
  template: '/reports/returns-conversions',
  path: () => '/reports/returns-conversions',
};
const BALANCE_HISTORY: Route = {
  method: 'GET',
  template: '/portal/me/balance-history',
  path: () => '/portal/me/balance-history',
};
/** The routes that name a record of a customer by its id. */
const CHILD_ROUTES = [CONVERT, REVERSE_CONVERSION, RETURN_GOODS, LIST_RETURNS, VOID_ADJUSTMENT];
const STAFF_ROUTES = [...CHILD_ROUTES, ADJUST];
const ROUTES = [...STAFF_ROUTES, EXCHANGE_REPORT, BALANCE_HISTORY];
/** Of S30, so not part of ROUTES. */
const WALK_IN: Route = {
  method: 'POST',
  template: '/customers/{id}/walk-in',
  path: (i) => `/customers/${i.customerId}/walk-in`,
  body: (i) => ({
    branchId: i.branchId,
    serviceId: i.serviceId,
    customerPackageItemId: i.itemId,
    finish: 'complete',
  }),
  keyed: true,
};

interface Case {
  name: string;
  actor: PortalActor;
  routes: readonly Route[];
  ids: () => Ids;
  /** The ids the caller must not reach; random ones must get the same answer. */
  hidden: readonly (keyof Ids)[];
  expected: string;
}
const NOT_FOUND = '404 NOT_FOUND';
/** `ownerB` in its own tenant, with its own customer, naming the records of `x`. */
const fromB = (): Ids => ({
  ...own,
  customerId: z.customerId,
  branchId: e.w.f.foreignBranch,
  serviceId: e.w.f.foreignService,
});
const CASES: readonly Case[] = [
  {
    name: 'tenant B, customer and records of A',
    actor: 'ownerB',
    routes: [...STAFF_ROUTES, WALK_IN],
    ids: () => own,
    hidden: ALL_IDS,
    expected: NOT_FOUND,
  },
  {
    name: 'tenant B, its own customer, records of A',
    actor: 'ownerB',
    routes: [...CHILD_ROUTES, WALK_IN],
    ids: fromB,
    hidden: CHILD_IDS,
    expected: NOT_FOUND,
  },
  {
    // The scope of an owner is `all`, so a branch RLS hides is an unknown branch, not a 404.
    name: 'tenant B, its own customer, branch of A',
    actor: 'ownerB',
    routes: [ADJUST],
    ids: () => ({ ...fromB(), branchId: own.branchId }),
    hidden: ['branchId'],
    expected: '422 BRANCH_UNAVAILABLE',
  },
  {
    name: 'tenant A, customer y, records of x',
    actor: 'owner',
    routes: [...CHILD_ROUTES, WALK_IN],
    ids: () => ({ ...own, customerId: y.customerId }),
    hidden: CHILD_IDS,
    expected: NOT_FOUND,
  },
];
const REFUSALS = CASES.flatMap(({ routes, ...refused }) =>
  routes.map((route) => ({ ...refused, route, label: `${route.method} ${route.template}` })),
);

const request = (actor: PortalActor, route: Route, ids: Ids): Promise<Reply> =>
  e.w.f.call(
    actor,
    route.method,
    route.path(ids),
    route.body?.(ids),
    route.keyed ? { 'idempotency-key': uuid() } : {},
  );
/** What a refusal tells the caller. */
const told = (reply: Reply) => {
  const { code, title, detail } = json(reply.text);
  return { status: reply.status, code, title, detail };
};
const withRandom = (ids: Ids, hidden: readonly (keyof Ids)[]): Ids => ({
  ...ids,
  ...Object.fromEntries(hidden.map((key) => [key, uuid()])),
});

/** Everything of tenant A that one of the routes could write. */
const snapshot = async () =>
  (
    await rowsIn(
      e.w.f.ta,
      sql`SELECT
        (SELECT count(*)::int FROM customer_payments) AS payments,
        (SELECT count(*)::int FROM customer_package_usages) AS usages,
        (SELECT count(*)::int FROM customer_order_returns) AS returns,
        (SELECT count(*)::int FROM customer_orders) AS orders,
        (SELECT count(*)::int FROM stock_documents) AS documents,
        (SELECT count(*)::int FROM stock_movements) AS movements,
        (SELECT count(*)::int FROM appointments) AS appointments,
        (SELECT count(*)::int FROM audit_logs) AS audits,
        (SELECT sum(quantity)::text FROM stock_balances) AS stock`,
    )
  )[0]!;

/** The days of the flow, as a report query. */
const range = async () => `?from=${e.startDay}&to=${await todayPlus({ tenantId: e.w.f.ta }, 0)}`;
/** A GET of staff that must answer 200; the raw reply, for the leak checks. */
const read = async (actor: PortalActor, path: string): Promise<Reply> => {
  const reply = await e.w.f.call(actor, 'GET', path);
  expect(reply.status, reply.text).toBe(200);
  return reply;
};
/** A GET of the customer app. */
const mine = (user: PortalUser, path: string) =>
  e.w.call(user.host, 'GET', path, { cookie: user.cookie });
const HISTORY = BALANCE_HISTORY.template;
const history = async (user: PortalUser, query = '') =>
  portalBalanceHistorySchema.parse(bodyOf(await mine(user, `${HISTORY}${query}`), 200));

beforeAll(async () => {
  e = await exchangeWorld();
  const { w, x, branchId } = e;
  y = await w.newUser('a');
  z = await w.newUser('b');

  const sale = await e.sellPackage();
  packageOrderId = sale.order.id;
  await e.pay(packageOrderId, 2_400_000, 'cash');
  const itemId = sale.package.items.find((item) => item.serviceId === e.svc1)!.id;
  await e.useOneSession(itemId);
  await e.convert(sale.package, itemId, 2, 300_000);
  const goods = await e.order({
    kind: 'product',
    productId: e.productId,
    quantity: 5,
    unitPriceVnd: 200_000,
  });
  await e.pay(goods.id, 600_000, 'credit');
  await e.pay(goods.id, 400_000, 'cash');
  const orderItemId = goods.items[0]!.id;
  bodyOf(
    await e.returnGoods(goods.id, {
      orderItemId,
      quantity: 2,
      valueVnd: 300_000,
      handling: 'restock',
    }),
    201,
  );
  const adjusted = await w.f.call('owner', 'POST', `${e.base}/balance-adjustments`, {
    branchId,
    amountVnd: 50_000,
    reason: EXCHANGE_REASON,
  });
  // `x` owes nothing: this unpaid order of a fourth customer gives tenant A a debtor to hide.
  const debtor = await w.newUser('a');
  bodyOf(
    await w.f.call('owner', 'POST', `/customers/${debtor.customerId}/orders`, {
      branchId,
      items: [{ kind: 'service', serviceId: e.svc1, unitPriceVnd: 100_000 }],
    }),
    201,
  );

  own = {
    customerId: x.customerId,
    branchId,
    serviceId: e.svc1,
    packageId: sale.package.id,
    itemId,
    usageId: await e.conversionIdOf(sale.package),
    orderId: goods.id,
    orderItemId,
    grantId: balanceAdjustmentSchema.parse(bodyOf(adjusted, 201)).grantId,
  };
  version = (await e.packageOf(sale.package)).version;
}, 120_000);

afterAll(async () => {
  await e?.w.close();
});

describe('exchange routes', () => {
  it('every exchange route of the API is covered by this file', () => {
    const { paths } = JSON.parse(
      readFileSync(new URL('../../openapi.json', import.meta.url), 'utf8'),
    ) as { paths: Record<string, Record<string, unknown>> };
    const pattern =
      /\/(convert|conversions|returns|returns-conversions|balance-adjustments|balance-history)(\/|$)/;
    const methods = ['get', 'post', 'put', 'patch', 'delete'];
    const found = Object.entries(paths)
      .filter(([path]) => pattern.test(path))
      .flatMap(([path, operations]) =>
        Object.keys(operations)
          .filter((method) => methods.includes(method))
          .map((method) => `${method.toUpperCase()} ${path}`),
      );
    expect(found.sort()).toEqual(ROUTES.map((r) => `${r.method} ${r.template}`).sort());
  });
});

// Without these the 404s and zeros below would prove nothing.
describe('control: the owner and the customer see the data', () => {
  it('the owner lists the return and reads it in the reports', async () => {
    const returns = orderReturnListSchema.parse(
      bodyOf(await request('owner', LIST_RETURNS, own), 200),
    );
    expect(returns.items).toHaveLength(1);
    expect(returns.cancelBlockedBy).toBe('returned');

    const days = await range();
    const exchange = await read('owner', `${EXCHANGE_REPORT.template}${days}`);
    expect(returnsConversionsReportSchema.parse(json(exchange.text))).toMatchObject({
      convertedSessions: 2,
      restockedQuantity: 2,
    });
    expect(exchange.text).toContain(own.branchId);

    const balance = await read('owner', `/reports/customer-balance${days}`);
    expect(customerBalanceReportSchema.parse(json(balance.text)).closingVnd).toBe(350_000);
    const revenue = await read('owner', `/reports/revenue${days}`);
    const { totalVnd, productProfit } = revenueReportSchema.parse(json(revenue.text));
    expect(totalVnd).toBe(2_800_000);
    expect(productProfit!.returnedCostVnd).toBeGreaterThan(0);
    expect(revenue.text).toContain(e.productId);
    const debt = await read('owner', '/reports/customer-debt');
    expect(customerDebtReportSchema.parse(json(debt.text)).totalDebtVnd).toBe(100_000);
  });

  it('the customer reads exactly their four balance entries, newest first', async () => {
    const { items } = await history(e.x);
    expect(items.map((item) => [item.kind, item.amountVnd, item.source])).toEqual([
      ['grant', 50_000, 'adjustment'],
      ['grant', 300_000, 'product_return'],
      ['spend', 600_000, 'session_conversion'],
      ['grant', 600_000, 'session_conversion'],
    ]);
  });
});

describe('staff: records of another tenant or another customer', () => {
  it.each(REFUSALS)(
    '$name: $label -> $expected',
    async ({ actor, route, ids, hidden, expected }) => {
      const before = await snapshot();
      const reply = await request(actor, route, ids());
      expect(codeOf(reply), reply.text).toBe(expected);
      expect(reply.text).not.toContain(EXCHANGE_REASON);
      // The same answer as for ids that do not exist: nothing tells that these do.
      const unknown = await request(actor, route, withRandom(ids(), hidden));
      expect(told(reply)).toEqual(told(unknown));
      expect(await snapshot()).toEqual(before);
    },
  );

  it('the older routes that show exchange data: 404 for tenant B, data for the owner', async () => {
    const timeline = `${e.base}/timeline?kinds=order_return,package_conversion`;
    const usages = `${e.base}/packages/${own.packageId}/usages`;
    for (const path of [timeline, usages]) {
      const reply = await e.w.f.call('ownerB', 'GET', path);
      expect(codeOf(reply), path).toBe(NOT_FOUND);
      expect(reply.text).not.toContain(EXCHANGE_REASON);
    }
    const entries = customerTimelinePageSchema.parse(json((await read('owner', timeline)).text));
    expect(entries.items.map((item) => item.kind).sort()).toEqual([
      'order_return',
      'package_conversion',
    ]);
    const used = customerPackageUsageListSchema.parse(json((await read('owner', usages)).text));
    expect(used.items.map((item) => item.kind).sort()).toEqual(['auto', 'conversion']);
  });
});

describe('reports of tenant B', () => {
  it('returns and conversions are zero, also when filtering by a branch of A', async () => {
    const days = await range();
    for (const filter of ['', `&branchIds=${own.branchId}`]) {
      const { text } = await read('ownerB', `${EXCHANGE_REPORT.template}${days}${filter}`);
      expect(returnsConversionsReportSchema.parse(json(text))).toMatchObject({
        restockedQuantity: 0,
        discardedQuantity: 0,
        serviceQuantity: 0,
        returnValueVnd: 0,
        convertedSessions: 0,
        conversionValueVnd: 0,
        reversedSessions: 0,
        reversedValueVnd: 0,
        byBranch: [],
      });
      expect(text).not.toContain(own.branchId);
    }
  });

  it('balance, revenue and debt hold nothing of A', async () => {
    const days = await range();
    const balance = await read('ownerB', `/reports/customer-balance${days}`);
    expect(customerBalanceReportSchema.parse(json(balance.text))).toMatchObject({
      openingVnd: 0,
      issuedVnd: 0,
      spentVnd: 0,
      expiredVnd: 0,
      voidedVnd: 0,
      closingVnd: 0,
      byBranch: [],
    });
    const revenue = await read('ownerB', `/reports/revenue${days}`);
    expect(revenueReportSchema.parse(json(revenue.text))).toMatchObject({
      totalVnd: 0,
      productProfit: { returnedCostVnd: 0 },
    });
    expect(revenue.text).not.toContain(e.productId);
    const debt = await read('ownerB', '/reports/customer-debt');
    expect(customerDebtReportSchema.parse(json(debt.text)).items).toEqual([]);
  });
});

describe('customer app', () => {
  it('another customer, of A or of B, has no balance, entry or order', async () => {
    for (const user of [y, z]) {
      expect((await history(user)).items).toEqual([]);
      const orders = portalOrderListSchema.parse(
        bodyOf(await mine(user, '/portal/me/orders'), 200),
      );
      expect(orders).toMatchObject({
        items: [],
        creditAvailableVnd: 0,
        cashCreditVnd: 0,
        grantCreditVnd: 0,
      });
    }
    const orders = bodyOf(await mine(e.x, '/portal/me/orders'), 200);
    expect(portalOrderListSchema.parse(orders).grantCreditVnd).toBe(350_000);
  });

  it('another customer cannot open the package of x', async () => {
    const path = `/portal/me/packages/${own.packageId}`;
    expect((await mine(e.x, path)).status).toBe(200);
    expect((await mine(y, path)).status).toBe(404);
  });

  it('needs a session of the same tenant', async () => {
    const crossed = await e.w.call('b', 'GET', HISTORY, { cookie: e.x.cookie });
    expect(crossed.status, crossed.text).toBe(401);
    expect((await e.w.call('a', 'GET', HISTORY)).status).toBe(401);
  });

  it('neither a customer id nor a cursor of x opens the history of x', async () => {
    const named = await mine(y, `${HISTORY}?customerId=${own.customerId}`);
    expect(named.status, named.text).toBe(400);
    const { nextCursor } = await history(e.x, '?limit=1');
    expect(nextCursor).not.toBeNull();
    const cursor = encodeURIComponent(nextCursor!);
    expect((await history(e.x, `?cursor=${cursor}`)).items).toHaveLength(3);
    expect((await history(y, `?cursor=${cursor}`)).items).toEqual([]);
  });

  // The `id` of a grant entry is the grant itself, by design, so that value is not checked.
  it('the history of x names no reason, staff member or order', async () => {
    const { text } = await mine(e.x, HISTORY);
    expect(portalBalanceHistorySchema.parse(json(text)).items).toHaveLength(4);
    const staffIds = Object.values(e.w.f.actors).map((actor) => actor.userId);
    for (const secret of [
      EXCHANGE_REASON,
      'Portal owner',
      '"grantId"',
      own.orderId,
      packageOrderId,
      ...staffIds,
    ])
      expect(text, secret).not.toContain(secret);
  });
});

describe('database: the tables of the flow under RLS', () => {
  const TABLES = [
    'customer_order_returns',
    'customer_package_usages',
    'customer_packages',
    'customer_payments',
    'customer_orders',
    'stock_documents',
    'stock_movements',
  ] as const;
  const countIn = async (tenantId: string, statement: string) =>
    withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ n: number }>(sql.raw(statement));
      return rows[0]!.n;
    });

  it.each(TABLES)('%s: tenant A has rows, tenant B sees none of them', async (table) => {
    const count = `SELECT count(*)::int AS n FROM ${table}`;
    expect(await countIn(e.w.f.ta, count)).toBeGreaterThan(0);
    expect(await countIn(e.w.f.tb, `${count} WHERE tenant_id = '${e.w.f.ta}'`)).toBe(0);
  });

  it.each(TABLES)('%s: a read without app.tenant_id errors (42704), not empty', async (table) => {
    expect(await sqlState(onFreshConnection((q) => q(`SELECT count(*) FROM ${table}`)))).toBe(
      '42704',
    );
  });
});
