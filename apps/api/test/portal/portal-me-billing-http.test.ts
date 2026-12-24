// S20-04a: GET /portal/me/orders over real HTTP + database: own orders only, lineage, keyset
// paging, phase 2 plan gate and leak scan. Synthetic data; no external service.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  PORTAL_SESSION_COOKIE,
  portalOrderListSchema,
  portalPackageDetailSchema,
  portalPackageListSchema,
  portalPackageSessionListSchema,
  portalPaymentListSchema,
  portalTreatmentHistorySchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { expirePackage } from '../../src/modules/customer/packages/customer-package-ledger.repository.js';
import { revokeSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { config, signedIn } from '../support/session-http.js';
import { seedAccount, seedSession, type SeededAccount } from './portal-account.fixture.js';
import {
  billingWorld,
  type BillingWorld,
  seedAppointment,
  seedAutoUsage,
  seedCreditPayment,
  seedGrant,
  seedMixedOrder,
  seedOrders,
  seedPackageOrder,
  seedPayment,
  seedProductOrder,
  seedReversal,
  seedVoucherOrder,
  setPlan,
  setPortalEnabled,
} from './portal-billing.fixture.js';

type Server = Awaited<ReturnType<typeof createApp>>;
const PASSWORD = 'Correct-horse-9';
let w: BillingWorld;
let app: Server;
let port = 0;
let alice: SeededAccount;
let bob: SeededAccount;
let carol: SeededAccount;
let aliceToken = '';
let bobToken = '';
let carolToken = '';
let aliceSession = '';
let seq = 0;

const get = (
  host: 'a' | 'b',
  path: string,
  cookie?: string,
  headers: Record<string, string> = {},
) =>
  send(port, 'GET', `${host === 'a' ? w.hostA : w.hostB}:${port}`, path, {
    headers: {
      'x-forwarded-for': `198.51.100.${(seq++ % 250) + 1}`,
      ...(cookie === undefined ? {} : { cookie: `${PORTAL_SESSION_COOKIE}=${cookie}` }),
      ...headers,
    },
  });
const body = (r: { text: string }) => JSON.parse(r.text) as Record<string, unknown>;
const orders = async (cookie: string, query = '') => {
  const r = await get('a', `/portal/me/orders${query}`, cookie);
  expect(r.status).toBe(200);
  return portalOrderListSchema.parse(body(r));
};
const newCustomer = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const id = uuid();
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${id}::uuid, ${tenantId}::uuid, 'manual', 'Profile X')`);
    return id;
  });

beforeAll(async () => {
  w = await billingWorld();
  const hosts: Record<string, string> = { [w.hostA]: w.ta, [w.hostB]: w.tb };
  app = await createApp({ ...config, trustProxy: ['loopback'] }, createLogger('silent'), [], {
    tenantResolver: {
      resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? w.ta,
    },
  });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
  const crypto = app.get(CryptoService, { strict: false });
  alice = await seedAccount(crypto, w.ta, { phone: '0901234501', password: PASSWORD });
  bob = await seedAccount(crypto, w.ta, { phone: '0901234502', password: PASSWORD });
  carol = await seedAccount(crypto, w.tb, { phone: '0901234503', password: PASSWORD });
  const [sa, sb, sc] = await Promise.all([
    seedSession(w.ta, alice.accountId),
    seedSession(w.ta, bob.accountId),
    seedSession(w.tb, carol.accountId),
  ]);
  ({ token: aliceToken, sessionId: aliceSession } = sa);
  bobToken = sb.token;
  carolToken = sc.token;
});
afterAll(async () => {
  await app.close();
});

describe('GET /portal/me/orders', () => {
  it('lists own orders newest first with cancelled ones, total of active orders only', async () => {
    const ids = await seedOrders(w, alice.customerId, [[100000], [200000, 50000], [900000]], 2);
    const bobIds = await seedOrders(w, bob.customerId, [[30000], [40000]]);
    const res = await get('a', '/portal/me/orders', aliceToken);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    const list = portalOrderListSchema.parse(body(res));
    expect(list.items.map((o) => o.id)).toEqual([ids[2], ids[1], ids[0]]);
    expect(list.items.map((o) => o.status)).toEqual(['cancelled', 'active', 'active']);
    expect(list.items[1]!.totalVnd).toBe(250000);
    expect(list.items[1]!.items).toHaveLength(2);
    expect(list.items[1]!.items[0]!.name).toBe('Facial');
    expect(list.totalSpentVnd).toBe(350000);
    // Leak scan: no staff name/id, no cancel reason, no customer id.
    for (const secret of ['Secret Staff', 'Secret cancel reason', w.userA, alice.customerId])
      expect(res.text).not.toContain(secret);
    // Same tenant, other customer: separate list and total.
    const other = await orders(bobToken);
    expect(other.items.map((o) => o.id).sort()).toEqual([...bobIds].sort());
    expect(other.totalSpentVnd).toBe(70000);
    // A cursor minted for bob only ever yields alice's own orders in alice's session.
    const bobPage = await orders(bobToken, '?limit=1');
    expect(bobPage.nextCursor).not.toBeNull();
    const viaBobCursor = await orders(aliceToken, `?cursor=${bobPage.nextCursor}`);
    for (const o of viaBobCursor.items) expect(ids).toContain(o.id);
  });

  it('keeps tenants apart and answers an empty list', async () => {
    expect((await get('b', '/portal/me/orders', aliceToken)).status).toBe(401);
    const r = await get('b', '/portal/me/orders', carolToken);
    expect(r.status).toBe(200);
    expect(body(r)).toEqual({
      items: [],
      nextCursor: null,
      totalSpentVnd: 0,
      creditAvailableVnd: 0,
      cashCreditVnd: 0,
      grantCreditVnd: 0,
    });
  });

  it('totals a product line as price times quantity and names the line after the product', async () => {
    const crypto = app.get(CryptoService, { strict: false });
    const dave = await seedAccount(crypto, w.ta, { phone: '0901234509', password: PASSWORD });
    const { token } = await seedSession(w.ta, dave.accountId);
    const active = await seedProductOrder(w, dave.customerId, { price: 150_000, quantity: 3 });
    const cancelled = await seedProductOrder(w, dave.customerId, {
      price: 150_000,
      quantity: 3,
      cancelled: true,
    });
    const res = await get('a', '/portal/me/orders', token);
    expect(res.status).toBe(200);
    const list = portalOrderListSchema.parse(body(res));
    const mine = list.items.find((o) => o.id === active.orderId)!;
    expect(mine.totalVnd).toBe(450_000);
    expect(mine.items).toEqual([
      expect.objectContaining({
        kind: 'product',
        name: active.productName,
        unitPriceVnd: 150_000,
        quantity: 3,
      }),
    ]);
    expect(list.items.find((o) => o.id === cancelled.orderId)?.status).toBe('cancelled');
    expect(list.totalSpentVnd).toBe(450_000);
    for (const secret of [active.productId, 'Secret cancel reason', w.userA, dave.customerId])
      expect(res.text).not.toContain(secret);
  });

  it('names a voucher line after its snapshot, masks phones and leaks no face value or id', async () => {
    const vera = await seedAccount(app.get(CryptoService, { strict: false }), w.ta, {
      phone: '0901234531',
      password: PASSWORD,
    });
    const { token } = await seedSession(w.ta, vera.accountId);
    const sold = await seedVoucherOrder(w, vera.customerId, {
      name: 'Voucher 0912345678',
      faceValueVnd: 10_000_000,
      salePriceVnd: 7_000_000,
    });
    const res = await get('a', '/portal/me/orders', token);
    expect(res.status).toBe(200);
    const list = portalOrderListSchema.parse(body(res));
    const mine = list.items.find((o) => o.id === sold.orderId)!;
    expect(mine.totalVnd).toBe(7_000_000);
    expect(mine.items).toEqual([
      expect.objectContaining({ kind: 'voucher', unitPriceVnd: 7_000_000, quantity: 1 }),
    ]);
    expect(mine.items[0]!.name).not.toContain('0912345678');
    for (const secret of [sold.voucherId, '10000000', 'faceValueVnd', 'voucherName'])
      expect(res.text).not.toContain(secret);
  });

  it('filters orders by tab so treatments and products stay apart', async () => {
    const frank = await seedAccount(app.get(CryptoService, { strict: false }), w.ta, {
      phone: '0901234510',
      password: PASSWORD,
    });
    const { token } = await seedSession(w.ta, frank.accountId);
    const serviceIds = await seedOrders(w, frank.customerId, [[120000]]);
    const product = await seedProductOrder(w, frank.customerId, { price: 100_000, quantity: 2 });
    const treatment = await orders(token, '?tab=treatment');
    expect(treatment.items.map((o) => o.id)).toEqual(serviceIds);
    expect(treatment.totalSpentVnd).toBe(320000);
    const products = await orders(token, '?tab=product');
    expect(products.items.map((o) => o.id)).toEqual([product.orderId]);
    expect(products.totalSpentVnd).toBe(320000);
  });

  it('lists only retail products in the product tab', async () => {
    const retailProbe = await seedAccount(app.get(CryptoService, { strict: false }), w.ta, {
      phone: '0901234518',
      password: PASSWORD,
    });
    const { token } = await seedSession(w.ta, retailProbe.accountId);
    const retail = await seedProductOrder(w, retailProbe.customerId, {
      price: 120_000,
      quantity: 1,
    });
    const consumable = await seedProductOrder(w, retailProbe.customerId, {
      price: 80_000,
      quantity: 1,
      kind: 'consumable',
    });
    const products = await orders(token, '?tab=product');
    expect(products.items.map((o) => o.id)).toEqual([retail.orderId]);
    expect(products.items.map((o) => o.id)).not.toContain(consumable.orderId);
  });

  it('carries each order paid, remaining and linked payments so the payment tree matches the ledger', async () => {
    const tree = await seedAccount(app.get(CryptoService, { strict: false }), w.ta, {
      phone: '0901234519',
      password: PASSWORD,
    });
    const { token } = await seedSession(w.ta, tree.accountId);
    const [orderId] = await seedOrders(w, tree.customerId, [[200_000]]);
    const first = await seedPayment(w, tree.customerId, 80_000, orderId!);
    const general = await seedPayment(w, tree.customerId, 25_000);
    const partial = await orders(token, '?tab=treatment');
    const row = partial.items.find((o) => o.id === orderId)!;
    expect([row.totalVnd, row.paidVnd, row.remainingVnd]).toEqual([200_000, 80_000, 120_000]);
    expect(row.payments.map((p) => p.id)).toEqual([first]);
    expect(row.payments[0]!.orderItems).toEqual([{ kind: 'service', name: 'Facial', quantity: 1 }]);
    expect(JSON.stringify(row)).not.toContain(general);
    await seedReversal(w, tree.customerId, first);
    const reversed = await orders(token, '?tab=treatment');
    const after = reversed.items.find((o) => o.id === orderId)!;
    expect([after.paidVnd, after.remainingVnd]).toEqual([0, 200_000]);
    expect(after.payments).toHaveLength(2);
    expect(after.payments.find((p) => p.id === first)?.reversed).toBe(true);
  });

  it('names a package line after the package and a product line after the retail product', async () => {
    const gina = await seedAccount(app.get(CryptoService, { strict: false }), w.ta, {
      phone: '0901234515',
      password: PASSWORD,
    });
    const { token } = await seedSession(w.ta, gina.accountId);
    const pkg = await seedPackageOrder(w, gina.customerId, 'Trị mụn 10 buổi', 9_000_000);
    const product = await seedProductOrder(w, gina.customerId, { price: 500_000, quantity: 2 });
    const mixed = await seedMixedOrder(w, gina.customerId, {
      servicePrice: 300_000,
      productPrice: 200_000,
      productQuantity: 3,
    });
    const treatment = await orders(token, '?tab=treatment');
    const packageOrder = treatment.items.find((o) => o.id === pkg.orderId)!;
    expect(packageOrder.items).toEqual([
      expect.objectContaining({
        kind: 'package',
        name: 'Trị mụn 10 buổi',
        unitPriceVnd: 9_000_000,
      }),
    ]);
    const mixedTreatment = treatment.items.find((o) => o.id === mixed.orderId)!;
    expect(mixedTreatment.items.map((i) => [i.kind, i.name])).toEqual([
      ['service', 'Facial'],
      ['product', mixed.productName],
    ]);
    const products = await orders(token, '?tab=product');
    expect(products.items.map((o) => o.id).sort()).toEqual([product.orderId, mixed.orderId].sort());
    const mixedProduct = products.items.find((o) => o.id === mixed.orderId)!;
    expect(mixedProduct.items.find((i) => i.kind === 'product')).toEqual(
      expect.objectContaining({ name: mixed.productName, quantity: 3, unitPriceVnd: 200_000 }),
    );
  });

  it('keeps tab cursor pagination apart and never exposes a line twice', async () => {
    const helen = await seedAccount(app.get(CryptoService, { strict: false }), w.ta, {
      phone: '0901234516',
      password: PASSWORD,
    });
    const { token } = await seedSession(w.ta, helen.accountId);
    const p1 = await seedProductOrder(w, helen.customerId, { price: 100_000, quantity: 1 });
    const p2 = await seedProductOrder(w, helen.customerId, { price: 200_000, quantity: 1 });
    const [serviceId] = await seedOrders(w, helen.customerId, [[300_000]]);
    const first = await orders(token, '?tab=product&limit=1');
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await orders(token, `?tab=product&limit=1&cursor=${first.nextCursor}`);
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map((o) => o.id))).toEqual(
      new Set([p1.orderId, p2.orderId]),
    );
    for (const item of [...first.items, ...second.items]) {
      expect(item.items.every((line) => line.kind === 'product')).toBe(true);
    }
    const treatment = await orders(token, '?tab=treatment');
    expect(treatment.items.map((o) => o.id)).toEqual([serviceId]);
  });

  it('shows orders recorded on a profile merged into the customer', async () => {
    const x = await newCustomer(w.ta);
    const dave = await seedAccount(app.get(CryptoService, { strict: false }), w.ta, {
      phone: '0901234504',
      password: PASSWORD,
    });
    const [id] = await seedOrders(w, x, [[120000]]);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${dave.customerId}::uuid,
        merged_at = now(), version = version + 1 WHERE id = ${x}::uuid`),
    );
    const { token } = await seedSession(w.ta, dave.accountId);
    const list = await orders(token);
    expect(list.items.map((o) => o.id)).toEqual([id]);
    expect(list.totalSpentVnd).toBe(120000);
  });

  it('pages orders sharing created_at without repeats and with a stable total', async () => {
    const eve = await seedAccount(app.get(CryptoService, { strict: false }), w.ta, {
      phone: '0901234505',
      password: PASSWORD,
    });
    const ids = await seedOrders(w, eve.customerId, [[1000], [2000], [3000]]);
    const { token } = await seedSession(w.ta, eve.accountId);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const list = await orders(token, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(list.items).toHaveLength(1);
      expect(list.totalSpentVnd).toBe(6000);
      seen.push(list.items[0]!.id);
      cursor = list.nextCursor;
      if (page < 2) expect(cursor).not.toBeNull();
    }
    expect(cursor).toBeNull();
    expect([...seen].sort()).toEqual([...ids].sort());
  });

  it('carries the available credit balance with the total spent on orders and treatment history', async () => {
    const p = await seedAccount(app.get(CryptoService, { strict: false }), w.ta, {
      phone: '0901234527',
      password: PASSWORD,
    });
    const { token } = await seedSession(w.ta, p.accountId);
    const [orderId] = await seedOrders(w, p.customerId, [[300_000]]);
    await seedPayment(w, p.customerId, 500_000);
    const credit = await seedCreditPayment(w, p.customerId, 300_000, orderId!);
    const list = await orders(token);
    expect(list.totalSpentVnd).toBe(300_000);
    expect(list.creditAvailableVnd).toBe(200_000);
    expect(list.items[0]!.paidVnd).toBe(300_000);
    expect(list.items[0]!.payments.map((x) => [x.id, x.kind])).toEqual([[credit, 'credit']]);
    const history = portalTreatmentHistorySchema.parse(
      body(await get('a', '/portal/me/treatment-history', token)),
    );
    expect(history.totalSpentVnd).toBe(300_000);
    expect(history.creditAvailableVnd).toBe(200_000);
    expect([list.cashCreditVnd, list.grantCreditVnd]).toEqual([200_000, 0]);
    expect([history.cashCreditVnd, history.grantCreditVnd]).toEqual([200_000, 0]);
  });

  it('splits the balance into cash and grant credit, totals only, and keeps it to the own customer (S32-03)', async () => {
    const crypto = app.get(CryptoService, { strict: false });
    const owner = await seedAccount(crypto, w.ta, { phone: '0901234541', password: PASSWORD });
    const other = await seedAccount(crypto, w.ta, { phone: '0901234542', password: PASSWORD });
    const { token } = await seedSession(w.ta, owner.accountId);
    const { token: otherToken } = await seedSession(w.ta, other.accountId);
    await seedPayment(w, owner.customerId, 60_000);
    const grantId = await seedGrant(w, owner.customerId, 40_000);

    const ordersReply = await get('a', '/portal/me/orders', token);
    const historyReply = await get('a', '/portal/me/treatment-history', token);
    for (const reply of [ordersReply, historyReply]) {
      expect(reply.status, reply.text).toBe(200);
      const parsed = body(reply);
      expect([parsed.creditAvailableVnd, parsed.cashCreditVnd, parsed.grantCreditVnd]).toEqual([
        100_000, 60_000, 40_000,
      ]);
      expect(parsed).not.toHaveProperty('grants');
      for (const leaked of [grantId, 'Secret grant reason', 'grant_id', 'expiresOn'])
        expect(reply.text, leaked).not.toContain(leaked);
    }
    expect(portalOrderListSchema.parse(body(ordersReply)).grantCreditVnd).toBe(40_000);

    // a customer of the same tenant sees nothing of it
    for (const path of ['/portal/me/orders', '/portal/me/treatment-history']) {
      const reply = await get('a', path, otherToken);
      expect(reply.status, reply.text).toBe(200);
      const parsed = body(reply);
      expect([parsed.creditAvailableVnd, parsed.cashCreditVnd, parsed.grantCreditVnd]).toEqual([
        0, 0, 0,
      ]);
      expect(reply.text).not.toContain(grantId);
    }
    // the customer id still comes from the session only
    for (const path of ['/portal/me/orders', '/portal/me/treatment-history'])
      expect((await get('a', `${path}?customerId=${owner.customerId}`, otherToken)).status).toBe(
        400,
      );
  });

  it.each(['?cursor=abc', '?limit=0', '?limit=51', '?tab=payments', `?customerId=${uuid()}`])(
    'rejects the query %s with 400',
    async (query) => {
      expect((await get('a', `/portal/me/orders${query}`, aliceToken)).status).toBe(400);
    },
  );

  it('is a plain 404 without the phase 2 feature and recovers at once when it returns', async () => {
    await setPlan(w.ta, w.plans.appOnly);
    const off = await get('a', '/portal/me/orders', aliceToken);
    expect(off.status).toBe(404);
    expect(body(off).code).toBe('NOT_FOUND');
    expect(off.headers['set-cookie']).toBeUndefined();
    await setPlan(w.ta, w.plans.both);
    expect((await get('a', '/portal/me/orders', aliceToken)).status).toBe(200);
  });

  it('is PORTAL_UNAVAILABLE for a phase2-only plan or a disabled portal', async () => {
    await setPlan(w.ta, w.plans.phase2Only);
    let r = await get('a', '/portal/me/orders', aliceToken);
    expect([r.status, body(r).code]).toEqual([404, 'PORTAL_UNAVAILABLE']);
    await setPlan(w.ta, w.plans.both);
    await setPortalEnabled(w.ta, false);
    r = await get('a', '/portal/me/orders', aliceToken);
    expect([r.status, body(r).code]).toEqual([404, 'PORTAL_UNAVAILABLE']);
    await setPortalEnabled(w.ta, true);
  });

  it('answers 401 without a customer session', async () => {
    expect((await get('a', '/portal/me/orders')).status).toBe(401);
    const staff = await signedIn(w.ta, 'Staff Reader');
    expect(
      (await get('a', '/portal/me/orders', undefined, { authorization: `Bearer ${staff.token}` }))
        .status,
    ).toBe(401);
    await withTenant(w.ta, (tx) => revokeSession(tx, aliceSession, 'logout'));
    const r = await get('a', '/portal/me/orders', aliceToken);
    expect([r.status, body(r).code]).toEqual([401, 'PORTAL_SESSION_INVALID']);
  });
});

