// S33-06e: GET /portal/me/balance-history over real HTTP + database: own entries only (lineage
// included), every kind and source, keyset paging, phase 2 gate and leak scan. Grants are posted and
// closed through the ledger's single writer. Synthetic data; no external service.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { PORTAL_SESSION_COOKIE, portalBalanceHistorySchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  closeGrant,
  type GrantSource,
  postGrant,
} from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import { revokeSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { config } from '../support/session-http.js';
import { seedAccount, seedSession } from './portal-account.fixture.js';
import {
  billingWorld,
  type BillingWorld,
  seedCreditPayment,
  seedGrant,
  seedOrders,
  seedPayment,
  setPlan,
} from './portal-billing.fixture.js';

type Server = Awaited<ReturnType<typeof createApp>>;
const PASSWORD = 'Correct-horse-9';
const PATH = '/portal/me/balance-history';
let w: BillingWorld;
let app: Server;
let port = 0;
let seq = 0;
let phone = 0;

const get = (host: 'a' | 'b', path: string, cookie?: string) =>
  send(port, 'GET', `${host === 'a' ? w.hostA : w.hostB}:${port}`, path, {
    headers: {
      'x-forwarded-for': `198.51.100.${(seq++ % 250) + 1}`,
      ...(cookie === undefined ? {} : { cookie: `${PORTAL_SESSION_COOKIE}=${cookie}` }),
    },
  });
const account = async (tenantId = w.ta) => {
  const crypto = app.get(CryptoService, { strict: false });
  const acc = await seedAccount(crypto, tenantId, {
    phone: `09012346${String(phone++).padStart(2, '0')}`,
    password: PASSWORD,
  });
  return { ...acc, ...(await seedSession(tenantId, acc.accountId)) };
};
const history = async (cookie: string, query = '') => {
  const r = await get('a', `${PATH}${query}`, cookie);
  expect(r.status, r.text).toBe(200);
  return portalBalanceHistorySchema.parse(JSON.parse(r.text));
};
const grant = (
  customerId: string,
  amountVnd: number,
  source: GrantSource = 'adjustment',
  expiresOn: string | null = null,
) =>
  withTenant(w.ta, async (tx) => {
    const r = await postGrant(tx, {
      kept: customerId,
      branchId: w.branchA,
      amountVnd,
      source,
      reason: 'Secret grant reason',
      expiresOn,
      orderItemId: null,
      actorUserId: w.userA,
    });
    if (!r.ok) throw new Error(`seed grant failed: ${r.code}`);
    return r.grantId;
  });
const close = (grantId: string, reason: 'expired' | 'voided') =>
  withTenant(w.ta, async (tx) => {
    const r = await closeGrant(tx, {
      grantId,
      reason,
      actorUserId: reason === 'expired' ? null : w.userA,
      ...(reason === 'voided' ? { note: 'Secret void reason' } : {}),
    });
    expect(r).toMatchObject({ status: 'closed' });
  });
const brief = (list: Awaited<ReturnType<typeof history>>) =>
  list.items.map((i) => [i.kind, i.source, i.amountVnd, i.expiresOn]);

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
});
afterAll(async () => {
  await app.close();
});

