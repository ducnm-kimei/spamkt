// S19-01a: real spa_app and RLS on customer_orders, customer_order_items and customer_payments.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { onFreshConnection, onGatewayConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const TABLES = ['customer_orders', 'customer_order_items', 'customer_payments'] as const;

/** A tenant with one branch, user, customer and service, plus one order, item and payment. */
async function world() {
  const tenantId = await createTestTenant(`Billing ${uuidv7()}`);
  const [branchId, userId, customerId, serviceId, orderId, itemId, paymentId, productId] =
    Array.from({ length: 8 }, () => uuidv7()) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${tenantId}, ${`Branch ${branchId}`})`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Sale', ${`${userId}@example.test`}, 'active')`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${tenantId}, 'manual')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes,
      resource_kind) VALUES (${serviceId}, ${tenantId}, 'Service', 30, 15, 'room')`);
    await tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
      VALUES (${productId}, ${tenantId}, ${`SP-${productId}`}, 'Retail', 'retail', 'cai', ${userId})`);
    await tx.execute(sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
      VALUES (${orderId}, ${tenantId}, ${customerId}, ${branchId}, ${userId})`);
    await tx.execute(sql`INSERT INTO customer_order_items
      (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
      VALUES (${itemId}, ${tenantId}, ${orderId}, 'service', ${serviceId}, 300000)`);
    await tx.execute(sql`INSERT INTO customer_payments
      (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind, actor_user_id)
      VALUES (${paymentId}, ${tenantId}, ${customerId}, ${orderId}, ${branchId}, 100000, 'cash',
        'payment', ${userId})`);
  });
  return {
    tenantId,
    branchId,
    userId,
    customerId,
    serviceId,
    orderId,
    itemId,
    paymentId,
    productId,
  };
}
type World = Awaited<ReturnType<typeof world>>;
const exec = (w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute(query)).rows);

describe('S19-01a customer orders and payments', () => {
  it('lets spa_app insert the three records and update the order state columns', async () => {
    const w = await world();
    expect(
      await exec(
        w,
        sql`UPDATE customer_orders SET status = 'cancelled', cancel_reason = 'Synthetic reason',
          version = version + 1, updated_at = now() WHERE id = ${w.orderId}
          RETURNING status, version`,
      ),
    ).toEqual([{ status: 'cancelled', version: 2 }]);
  });

  it('lets spa_app insert a product line and keeps its quantity and cost immutable (S25-02a)', async () => {
    const w = await world();
    expect(
      await exec(
        w,
        sql`INSERT INTO customer_order_items
          (id, tenant_id, order_id, kind, product_id, unit_price_vnd, quantity, cost_total_vnd)
          VALUES (${uuidv7()}, ${w.tenantId}, ${w.orderId}, 'product', ${w.productId}, 1500, 3, 4500)
          RETURNING quantity, cost_total_vnd::int AS cost`,
      ),
    ).toEqual([{ quantity: 3, cost: 4500 }]);
    for (const update of [
      sql`UPDATE customer_order_items SET quantity = 1`,
      sql`UPDATE customer_order_items SET cost_total_vnd = 0`,
    ]) {
      expect(await sqlState(exec(w, update))).toBe('42501');
    }
  });

  it.each<[string, (w: World) => SQL]>([
    ['UPDATE branch_id', (w) => sql`UPDATE customer_orders SET branch_id = ${w.branchId}`],
    ['UPDATE customer_id', (w) => sql`UPDATE customer_orders SET customer_id = ${w.customerId}`],
    [
      'INSERT naming status',
      (
        w,
      ) => sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by, status)
        VALUES (${uuidv7()}, ${w.tenantId}, ${w.customerId}, ${w.branchId}, ${w.userId}, 'active')`,
    ],
    [
      'INSERT naming order created_at',
      (w) => sql`INSERT INTO customer_orders
        (id, tenant_id, customer_id, branch_id, created_by, created_at)
        VALUES (${uuidv7()}, ${w.tenantId}, ${w.customerId}, ${w.branchId}, ${w.userId}, now())`,
    ],
    [
      'INSERT naming item created_at',
      (w) => sql`INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, service_id, unit_price_vnd, created_at)
        VALUES (${uuidv7()}, ${w.tenantId}, ${w.orderId}, 'service', ${w.serviceId}, 1, now())`,
    ],
    [
      'INSERT naming payment created_at',
      (w) => sql`INSERT INTO customer_payments
        (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, actor_user_id, created_at)
        VALUES (${uuidv7()}, ${w.tenantId}, ${w.customerId}, ${w.branchId}, 1, 'cash', 'payment',
          ${w.userId}, now())`,
    ],
    ['DELETE orders', () => sql`DELETE FROM customer_orders`],
    ['UPDATE items', () => sql`UPDATE customer_order_items SET unit_price_vnd = 1`],
    ['DELETE items', () => sql`DELETE FROM customer_order_items`],
    ['UPDATE payments', () => sql`UPDATE customer_payments SET amount_vnd = 1`],
    ['DELETE payments', () => sql`DELETE FROM customer_payments`],
  ])('refuses %s', async (_name, query) => {
    const w = await world();
    expect(await sqlState(exec(w, query(w)))).toBe('42501');
  });

  it.each<[string, (other: World) => SQL]>([
    [
      'order',
      (o) => sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
        VALUES (${uuidv7()}, ${o.tenantId}, ${o.customerId}, ${o.branchId}, ${o.userId})`,
    ],
    [
      'item',
      (o) => sql`INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
        VALUES (${uuidv7()}, ${o.tenantId}, ${o.orderId}, 'service', ${o.serviceId}, 1)`,
    ],
    [
      'payment',
      (o) => sql`INSERT INTO customer_payments
        (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, actor_user_id)
        VALUES (${uuidv7()}, ${o.tenantId}, ${o.customerId}, ${o.branchId}, 1, 'cash', 'payment',
          ${o.userId})`,
    ],
  ])("refuses an %s carrying another tenant's id", async (_name, query) => {
    const [a, b] = [await world(), await world()];
    expect(await sqlState(exec(a, query(b)))).toBe('42501');
  });

  it.each(TABLES)('gives spa_platform and spa_gateway no read of %s', async (table) => {
    const w = await world();
    const read = sql`SELECT * FROM ${sql.identifier(table)}`;
    expect(await sqlState(withPlatformTenant(w.tenantId, (tx) => tx.execute(read)))).toBe('42501');
    // The PUBLIC policy reads app.tenant_id while planning (42704 when unset): set it to reach the ACL.
    const gatewayRead = onGatewayConnection(async (query) => {
      await query('BEGIN');
      try {
        await query("SELECT set_config('app.tenant_id', $1, true)", [w.tenantId]);
        return await query(`SELECT * FROM ${table}`);
      } finally {
        await query('ROLLBACK');
      }
    });
    expect(await sqlState(gatewayRead)).toBe('42501');
  });

  it.each(TABLES)('isolates %s by tenant and refuses a read without a tenant', async (table) => {
    const a = await world();
    const bare = await createTestTenant(`Billing empty ${uuidv7()}`);
    const read = sql`SELECT tenant_id FROM ${sql.identifier(table)}`;
    expect(await exec(a, read)).toEqual([{ tenant_id: a.tenantId }]);
    expect(await withTenant(bare, async (tx) => (await tx.execute(read)).rows)).toEqual([]);
    expect(['42704', '22P02']).toContain(
      await sqlState(onFreshConnection((query) => query(`SELECT * FROM ${table}`))),
    );
  });
});

/** One ledger row of the world's customer; every override names a column of customer_payments. */
function ledger(
  w: World,
  row: {
    id?: string;
    customerId?: string;
    orderId?: string;
    method: string;
    kind: string;
    reversesPaymentId?: string;
    reason?: string;
    grantSource?: string;
    grantId?: string;
    closeReason?: string;
    actorUserId?: string | null;
  },
): SQL {
  return sql`INSERT INTO customer_payments (id, tenant_id, customer_id, order_id, branch_id,
      amount_vnd, method, kind, reverses_payment_id, reason, grant_source, grant_id, close_reason,
      actor_user_id)
    VALUES (${row.id ?? uuidv7()}, ${w.tenantId}, ${row.customerId ?? w.customerId},
      ${row.orderId ?? null}, ${w.branchId}, 1000, ${row.method}, ${row.kind},
      ${row.reversesPaymentId ?? null}, ${row.reason ?? null}, ${row.grantSource ?? null},
      ${row.grantId ?? null}, ${row.closeReason ?? null},
      ${row.actorUserId === undefined ? w.userId : row.actorUserId})
    RETURNING kind`;
}
const grant = (w: World, id: string, customerId = w.customerId) =>
  ledger(w, {
    id,
    customerId,
    method: 'grant',
    kind: 'grant',
    reason: 'Synthetic grant',
    grantSource: 'adjustment',
  });
const spend = (w: World, grantId: string, orderId = w.orderId, customerId = w.customerId) =>
  ledger(w, { customerId, orderId, method: 'credit', kind: 'credit', grantId });
const close = (w: World, grantId: string, customerId = w.customerId) =>
  ledger(w, {
    customerId,
    method: 'grant',
    kind: 'grant_close',
    grantId,
    closeReason: 'expired',
    actorUserId: null,
  });

async function secondCustomer(w: World): Promise<string> {
  const id = uuidv7();
  await exec(
    w,
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${w.tenantId}, 'manual')`,
  );
  return id;
}
const mergeIntoFirst = (w: World, customerId: string) =>
  exec(
    w,
    sql`UPDATE customers SET merged_into_id = ${w.customerId}, merged_at = now()
      WHERE id = ${customerId}`,
  );

describe('S32-01 grant ledger rows', () => {
  it('lets spa_app grant balance, spend it and let the system expire it', async () => {
    const w = await world();
    const grantId = uuidv7();
    expect(await exec(w, grant(w, grantId))).toEqual([{ kind: 'grant' }]);
    expect(await exec(w, spend(w, grantId))).toEqual([{ kind: 'credit' }]);
    expect(await exec(w, close(w, grantId))).toEqual([{ kind: 'grant_close' }]);
  });

  it("spends and closes a merged customer's grant for the surviving customer", async () => {
    const w = await world();
    const [merged, grantId] = [await secondCustomer(w), uuidv7()];
    await exec(w, grant(w, grantId, merged));
    await mergeIntoFirst(w, merged);
    expect(await exec(w, spend(w, grantId))).toEqual([{ kind: 'credit' }]);
    expect(await exec(w, close(w, grantId))).toEqual([{ kind: 'grant_close' }]);
  });

  it("spends the survivor's grant on an order made for the merged customer", async () => {
    const w = await world();
    const [merged, orderId, grantId] = [await secondCustomer(w), uuidv7(), uuidv7()];
    await exec(w, grant(w, grantId));
    await exec(
      w,
      sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
        VALUES (${orderId}, ${w.tenantId}, ${merged}, ${w.branchId}, ${w.userId})`,
    );
    await mergeIntoFirst(w, merged);
    expect(await exec(w, spend(w, grantId, orderId, merged))).toEqual([{ kind: 'credit' }]);
  });

  it("refuses to spend or close another customer's grant", async () => {
    const w = await world();
    const [other, grantId] = [await secondCustomer(w), uuidv7()];
    await exec(w, grant(w, grantId, other));
    expect(await sqlState(exec(w, spend(w, grantId)))).toBe('23514');
    expect(await sqlState(exec(w, close(w, grantId)))).toBe('23514');
  });

  it("refuses another tenant's grant", async () => {
    const [a, b] = [await world(), await world()];
    const grantId = uuidv7();
    await exec(b, grant(b, grantId));
    expect(await sqlState(exec(a, spend(a, grantId)))).toBe('23503');
  });

  it('refuses to reverse a grant', async () => {
    const w = await world();
    const grantId = uuidv7();
    await exec(w, grant(w, grantId));
    const reversal = ledger(w, {
      method: 'cash',
      kind: 'reversal',
      reversesPaymentId: grantId,
      reason: 'Synthetic reversal',
    });
    expect(await sqlState(exec(w, reversal))).toBe('23514');
  });

  it('closes a grant only once', async () => {
    const w = await world();
    const grantId = uuidv7();
    await exec(w, grant(w, grantId));
    await exec(w, close(w, grantId));
    expect(await sqlState(exec(w, close(w, grantId)))).toBe('23505');
  });
});
