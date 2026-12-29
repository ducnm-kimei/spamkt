// S25-05a: GET /orders (recent orders of one branch) over real HTTP, spa_app under RLS, permissions
// and customer scope reloaded per call (CLAUDE.md invariants 1, 2, 7). Owner 200 with no phone key,
// missing customer.view 403, scope-limited sale, another tenant's branch empty, bad query 400. The
// last test removes customer.view from the sale role. No external service.
import {
  API_ERROR_CODES,
  branchOrderListSchema,
  customerOrderSchema,
  maskPhonesInText,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
let serviceId: string;
const orderIds: Record<'kSale' | 'kC', string> = { kSale: '', kC: '' };

const listOrders = (key: Key, query: string) => request(w, key, 'GET', `/orders${query}`);
const page = async (key: Key, query: string) => {
  const reply = await listOrders(key, query);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return branchOrderListSchema.parse(json(reply.text));
};
const place = async (customerId: string) => {
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/orders`, {
    branchId: w.B,
    items: [{ kind: 'service', serviceId, unitPriceVnd: 100_000 }],
  });
  expect(reply.status, reply.text).toBe(201);
  return customerOrderSchema.parse(json(reply.text)).id;
};

beforeAll(async () => {
  w = await buildProfileWorld('branch-orders');
  serviceId = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, 'Treatment', 30, 0)`),
  );
  orderIds.kSale = await place(w.k.kSale);
  orderIds.kC = await place(w.k.kC);
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('GET /orders', () => {
  it('owner lists the branch orders newest first with the customer id and no phone', async () => {
    const result = await page('owner', `?branchId=${w.B}`);
    expect(result.items.map((item) => item.id)).toEqual([orderIds.kC, orderIds.kSale]);
    expect(result.items.map((item) => item.customerId)).toEqual([w.k.kC, w.k.kSale]);
    expect(result.nextCursor).toBeNull();
    for (const item of result.items) {
      expect(Object.keys(item)).not.toContain('phone');
      expect(JSON.stringify(item)).not.toContain('0987654321');
    }
  });

  it('pages with the cursor and filters by creating employee and day', async () => {
    const first = await page('owner', `?branchId=${w.B}&limit=1`);
    expect(first.items.map((item) => item.id)).toEqual([orderIds.kC]);
    expect(first.nextCursor).not.toBeNull();
    const second = await page(
      'owner',
      `?branchId=${w.B}&limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`,
    );
    expect(second.items.map((item) => item.id)).toEqual([orderIds.kSale]);
    expect(second.nextCursor).toBeNull();

    const ownerId = w.actors.owner.userId;
    expect((await page('owner', `?branchId=${w.B}&createdBy=${ownerId}`)).items).toHaveLength(2);
    const nobody = uuidv7();
    expect((await page('owner', `?branchId=${w.B}&createdBy=${nobody}`)).items).toEqual([]);
    expect((await page('owner', `?branchId=${w.B}&from=2000-01-01&to=2000-01-02`)).items).toEqual(
      [],
    );
    expect((await page('owner', `?branchId=${w.B}&from=2000-01-01`)).items).toHaveLength(2);
  });

  it('denies a role without customer.view with 403', async () => {
    expect(codeOf(await listOrders('chatOnly', `?branchId=${w.B}`))).toBe('403 PERMISSION_DENIED');
  });

  it('shows saleB only the orders of the customers in the sale scope, name masked', async () => {
    const result = await page('saleB', `?branchId=${w.B}`);
    expect(result.items.map((item) => item.id)).toEqual([orderIds.kSale]);
    expect(result.items[0]!.customerId).toBe(w.k.kSale);
    expect(JSON.stringify(result)).not.toContain('0987654321');
  });

  it('names by alias, else code and name, with the code unmasked (S35-01e)', async () => {
    const setNames = (customerId: string, nickname: string | null, code: string | null) =>
      withTenant(w.ta, (tx) =>
        tx.execute(sql`UPDATE customers SET nickname = ${nickname}, customer_code = ${code}
          WHERE id = ${customerId}`),
      );
    const names = async (key: Key) =>
      Object.fromEntries(
        (await page(key, `?branchId=${w.B}`)).items.map((i) => [i.customerId, i.customerName]),
      );
    const masked = maskPhonesInText('0987654321');
    const assign = () =>
      withTenant(w.ta, (tx) =>
        tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
          VALUES (${w.ta}, ${w.k.kSale}, ${w.actors.saleB.userId}, 'sale')`),
      );
    try {
      await setNames(w.k.kC, null, 'KH-C01');
      await setNames(w.k.kSale, null, 'KH-S01');
      expect(await names('owner')).toEqual({
        [w.k.kC]: 'KH-C01 - Khach C',
        [w.k.kSale]: `KH-S01 - ${masked}`,
      });
      // kC is outside the sale scope: neither its row nor its code is sent.
      const scoped = await listOrders('saleB', `?branchId=${w.B}`);
      expect(scoped.text).not.toContain('KH-C01');
      expect(await names('saleB')).toEqual({ [w.k.kSale]: `KH-S01 - ${masked}` });
      await setNames(w.k.kC, 'Chi C', 'KH-C01');
      expect((await names('owner'))[w.k.kC]).toBe('Chi C');
      await withTenant(w.ta, (tx) =>
        tx.execute(sql`DELETE FROM customer_assignees
          WHERE customer_id = ${w.k.kSale} AND user_id = ${w.actors.saleB.userId}`),
      );
      try {
        expect(await names('saleB')).toEqual({});
      } finally {
        await assign();
      }
    } finally {
      await setNames(w.k.kC, null, null);
      await setNames(w.k.kSale, null, null);
    }
  });

  it("answers an empty page for another tenant's branch", async () => {
    expect(await page('ownerT2', `?branchId=${w.B}`)).toEqual({ items: [], nextCursor: null });
  });

  it.each([
    ['no branchId', ''],
    ['bad branchId', '?branchId=nope'],
    ['impossible day', `?branchId=${'{B}'}&from=2026-02-31`],
    ['year zero', `?branchId=${'{B}'}&from=0000-01-01`],
    ['from after to', `?branchId=${'{B}'}&from=2026-12-02&to=2026-12-01`],
    ['limit above the maximum', `?branchId=${'{B}'}&limit=51`],
    ['malformed cursor', `?branchId=${'{B}'}&cursor=not-a-cursor`],
    ['unknown key', `?branchId=${'{B}'}&phone=0900000000`],
  ])('answers 400 for %s', async (_name, template) => {
    const reply = await listOrders('owner', template.replace('{B}', w.B));
    expect(codeOf(reply)).toBe(`400 ${API_ERROR_CODES.BAD_REQUEST}`);
  });

  it('denies saleB after customer.view is deleted from the sale role (last)', async () => {
    await page('saleB', `?branchId=${w.B}`);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions
        WHERE tenant_id = ${w.ta} AND permission_key = 'customer.view'
          AND role_id = (
            SELECT role_id FROM user_branch_roles
            WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.saleB.userId}
          )`),
    );
    expect(codeOf(await listOrders('saleB', `?branchId=${w.B}`))).toBe('403 PERMISSION_DENIED');
  });
});
