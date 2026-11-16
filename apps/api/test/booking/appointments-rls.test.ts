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
  await withTenant(tb, (tx) =>
    tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
    SELECT ${id}, ${tb}, c.id, b.id, s.id, u.id, now()+interval '1 day', now()+interval '1 day 30 minutes', now()+interval '1 day 30 minutes', 'pending', 'staff', u.id
    FROM customers c, branches b, services s, users u LIMIT 1`),
  );
  const rows = await withTenant(ta, async (tx) =>
    (await tx.execute<{ id: string }>(sql`SELECT id::text FROM appointments`)).rows.map(
      (row) => row.id,
    ),
  );
  expect(rows).toEqual(visible);
  await expect(
    withTenant(ta, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
      return tx.execute(sql`SELECT id FROM appointments`);
    }),
  ).rejects.toThrow();
});
