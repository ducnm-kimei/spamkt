// S20-04a: GET /portal/me/orders over real HTTP + database: own orders only, lineage, keyset
// paging, phase 2 plan gate and leak scan. Synthetic data; no external service.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  PORTAL_SESSION_COOKIE,
  portalOrderListSchema,
  portalPaymentListSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { revokeSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { config, signedIn } from '../support/session-http.js';
import { seedAccount, seedSession, type SeededAccount } from './portal-account.fixture.js';
import {
  billingWorld,
  type BillingWorld,
  seedOrders,
  seedPayment,
  seedProductOrder,
  seedReversal,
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
    expect(body(r)).toEqual({ items: [], nextCursor: null, totalSpentVnd: 0 });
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
    expect(list.items[1]!.orderId).toBeNull();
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
});
