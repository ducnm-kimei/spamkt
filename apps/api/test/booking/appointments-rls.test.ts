import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
it('RLS hides tenant B appointment rows from tenant A and errors without tenant context', async () => {
  const ta = await createTestTenant();
  const tb = await createTestTenant();
  const visible = await withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text FROM appointments`);
    return rows.map((row) => row.id);
  });
  const id = uuidv7();
  const inserted = await withTenant(tb, async (tx) => {
    const branch = uuidv7();
    const user = uuidv7();
    const service = uuidv7();
    const customer = uuidv7();
    await tx.execute(
      sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branch}, ${tb}, 'RLS branch')`,
    );
    await tx.execute(
      sql`INSERT INTO users (id, tenant_id, full_name, email, status) VALUES (${user}, ${tb}, 'RLS performer', ${user + '@test.vn'}, 'active')`,
    );
    await tx.execute(
      sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes) VALUES (${service}, ${tb}, 'RLS service', 30, 0)`,
    );
    await tx.execute(
      sql`INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES (${tb}, ${branch}, ${service})`,
    );
    await tx.execute(
      sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES (${tb}, ${branch}, ${user})`,
    );
    await tx.execute(
      sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source) VALUES (${customer}, ${tb}, ${branch}, 'manual')`,
    );
    const result =
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES (${id}, ${tb}, ${customer}, ${branch}, ${service}, ${user}, now()+interval '1 day', now()+interval '1 day 30 minutes', now()+interval '1 day 30 minutes', 'pending', 'staff', ${user})`);
    return result.rowCount;
  });
  expect(inserted).toBe(1);
  const rows = await withTenant(ta, async (tx) =>
    (await tx.execute<{ id: string }>(sql`SELECT id::text FROM appointments`)).rows.map(
      (row) => row.id,
    ),
  );
  expect(rows).toEqual(visible);
  expect(rows).not.toContain(id);
  await expect(
    withTenant(ta, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
      return tx.execute(sql`SELECT id FROM appointments`);
    }),
  ).rejects.toThrow();
});
