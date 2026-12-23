// S32-04 P1: real spa_app and RLS on vouchers and the voucher line of customer_order_items
// (migration 0131).
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { onGatewayConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

/** A tenant with a user, a branch, a customer, an order and one active voucher. */
async function world() {
  const tenantId = await createTestTenant(`Vouchers ${uuidv7()}`);
  const [userId, branchId, customerId, orderId, voucherId] = Array.from({ length: 5 }, () =>
    uuidv7(),
  ) as [string, string, string, string, string];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Manager', ${`${userId}@example.test`}, 'active')`);
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${tenantId}, ${`Branch ${branchId}`})`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${tenantId}, 'manual')`);
    await tx.execute(sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
      VALUES (${orderId}, ${tenantId}, ${customerId}, ${branchId}, ${userId})`);
    await tx.execute(sql`INSERT INTO vouchers
      (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days, sort_order, created_by, updated_by)
      VALUES (${voucherId}, ${tenantId}, 'Voucher', 10000000, 7000000, 365, 1, ${userId}, ${userId})`);
  });
  return { tenantId, userId, orderId, voucherId };
}
type World = Awaited<ReturnType<typeof world>>;
const exec = (w: World, query: SQL) =>
  withTenant(w.tenantId, async (tx) => (await tx.execute(query)).rows);

const insertVoucher = (
  w: World,
  name: string,
  face = 1000,
  price = 900,
  days: number | null = null,
) =>
  sql`INSERT INTO vouchers (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days, created_by, updated_by)
    VALUES (${uuidv7()}, ${w.tenantId}, ${name}, ${face}, ${price}, ${days}, ${w.userId}, ${w.userId})`;

const insertLine = (
  w: World,
  line: { quantity?: number; price?: number; name?: string | null; days?: number | null },
) => sql`INSERT INTO customer_order_items
  (id, tenant_id, order_id, kind, voucher_id, voucher_name, face_value_vnd, valid_days, unit_price_vnd, quantity)
  VALUES (${uuidv7()}, ${w.tenantId}, ${w.orderId}, 'voucher', ${w.voucherId},
    ${line.name === undefined ? 'Voucher' : line.name}, 10000000, ${line.days === undefined ? 365 : line.days},
    ${line.price ?? 7000000}, ${line.quantity ?? 1})`;

describe('S32-04 voucher catalogue', () => {
  it('lets spa_app update the voucher columns, archive and restore', async () => {
    const w = await world();
    expect(
      await exec(
        w,
        sql`UPDATE vouchers SET name = 'Renamed', sale_price_vnd = 6500000, valid_days = NULL,
          version = version + 1, updated_by = ${w.userId}, updated_at = now()
          WHERE id = ${w.voucherId} RETURNING name, version`,
      ),
    ).toEqual([{ name: 'Renamed', version: 2 }]);
    expect(
      await exec(
        w,
        sql`UPDATE vouchers SET status = 'archived', archived_at = now()
          WHERE id = ${w.voucherId} RETURNING status`,
      ),
    ).toEqual([{ status: 'archived' }]);
    expect(
      await exec(
        w,
        sql`UPDATE vouchers SET status = 'active', archived_at = NULL, version = version + 1
          WHERE id = ${w.voucherId} RETURNING status`,
      ),
    ).toEqual([{ status: 'active' }]);
  });

  it('freezes an archived voucher except for a restore', async () => {
    const w = await world();
    await exec(
      w,
      sql`UPDATE vouchers SET status = 'archived', archived_at = now() WHERE id = ${w.voucherId}`,
    );
    expect(
      await sqlState(exec(w, sql`UPDATE vouchers SET name = 'Late' WHERE id = ${w.voucherId}`)),
    ).toBe('23514');
    // The name is free for a new active voucher, and then the archived one cannot take it back.
    await exec(w, insertVoucher(w, 'voucher'));
    expect(
      await sqlState(
        exec(
          w,
          sql`UPDATE vouchers SET status = 'active', archived_at = NULL WHERE id = ${w.voucherId}`,
        ),
      ),
    ).toBe('23505');
  });

  it.each<[string, number, number, number | null]>([
    ['face value 0', 0, 900, null],
    ['face value 2147483648', 2147483648, 900, null],
    ['sale price 0', 1000, 0, null],
    ['sale price 2147483648', 1000, 2147483648, null],
    ['valid days 0', 1000, 900, 0],
    ['valid days 3651', 1000, 900, 3651],
  ])('refuses %s', async (_name, face, price, days) => {
    const w = await world();
    expect(await sqlState(exec(w, insertVoucher(w, 'Bad', face, price, days)))).toBe('23514');
  });

  it.each(['', ' x ', 'x'.repeat(121)])('refuses the name %j', async (name) => {
    const w = await world();
    expect(await sqlState(exec(w, insertVoucher(w, name)))).toBe('23514');
  });

  it('refuses a second active voucher of the same name in another case', async () => {
    const w = await world();
    expect(await sqlState(exec(w, insertVoucher(w, 'VOUCHER')))).toBe('23505');
  });

  it.each<[string, (w: World) => SQL]>([
    [
      'INSERT naming status',
      (w) => sql`INSERT INTO vouchers
        (id, tenant_id, name, face_value_vnd, sale_price_vnd, created_by, updated_by, status)
        VALUES (${uuidv7()}, ${w.tenantId}, 'V', 1000, 900, ${w.userId}, ${w.userId}, 'active')`,
    ],
    ['UPDATE id', () => sql`UPDATE vouchers SET id = gen_random_uuid()`],
    ['UPDATE tenant_id', (w) => sql`UPDATE vouchers SET tenant_id = ${w.tenantId}`],
    ['UPDATE created_by', (w) => sql`UPDATE vouchers SET created_by = ${w.userId}`],
    ['DELETE vouchers', () => sql`DELETE FROM vouchers`],
    ['TRUNCATE vouchers', () => sql`TRUNCATE vouchers`],
    [
      'UPDATE a sold line',
      () => sql`UPDATE customer_order_items SET voucher_name = 'Late' WHERE kind = 'voucher'`,
    ],
    ['DELETE a sold line', () => sql`DELETE FROM customer_order_items WHERE kind = 'voucher'`],
  ])('refuses %s', async (_name, query) => {
    const w = await world();
    await exec(w, insertLine(w, {}));
    expect(await sqlState(exec(w, query(w)))).toBe('42501');
  });

  it('refuses a voucher row carrying another tenant id', async () => {
    const [a, b] = [await world(), await world()];
    expect(await sqlState(exec(a, insertVoucher(b, 'Foreign')))).toBe('42501');
  });

  it('isolates vouchers by tenant and refuses a read without a tenant', async () => {
    const a = await world();
    await world();
    const bare = await createTestTenant(`Vouchers empty ${uuidv7()}`);
    const read = sql`SELECT * FROM vouchers`;
    expect(await exec(a, read)).toHaveLength(1);
    expect(await withTenant(bare, async (tx) => (await tx.execute(read)).rows)).toEqual([]);
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(read)))).toBe('42501');
    const gatewayRead = onGatewayConnection(async (query) => {
      await query('BEGIN');
      try {
        await query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
        return await query('SELECT * FROM vouchers');
      } finally {
        await query('ROLLBACK');
      }
    });
    expect(await sqlState(gatewayRead)).toBe('42501');
  });
});

describe('S32-04 voucher order line', () => {
  it('accepts a complete voucher line and keeps it when the voucher changes later', async () => {
    const w = await world();
    await exec(w, insertLine(w, {}));
    await exec(
      w,
      sql`UPDATE vouchers SET name = 'Renamed', sale_price_vnd = 1, status = 'archived',
        archived_at = now() WHERE id = ${w.voucherId}`,
    );
    expect(
      await exec(
        w,
        sql`SELECT voucher_name, face_value_vnd::int AS face, valid_days, unit_price_vnd::int AS price
          FROM customer_order_items WHERE voucher_id = ${w.voucherId}`,
      ),
    ).toEqual([{ voucher_name: 'Voucher', face: 10000000, valid_days: 365, price: 7000000 }]);
  });

  it.each<[string, { quantity?: number; price?: number; name?: string | null }]>([
    ['quantity 2', { quantity: 2 }],
    ['unit price 0', { price: 0 }],
    ['no voucher name', { name: null }],
  ])('refuses a voucher line with %s', async (_name, line) => {
    const w = await world();
    expect(await sqlState(exec(w, insertLine(w, line)))).toBe('23514');
  });

  it('refuses voucher columns on a service line', async () => {
    const w = await world();
    const serviceId = uuidv7();
    await exec(
      w,
      sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${serviceId}, ${w.tenantId}, 'Service', 30)`,
    );
    expect(
      await sqlState(
        exec(
          w,
          sql`INSERT INTO customer_order_items (id, tenant_id, order_id, kind, service_id, voucher_id, unit_price_vnd)
            VALUES (${uuidv7()}, ${w.tenantId}, ${w.orderId}, 'service', ${serviceId}, ${w.voucherId}, 1000)`,
        ),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        exec(
          w,
          sql`INSERT INTO customer_order_items (id, tenant_id, order_id, kind, service_id, valid_days, unit_price_vnd)
            VALUES (${uuidv7()}, ${w.tenantId}, ${w.orderId}, 'service', ${serviceId}, 30, 1000)`,
        ),
      ),
    ).toBe('23514');
  });

  it("refuses a line naming another tenant's voucher", async () => {
    const [a, b] = [await world(), await world()];
    expect(await sqlState(exec(a, insertLine({ ...a, voucherId: b.voucherId }, {})))).toBe('23503');
  });
});
