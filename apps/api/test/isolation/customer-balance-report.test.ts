// S32-08d (CLAUDE.md invariants 1, 2, 11): tenant B sees nothing of tenant A's grant balance or debt
// reports; branch staff see only their branch; own scope sees zeros; no report.view is 403. The
// data is written over real HTTP under RLS, except one backdated debt order.
import {
  type CustomerBalanceReport,
  customerBalanceReportSchema,
  customerDebtReportSchema,
  customerOrderSchema,
  voucherSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { todayPlus } from '../customer/customer-balance-fixture.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
  request,
} from '../customer/customer-profile-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { json } from '../support/session-http.js';

const M = 1_000_000;
const DEBT = 2 * M;

let w: ProfileWorld;

type Numbers = Omit<CustomerBalanceReport, 'from' | 'to' | 'timeZone' | 'byBranch'>;
/** The six numbers, the ones not named being zero. */
const numbers = (n: Partial<Numbers> = {}): Numbers => ({
  openingVnd: 0,
  issuedVnd: 0,
  spentVnd: 0,
  expiredVnd: 0,
  voidedVnd: 0,
  closingVnd: 0,
  ...n,
});

const post = async (path: string, body: unknown) => {
  const reply = await request(w, 'owner', 'POST', path, body);
  expect(reply.status, reply.text).toBe(201);
  return json(reply.text);
};

const today = () => todayPlus({ tenantId: w.ta }, 0);

/** Today's balance report as `key`, with the raw text for the leak checks. */
const balance = async (key: Key, query = '') => {
  const day = await today();
  const reply = await request(
    w,
    key,
    'GET',
    `/reports/customer-balance?from=${day}&to=${day}${query}`,
  );
  expect(reply.status, reply.text).toBe(200);
  return { text: reply.text, report: customerBalanceReportSchema.parse(json(reply.text)) };
};

const debt = async (key: Key, query = '') => {
  const reply = await request(w, key, 'GET', `/reports/customer-debt${query}`);
  expect(reply.status, reply.text).toBe(200);
  return customerDebtReportSchema.parse(json(reply.text));
};

beforeAll(async () => {
  w = await buildProfileWorld('balance-iso');
  const owner = w.actors.owner.userId;
  const serviceId = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, ${`Balance iso service ${serviceId}`}, 30, 0)`),
  );
  const voucher = voucherSchema.parse(
    await post('/vouchers', {
      name: `Voucher iso ${uuidv7()}`,
      faceValueVnd: 10 * M,
      salePriceVnd: 7 * M,
      validDays: 30,
    }),
  );
  const orders = `/customers/${w.k.kB}/orders`;
  const payments = `/customers/${w.k.kB}/payments`;
  const sold = customerOrderSchema.parse(
    await post(orders, {
      branchId: w.B,
      items: [{ kind: 'voucher', voucherId: voucher.id, unitPriceVnd: 7 * M }],
    }),
  );
  await post(payments, { branchId: w.B, amountVnd: 7 * M, method: 'cash', orderId: sold.id });
  const used = customerOrderSchema.parse(
    await post(orders, {
      branchId: w.C,
      items: [{ kind: 'service', serviceId, unitPriceVnd: 4 * M }],
    }),
  );
  await post(payments, { branchId: w.C, amountVnd: 4 * M, method: 'credit', orderId: used.id });
  // An unpaid order from two days ago, so tenant A has a debt both now and as of yesterday.
  const oldOrder = uuidv7();
  await asOwnerTenant(w.ta, async (client) => {
    await client.query(
      `INSERT INTO customer_orders
        (id, tenant_id, customer_id, branch_id, status, version, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'active', 1, $5, now() - interval '2 days',
         now() - interval '2 days')`,
      [oldOrder, w.ta, w.k.kC, w.B, owner],
    );
    await client.query(
      `INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, service_id, unit_price_vnd, created_at)
       VALUES ($1, $2, $3, 'service', $4, $5, now() - interval '2 days')`,
      [uuidv7(), w.ta, oldOrder, serviceId, DEBT],
    );
  });
}, 120_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('grant balance and debt report isolation', () => {
  it('tenant B reads zeros, no branch row and no branch id of tenant A', async () => {
    const { text, report } = await balance('ownerT2');
    expect(report).toMatchObject({ ...numbers(), byBranch: [] });
    expect(text).not.toContain(w.B);
    expect(text).not.toContain(w.C);
  });

  it('tenant B filtering by a branch of tenant A still reads zeros', async () => {
    const { report } = await balance('ownerT2', `&branchIds=${w.B}`);
    expect(report).toMatchObject({ ...numbers(), byBranch: [] });
  });

  it('tenant B has no debtor, now or as of yesterday, while tenant A has one', async () => {
    const yesterday = await todayPlus({ tenantId: w.ta }, -1);
    const empty = { items: [], nextCursor: null, count: 0, totalDebtVnd: 0 };
    for (const query of ['', `?asOf=${yesterday}`]) {
      expect((await debt('owner', query)).totalDebtVnd).toBe(DEBT);
      expect(await debt('ownerT2', query)).toEqual(empty);
    }
  });

  it('the owner reads the sale at branch B and the spend at branch C', async () => {
    const { report } = await balance('owner');
    const brand = numbers({ issuedVnd: 10 * M, spentVnd: 4 * M, closingVnd: 6 * M });
    expect(report).toMatchObject(brand);
    expect(report.byBranch).toEqual([
      {
        branchId: w.B,
        branchName: 'Branch B',
        ...numbers({ issuedVnd: 10 * M, closingVnd: 6 * M }),
      },
      { branchId: w.C, branchName: 'Branch C', ...numbers({ spentVnd: 4 * M }) },
    ]);
  });

  it('the manager of branch B reads only branch B', async () => {
    const { text, report } = await balance('mgrB');
    const own = numbers({ issuedVnd: 10 * M, closingVnd: 6 * M });
    expect(report).toMatchObject({
      ...own,
      byBranch: [{ branchId: w.B, branchName: 'Branch B', ...own }],
    });
    expect(text).not.toContain(w.C);
  });

  it('the manager of branch B filtering by branch C reads zeros', async () => {
    const { report } = await balance('mgrB', `&branchIds=${w.C}`);
    expect(report).toMatchObject({ ...numbers(), byBranch: [] });
  });

  it('an own scope reads zeros', async () => {
    const { report } = await balance('saleB');
    expect(report).toMatchObject({ ...numbers(), byBranch: [] });
  });

  it('a user without report.view is refused', async () => {
    const reply = await request(w, 'chatOnly', 'GET', '/reports/customer-balance');
    expect(reply.status, reply.text).toBe(403);
    expect(json(reply.text).code).toBe('PERMISSION_DENIED');
  });

  // Last: it removes the permission for the rest of the file.
  it('the manager is refused right after report.view is revoked', async () => {
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE permission_key = 'report.view'
        AND role_id IN (SELECT role_id FROM user_branch_roles
          WHERE user_id = ${w.actors.mgrB.userId})`),
    );
    const reply = await request(w, 'mgrB', 'GET', '/reports/customer-balance');
    expect(reply.status, reply.text).toBe(403);
    expect(json(reply.text).code).toBe('PERMISSION_DENIED');
  });
});