describe('GET /portal/me/payments', () => {
  const crypto = () => app.get(CryptoService, { strict: false });
  const account = async (phone: string) => {
    const acc = await seedAccount(crypto(), w.ta, { phone, password: PASSWORD });
    const { token } = await seedSession(w.ta, acc.accountId);
    return { ...acc, token };
  };
  const payments = async (cookie: string, query = '') => {
    const r = await get('a', `/portal/me/payments${query}`, cookie);
    expect(r.status).toBe(200);
    return portalPaymentListSchema.parse(body(r));
  };

  it('lists own payments and reversals newest first without staff data or reasons', async () => {
    const p = await account('0901234511');
    const q = await account('0901234512');
    const [orderId] = await seedOrders(w, p.customerId, [[100000]]);
    const first = await seedPayment(w, p.customerId, 100000, orderId!);
    const second = await seedPayment(w, p.customerId, 50000);
    const reversal = await seedReversal(w, p.customerId, first);
    await seedPayment(w, q.customerId, 70000);
    const bobPay = await seedPayment(w, q.customerId, 80000);
    const res = await get('a', '/portal/me/payments', p.token);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    const list = portalPaymentListSchema.parse(body(res));
    expect(list.items.map((i) => i.id)).toEqual([reversal, second, first]);
    expect(list.items.map((i) => [i.kind, i.amountVnd, i.reversed])).toEqual([
      ['reversal', 100000, false],
      ['payment', 50000, false],
      ['payment', 100000, true],
    ]);
    expect(list.items[2]!.orderId).toBe(orderId);
    expect(list.items[2]!.orderItems).toEqual([{ kind: 'service', name: 'Facial', quantity: 1 }]);
    expect(list.items[1]!.orderId).toBeNull();
    expect(list.items[1]!.orderItems).toEqual([]);
    for (const secret of ['Secret reversal reason', 'Secret Staff', w.userA, p.customerId])
      expect(res.text).not.toContain(secret);
    // Pages split between reversal and original keep `reversed` on the original.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const one = await payments(p.token, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(one.items).toHaveLength(1);
      if (one.items[0]!.id === first) expect(one.items[0]!.reversed).toBe(true);
      seen.push(one.items[0]!.id);
      cursor = one.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual([reversal, second, first]);
    // Another customer's cursor never exposes their rows.
    const bobPage = await payments(q.token, '?limit=1');
    expect(bobPage.items.map((i) => i.id)).toEqual([bobPay]);
    expect(bobPage.nextCursor).not.toBeNull();
    const viaOther = await payments(p.token, `?cursor=${bobPage.nextCursor}`);
    for (const i of viaOther.items) expect([reversal, second, first]).toContain(i.id);
  });

  it('lists only cash collected and reversals, not credit applied to an order', async () => {
    const p = await account('0901234528');
    const [orderId] = await seedOrders(w, p.customerId, [[300_000]]);
    const cash = await seedPayment(w, p.customerId, 500_000);
    const credit = await seedCreditPayment(w, p.customerId, 300_000, orderId!);
    const list = await payments(p.token);
    expect(list.items.map((i) => i.id)).toEqual([cash]);
    expect(list.items.some((i) => i.kind === 'credit' || i.method === 'credit')).toBe(false);
    const tree = await orders(p.token);
    const row = tree.items.find((o) => o.id === orderId)!;
    expect(row.payments.map((x) => [x.id, x.kind, x.method])).toEqual([
      [credit, 'credit', 'credit'],
    ]);
    expect([row.paidVnd, row.remainingVnd]).toEqual([300_000, 0]);
  });

  it('keeps tenants apart and answers an empty list', async () => {
    expect((await get('b', '/portal/me/payments', bobToken)).status).toBe(401);
    const r = await get('b', '/portal/me/payments', carolToken);
    expect(r.status).toBe(200);
    expect(body(r)).toEqual({ items: [], nextCursor: null });
  });

  it('shows payments recorded on a profile merged into the customer', async () => {
    const x = await newCustomer(w.ta);
    const dave = await account('0901234513');
    const id = await seedPayment(w, x, 120000);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${dave.customerId}::uuid,
        merged_at = now(), version = version + 1 WHERE id = ${x}::uuid`),
    );
    const list = await payments(dave.token);
    expect(list.items.map((i) => i.id)).toEqual([id]);
  });

  it.each(['?cursor=abc', '?limit=0', '?limit=51', `?customerId=${uuid()}`])(
    'rejects the query %s with 400',
    async (query) => {
      expect((await get('a', `/portal/me/payments${query}`, bobToken)).status).toBe(400);
    },
  );

  it('is 404 without phase 2, PORTAL_UNAVAILABLE when the portal is off, 401 without cookie', async () => {
    const t = await account('0901234514');
    await setPlan(w.ta, w.plans.appOnly);
    let r = await get('a', '/portal/me/payments', t.token);
    expect([r.status, body(r).code]).toEqual([404, 'NOT_FOUND']);
    await setPlan(w.ta, w.plans.both);
    await setPortalEnabled(w.ta, false);
    r = await get('a', '/portal/me/payments', t.token);
    expect([r.status, body(r).code]).toEqual([404, 'PORTAL_UNAVAILABLE']);
    await setPortalEnabled(w.ta, true);
    expect((await get('a', '/portal/me/payments')).status).toBe(401);
  });

  it('carries the order lines so a payment shows what it was for', async () => {
    const t = await account('0901234517');
    const pkg = await seedPackageOrder(w, t.customerId, 'Chăm sóc da 5 buổi', 2_500_000);
    const product = await seedProductOrder(w, t.customerId, { price: 150_000, quantity: 2 });
    const packagePayment = await seedPayment(w, t.customerId, 1_000_000, pkg.orderId);
    const productPayment = await seedPayment(w, t.customerId, 300_000, product.orderId);
    const general = await seedPayment(w, t.customerId, 50_000);
    const list = await payments(t.token);
    expect(list.items.find((p) => p.id === packagePayment)?.orderItems).toEqual([
      { kind: 'package', name: 'Chăm sóc da 5 buổi', quantity: 1 },
    ]);
    expect(list.items.find((p) => p.id === productPayment)?.orderItems).toEqual([
      { kind: 'product', name: product.productName, quantity: 2 },
    ]);
    expect(list.items.find((p) => p.id === general)?.orderItems).toEqual([]);
  });
});

describe('GET /portal/me/treatment-history', () => {
  const crypto = () => app.get(CryptoService, { strict: false });
  const account = async (phone: string) => {
    const acc = await seedAccount(crypto(), w.ta, { phone, password: PASSWORD });
    const { token } = await seedSession(w.ta, acc.accountId);
    return { ...acc, token };
  };
  const history = async (cookie: string, query = '') => {
    const r = await get('a', `/portal/me/treatment-history${query}`, cookie);
    expect(r.status).toBe(200);
    return portalTreatmentHistorySchema.parse(body(r));
  };

  it('lists purchased packages and completed single-service appointments newest first', async () => {
    const p = await account('0901234521');
    const pkg = await seedPackageOrder(w, p.customerId, 'Trị nám 10 buổi', 9_000_000);
    const [serviceOrder] = await seedOrders(w, p.customerId, [[450_000]]);
    await seedProductOrder(w, p.customerId, { price: 500_000, quantity: 2 });
    const doneSingle = await seedAppointment(w, p.customerId, {
      startsAt: '2026-12-18T03:00:00Z',
      status: 'completed',
    });
    const donePackage = await seedAppointment(w, p.customerId, {
      startsAt: '2026-12-17T03:00:00Z',
      status: 'completed',
    });
    await seedAutoUsage(w, pkg.packageId, pkg.itemId, donePackage);
    await seedAppointment(w, p.customerId, {
      startsAt: '2026-12-16T03:00:00Z',
      status: 'cancelled',
    });
    await seedAppointment(w, p.customerId, {
      startsAt: '2026-12-22T03:00:00Z',
      status: 'confirmed',
    });
    const list = await history(p.token);
    expect(list.totalSpentVnd).toBe(10_450_000);
    expect(list.items).toHaveLength(2);
    expect(list.items.map((i) => [i.kind, i.status, i.name, i.priceVnd])).toEqual(
      expect.arrayContaining([
        ['package', 'active', 'Trị nám 10 buổi', 9_000_000],
        ['appointment', 'completed', 'Facial', null],
      ]),
    );
    const packageEntry = list.items.find((i) => i.kind === 'package')!;
    expect(packageEntry.id).toBe(pkg.orderItemId);
    expect(packageEntry.packageId).toBe(pkg.packageId);
    expect(list.items.find((i) => i.kind === 'appointment')!.packageId).toBeNull();
    expect(packageEntry.branchName).toBe('Branch One');
    expect(packageEntry.at).toBeTruthy();
    expect(list.items.some((i) => i.id === donePackage)).toBe(false);
    expect(list.items.some((i) => i.id === doneSingle)).toBe(true);
    expect(list.items.map((i) => i.id)).not.toContain(serviceOrder);
    // Newest first across both sources.
    const times = list.items.map((i) => Date.parse(i.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    for (const secret of ['Secret Staff', 'Secret cancel reason', p.customerId])
      expect(JSON.stringify(list)).not.toContain(secret);
  });

  it('shows the package status, not the order status', async () => {
    const p = await account('0901234525');
    const cancelledPackage = await seedPackageOrder(w, p.customerId, 'Gói bị hủy', 1_000_000);
    const cancelledOrder = await seedPackageOrder(w, p.customerId, 'Gói đơn hủy', 2_000_000);
    await withTenant(w.ta, async (tx) => {
      await tx.execute(sql`UPDATE customer_packages
        SET status = 'cancelled', cancel_reason = 'Secret package reason',
          version = version + 1, updated_at = now()
        WHERE id = ${cancelledPackage.packageId}`);
      await tx.execute(sql`UPDATE customer_orders
        SET status = 'cancelled', cancel_reason = 'Secret cancel reason',
          version = version + 1, updated_at = now()
        WHERE id = ${cancelledOrder.orderId}`);
    });
    const list = await history(p.token);
    expect(list.items.find((i) => i.id === cancelledPackage.orderItemId)).toMatchObject({
      status: 'cancelled',
      packageId: null,
    });
    expect(list.items.find((i) => i.id === cancelledOrder.orderItemId)?.status).toBe('active');
  });

  it('shows a completed appointment again when its automatic package usage is reversed', async () => {
    const p = await account('0901234526');
    const pkg = await seedPackageOrder(w, p.customerId, 'Gói đã hoàn tác buổi', 1_200_000);
    const appointmentId = await seedAppointment(w, p.customerId, {
      startsAt: '2026-12-18T03:00:00Z',
      status: 'completed',
    });
    const usageId = await seedAutoUsage(w, pkg.packageId, pkg.itemId, appointmentId);
    expect((await history(p.token)).items.some((i) => i.id === appointmentId)).toBe(false);
    await withTenant(w.ta, async (tx) => {
      await tx.execute(sql`INSERT INTO customer_package_usages
          (id, tenant_id, package_id, package_item_id, kind, reverses_usage_id, reason,
           actor_user_id)
        SELECT ${uuid()}, ${w.ta}, package_id, package_item_id, 'manual_reversal', id,
          'Ghi nhầm', ${w.userA}
        FROM customer_package_usages WHERE id = ${usageId}`);
    });
    const list = await history(p.token);
    expect(list.items.find((i) => i.id === appointmentId)).toMatchObject({
      kind: 'appointment',
      name: 'Facial',
      status: 'completed',
    });
  });

  it('pages the mixed history with a stable cursor and no duplicates', async () => {
    const p = await account('0901234522');
    await seedPackageOrder(w, p.customerId, 'Gói 5 buổi', 1_500_000);
    await seedOrders(w, p.customerId, [[200_000], [300_000]]);
    await seedAppointment(w, p.customerId, {
      startsAt: '2026-12-18T03:00:00Z',
      status: 'completed',
    });
    await seedAppointment(w, p.customerId, {
      startsAt: '2026-12-19T03:00:00Z',
      status: 'completed',
    });
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const list = await history(p.token, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(list.totalSpentVnd).toBe(2_000_000);
      seen.push(...list.items.map((i) => `${i.kind}:${i.id}`));
      cursor = list.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
  });

  it('includes a profile merged into the customer and rejects a bad cursor', async () => {
    const p = await account('0901234523');
    const x = await newCustomer(w.ta);
    const appointmentId = await seedAppointment(w, x, {
      startsAt: '2026-12-18T03:00:00Z',
      status: 'completed',
    });
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${p.customerId}::uuid,
        merged_at = now(), version = version + 1 WHERE id = ${x}::uuid`),
    );
    const list = await history(p.token);
    expect(list.items.map((i) => i.id)).toEqual([appointmentId]);
    expect((await get('a', '/portal/me/treatment-history?cursor=abc', p.token)).status).toBe(400);
    expect((await get('a', '/portal/me/treatment-history')).status).toBe(401);
  });

  it('keeps tenants apart and is 404 without phase 2, PORTAL_UNAVAILABLE when the portal is off', async () => {
    const t = await account('0901234524');
    expect((await get('b', '/portal/me/treatment-history', t.token)).status).toBe(401);
    await setPlan(w.ta, w.plans.appOnly);
    let r = await get('a', '/portal/me/treatment-history', t.token);
    expect([r.status, body(r).code]).toEqual([404, 'NOT_FOUND']);
    await setPlan(w.ta, w.plans.both);
    await setPortalEnabled(w.ta, false);
    r = await get('a', '/portal/me/treatment-history', t.token);
    expect([r.status, body(r).code]).toEqual([404, 'PORTAL_UNAVAILABLE']);
    await setPortalEnabled(w.ta, true);
    expect((await get('a', '/portal/me/treatment-history')).status).toBe(401);
  });
});

