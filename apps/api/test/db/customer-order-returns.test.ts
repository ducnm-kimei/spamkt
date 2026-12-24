// S33-02a: real spa_app and RLS on customer_order_returns (migration 0138), and the quantity guard under
// two concurrent transactions. Every CHECK, FK and guard refusal is in customer-order-returns.test.sql.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { errorSqlState, onGatewayConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

/** A tenant with an active order of one product line (bought: 3) and a 500000 product_return grant. */
async function world() {
  const tenantId = await createTestTenant(`Returns ${uuidv7()}`);
  const [branchId, userId, customerId, productId, orderId, itemId, grantId] = Array.from(
    { length: 7 },
    () => uuidv7(),
  ) as [string, string, string, string, string, string, string];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${tenantId}, ${`Branch ${branchId}`})`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Sale', ${`${userId}@example.test`}, 'active')`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${tenantId}, 'manual')`);
    await tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
      VALUES (${productId}, ${tenantId}, ${`SP-${productId}`}, 'Retail', 'retail', 'cai', ${userId})`);
    await tx.execute(sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
      VALUES (${orderId}, ${tenantId}, ${customerId}, ${branchId}, ${userId})`);
    await tx.execute(sql`INSERT INTO customer_order_items
      (id, tenant_id, order_id, kind, product_id, unit_price_vnd, quantity)
      VALUES (${itemId}, ${tenantId}, ${orderId}, 'product', ${productId}, 250000, 3)`);
    await tx.execute(sql`INSERT INTO customer_payments
      (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, reason, grant_source, actor_user_id)
      VALUES (${grantId}, ${tenantId}, ${customerId}, ${branchId}, 500000, 'grant', 'grant', 'Return',
        'product_return', ${userId})`);
  });
  return { tenantId, branchId, userId, itemId, grantId };
}
type World = Awaited<ReturnType<typeof world>>;
const exec = (w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute(query)).rows);

/** Returns `quantity` of the product line; worth 500000 when a grant is named, else nothing. */
const insertReturn = (w: World, quantity: number, grantId: string | null = null) =>
  sql`INSERT INTO customer_order_returns (id, tenant_id, branch_id, order_item_id, quantity, value_vnd,
      handling, grant_id, reason, idempotency_key, request_hash, line_no, actor_user_id)
    VALUES (${uuidv7()}, ${w.tenantId}, ${w.branchId}, ${w.itemId}, ${quantity},
      ${grantId === null ? 0 : 500000}, 'restock', ${grantId}, 'Synthetic reason', ${uuidv7()}, 'hash', 1,
      ${w.userId})`;

describe('S33-02a customer order returns', () => {
  it('lets spa_app record a return and read it back', async () => {
    const w = await world();
    await exec(w, insertReturn(w, 2, w.grantId));
    expect(
      await exec(
        w,
        sql`SELECT order_item_id, quantity, value_vnd::int AS value, handling, grant_id,
            created_at IS NOT NULL AS stamped
          FROM customer_order_returns`,
      ),
    ).toEqual([
      {
        order_item_id: w.itemId,
        quantity: 2,
        value: 500000,
        handling: 'restock',
        grant_id: w.grantId,
        stamped: true,
      },
    ]);
  });

  it.each<[string, (w: World) => SQL]>([
    ['UPDATE', () => sql`UPDATE customer_order_returns SET quantity = 1`],
    ['DELETE', () => sql`DELETE FROM customer_order_returns`],
    ['TRUNCATE', () => sql`TRUNCATE customer_order_returns`],
    [
      'INSERT naming created_at',
      (
        w,
      ) => sql`INSERT INTO customer_order_returns (id, tenant_id, branch_id, order_item_id, quantity,
          value_vnd, handling, reason, idempotency_key, request_hash, line_no, actor_user_id, created_at)
        VALUES (${uuidv7()}, ${w.tenantId}, ${w.branchId}, ${w.itemId}, 1, 0, 'restock', 'why',
          ${uuidv7()}, 'hash', 1, ${w.userId}, now())`,
    ],
  ])('refuses %s', async (_name, query) => {
    const w = await world();
    await exec(w, insertReturn(w, 1));
    expect(await sqlState(exec(w, query(w)))).toBe('42501');
  });

  it('isolates returns by tenant and gives the other roles nothing', async () => {
    const [a, b] = [await world(), await world()];
    await exec(a, insertReturn(a, 1));
    const read = sql`SELECT * FROM customer_order_returns`;
    expect(await exec(a, read)).toHaveLength(1);
    expect(await exec(b, read)).toEqual([]);
    expect(await sqlState(exec(b, insertReturn(a, 1)))).toBe('42501');
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(read)))).toBe('42501');
    const gatewayRead = onGatewayConnection(async (query) => {
      await query('BEGIN');
      try {
        await query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
        return await query('SELECT * FROM customer_order_returns');
      } finally {
        await query('ROLLBACK');
      }
    });
    expect(await sqlState(gatewayRead)).toBe('42501');
  });

  it('lets only one of two concurrent returns through when both would exceed the purchase', async () => {
    const w = await world();
    const outcomes = await Promise.all(
      [1, 2].map(() =>
        exec(w, insertReturn(w, 2)).then(
          () => 'accepted',
          (error: unknown) => errorSqlState(error),
        ),
      ),
    );
    expect(outcomes.sort()).toEqual(['23514', 'accepted']);
    expect(
      await exec(w, sql`SELECT sum(quantity)::int AS returned FROM customer_order_returns`),
    ).toEqual([{ returned: 2 }]);
  });
});