describe('GET /portal/me/balance-history', () => {
  it('lists a grant and its partial spend newest first, to that customer only', async () => {
    const p = await account();
    const other = await account();
    const foreign = await account(w.tb);
    const grantId = await grant(p.customerId, 100_000, 'adjustment', '2099-01-31');
    const [orderId] = await seedOrders(w, p.customerId, [[40_000]]);
    await seedCreditPayment(w, p.customerId, 40_000, orderId!);

    const res = await get('a', PATH, p.token);
    expect(res.status, res.text).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    const list = portalBalanceHistorySchema.parse(JSON.parse(res.text));
    expect(brief(list)).toEqual([
      ['spend', 'adjustment', 40_000, '2099-01-31'],
      ['grant', 'adjustment', 100_000, '2099-01-31'],
    ]);
    expect(list.items.map((i) => [i.branchName, i.orderCancelled])).toEqual([
      ['Branch One', false],
      ['Branch One', false],
    ]);
    for (const secret of ['Secret', 'grantId', orderId!, w.userA, p.customerId])
      expect(res.text, secret).not.toContain(secret);
    // A grant entry is that ledger row, so its id is the grant's; the spend never points back to it.
    expect(list.items[1]!.id).toBe(grantId);
    expect(JSON.stringify(list.items[0])).not.toContain(grantId);

    expect((await history(other.token)).items).toEqual([]);
    const elsewhere = await get('b', PATH, foreign.token);
    expect(JSON.parse(elsewhere.text)).toEqual({ items: [], nextCursor: null });
    expect((await get('b', PATH, p.token)).status).toBe(401);
  });

  it('has no source for spent cash credit and no entry for money collected', async () => {
    const p = await account();
    const [orderId] = await seedOrders(w, p.customerId, [[30_000]]);
    await seedPayment(w, p.customerId, 50_000);
    expect((await history(p.token)).items).toEqual([]);
    await seedCreditPayment(w, p.customerId, 30_000, orderId!);
    expect(brief(await history(p.token))).toEqual([['spend', null, 30_000, null]]);
  });

  it('shows what was left when a grant expired or was voided', async () => {
    const p = await account();
    const expired = await seedGrant(w, p.customerId, 70_000, '2020-01-01');
    await close(expired, 'expired');
    await close(await grant(p.customerId, 20_000, 'session_conversion'), 'voided');
    await close(await grant(p.customerId, 10_000), 'voided');
    const list = await history(p.token);
    expect(brief(list).filter(([kind]) => kind !== 'grant')).toEqual([
      ['voided', 'adjustment', 10_000, null],
      ['voided', 'session_conversion', 20_000, null],
      ['expired', 'adjustment', 70_000, '2020-01-01'],
    ]);
  });

  it('marks a spend on a cancelled order', async () => {
    const p = await account();
    await grant(p.customerId, 60_000);
    const [orderId] = await seedOrders(w, p.customerId, [[60_000]]);
    await seedCreditPayment(w, p.customerId, 60_000, orderId!);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE customer_orders SET status = 'cancelled',
        cancel_reason = 'Secret cancel reason', version = version + 1, updated_at = now()
        WHERE id = ${orderId!}::uuid`),
    );
    expect((await history(p.token)).items.map((i) => [i.kind, i.orderCancelled])).toEqual([
      ['spend', true],
      ['grant', false],
    ]);
  });

  it('pages one by one over both profiles of a merged customer without repeats or gaps', async () => {
    const p = await account();
    const merged = uuid();
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${merged}::uuid, ${w.ta}::uuid, 'manual', 'Profile X')`),
    );
    await grant(merged, 1_000);
    await grant(p.customerId, 2_000);
    await grant(p.customerId, 3_000);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${p.customerId}::uuid,
        merged_at = now(), version = version + 1 WHERE id = ${merged}::uuid`),
    );
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const one = await history(p.token, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...one.items.map((i) => i.amountVnd));
      cursor = one.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual([3_000, 2_000, 1_000]);
  });

  it.each([`?customerId=${uuid()}`, '?tab=product', '?cursor=abc', '?limit=0', '?limit=51'])(
    'rejects the query %s with 400',
    async (query) => {
      const p = await account();
      expect((await get('a', `${PATH}${query}`, p.token)).status).toBe(400);
    },
  );

  it('is 401 without a live session and 404 without phase 2', async () => {
    const p = await account();
    expect((await get('a', PATH)).status).toBe(401);
    await setPlan(w.ta, w.plans.appOnly);
    expect((await get('a', PATH, p.token)).status).toBe(404);
    await setPlan(w.ta, w.plans.both);
    await withTenant(w.ta, (tx) => revokeSession(tx, p.sessionId, 'logout'));
    expect((await get('a', PATH, p.token)).status).toBe(401);
  });
});