describe('an expired package in the portal (S31-04)', () => {
  it('has nothing left, is not live, lists no expiry row and reads expired in the history', async () => {
    const acc = await seedAccount(app.get(CryptoService, { strict: false }), w.ta, {
      phone: '0901234591',
      password: PASSWORD,
    });
    const { token } = await seedSession(w.ta, acc.accountId);
    const pkg = await seedPackageOrder(w, acc.customerId, 'Gói hết hạn', 1_000_000);
    await withTenant(w.ta, async (tx) => {
      await tx.execute(sql`INSERT INTO customer_package_usages
          (id, tenant_id, package_id, package_item_id, kind, reason, actor_user_id)
        VALUES (${uuid()}, ${w.ta}, ${pkg.packageId}, ${pkg.itemId}, 'manual_use', 'Dung tay',
          ${w.userA})`);
      await tx.execute(sql`UPDATE customer_packages SET expires_on = '2020-01-01'
        WHERE id = ${pkg.packageId}`);
      expect((await expirePackage(tx, pkg.packageId, '2020-01-02')).status).toBe('expired');
    });

    const read = async (path: string) => {
      const r = await get('a', path, token);
      expect(r.status, r.text).toBe(200);
      return body(r);
    };
    const list = portalPackageListSchema.parse(await read('/portal/me/packages'));
    expect(list.summary).toEqual({ activeCount: 0, usedSessions: 0, totalSessions: 0 });
    expect(list.items[0]).toMatchObject({
      id: pkg.packageId,
      displayStatus: 'expired',
      usedSessions: 1,
      remainingSessions: 0,
      items: [{ used: 1, remaining: 0 }],
    });
    const detail = portalPackageDetailSchema.parse(
      await read(`/portal/me/packages/${pkg.packageId}`),
    );
    expect(detail).toMatchObject({ remainingSessions: 0 });
    const sessions = portalPackageSessionListSchema.parse(
      await read(`/portal/me/packages/${pkg.packageId}/sessions`),
    );
    expect(sessions.items).toHaveLength(1);
    const history = portalTreatmentHistorySchema.parse(await read('/portal/me/treatment-history'));
    expect(history.items.find((i) => i.id === pkg.orderItemId)).toMatchObject({
      status: 'expired',
      packageId: pkg.packageId,
    });
  });
});
