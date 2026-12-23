// S20-03a: package lines on customer orders (insertOrder) against real spa_app/RLS. Ownership via
// merged lineage, status guard, double sale, concurrency, snapshot price and the read-side title.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { listOrders } from '../../src/modules/customer/billing/customer-billing-read.repository.js';
import {
  type BillingWriteAccess,
  billingWriteAccessOf,
  cancelOrder,
  insertOrder,
} from '../../src/modules/customer/billing/customer-billing.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const all = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
// A valid but non-covering scope: a branch id that exists in no world (an empty scope is no grant).
const none = verifiedScope({
  all: false,
  branchIds: ['01900000-0000-7000-8000-00000000000a'],
  assigned: false,
  own: false,
});
const pkgItem = (customerPackageId: string, unitPriceVnd = 300_000) => ({
  kind: 'package' as const,
  customerPackageId,
  unitPriceVnd,
});

interface World {
  tenantId: string;
  branchId: string;
  userId: string;
  serviceId: string;
  customer: string;
  other: string;
  kept: string;
  merged: string;
}

async function world(): Promise<World> {
  const tenantId = await createTestTenant(`PkgOrder ${uuidv7()}`);
  const [branchId, userId, serviceId, customer, other, kept, merged] = Array.from(
    { length: 7 },
    () => uuidv7(),
  ) as [string, string, string, string, string, string, string];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(
      sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branchId}, ${tenantId}, 'Alpha')`,
    );
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Sale', ${`${userId}@spa.vn`}, 'active')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${tenantId}, 'Treatment', 30, 0)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${tenantId}, ${branchId}, ${serviceId})`);
    for (const id of [customer, other, kept, merged])
      await tx.execute(
        sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${tenantId}, 'manual')`,
      );
    for (const id of [customer, other, kept, merged])
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
          starts_at, ends_at, blocked_until, status, source, created_by)
        VALUES (${uuidv7()}, ${tenantId}, ${id}, ${branchId}, ${serviceId},
          now() + interval '1 day', now() + interval '1 day 30 minutes',
          now() + interval '1 day 30 minutes', 'cancelled', 'staff', ${userId})`);
    await tx.execute(sql`UPDATE customers SET merged_into_id = ${kept}, merged_at = now()
      WHERE id = ${merged}`);
  });
  return { tenantId, branchId, userId, serviceId, customer, other, kept, merged };
}

const accessOf = (w: World, view = all, write = all): BillingWriteAccess =>
  billingWriteAccessOf(
    {
      isOwner: false,
      permissions: { 'customer.view': view, 'customer.order': write, 'customer.payment': write },
    },
    w.userId,
    'customer.order',
  );

async function seedPackage(
  tenantId: string,
  customerId: string,
  userId: string,
  opts: { title?: string; status?: string; branchId?: string } = {},
) {
  const id = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_packages
        (id, tenant_id, customer_id, branch_id, title, created_by)
      VALUES (${id}, ${tenantId}, ${customerId}, ${opts.branchId ?? null},
        ${opts.title ?? 'Package'}, ${userId})`);
    if (opts.status === 'cancelled')
      await tx.execute(sql`UPDATE customer_packages SET status = 'cancelled', cancel_reason = 'x'
        WHERE id = ${id}`);
    if (opts.status === 'expired') {
      await tx.execute(
        sql`UPDATE customer_packages SET expires_on = '2020-01-01' WHERE id = ${id}`,
      );
      await tx.execute(sql`UPDATE customer_packages SET status = 'expired' WHERE id = ${id}`);
    }
  });
  return id;
}

const sell = (w: World, customerId: string, items: unknown[], access = accessOf(w)) =>
  withTenant(w.tenantId, (tx) =>
    insertOrder(tx, access, { customerId, branchId: w.branchId, items }),
  );

async function counts(w: World) {
  return withTenant(w.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ orders: number; items: number }>(
      sql`SELECT (SELECT count(*)::int FROM customer_orders) AS orders,
        (SELECT count(*)::int FROM customer_order_items) AS items`,
    );
    return rows[0]!;
  });
}

describe('insertOrder package lines (S20-03a)', () => {
  it.each(['active', 'completed'])('sells an own %s package at the given price', async (status) => {
    const w = await world();
    const id = await seedPackage(w.tenantId, w.customer, w.userId);
    if (status === 'completed')
      await withTenant(w.tenantId, (tx) =>
        tx.execute(sql`UPDATE customer_packages SET status = 'completed' WHERE id = ${id}`),
      );
    const result = await sell(w, w.customer, [pkgItem(id, 250_000)]);
    expect(result).toMatchObject({ ok: true, totalVnd: 250_000 });
    const { rows } = await withTenant(w.tenantId, (tx) =>
      tx.execute<{ kind: string; pkg: string; price: string }>(
        sql`SELECT kind, customer_package_id::text AS pkg, unit_price_vnd::text AS price
          FROM customer_order_items`,
      ),
    );
    expect(rows).toEqual([{ kind: 'package', pkg: id, price: '250000' }]);
  });

  it('refuses other customer, other tenant and random packages as ORDER_CUSTOMER_MISMATCH', async () => {
    const w = await world();
    const w2 = await world();
    const foreign = await seedPackage(w2.tenantId, w2.customer, w2.userId);
    const others = await seedPackage(w.tenantId, w.other, w.userId);
    for (const id of [others, foreign, uuidv7()]) {
      expect(await sell(w, w.customer, [pkgItem(id)])).toEqual({
        ok: false,
        code: 'ORDER_CUSTOMER_MISMATCH',
      });
    }
    expect(await counts(w)).toEqual({ orders: 0, items: 0 });
  });

  it('accepts a package of a merged (lineage) profile', async () => {
    const w = await world();
    const id = await seedPackage(w.tenantId, w.merged, w.userId);
    expect(await sell(w, w.kept, [pkgItem(id)])).toMatchObject({ ok: true, customerId: w.kept });
  });

  it.each(['cancelled', 'expired'])(
    'refuses a %s package as PACKAGE_UNAVAILABLE',
    async (status) => {
      const w = await world();
      const id = await seedPackage(w.tenantId, w.customer, w.userId, { status });
      expect(await sell(w, w.customer, [pkgItem(id)])).toEqual({
        ok: false,
        code: 'PACKAGE_UNAVAILABLE',
      });
      expect(await counts(w)).toEqual({ orders: 0, items: 0 });
    },
  );

  it('refuses a repeated id and a package already on an active order', async () => {
    const w = await world();
    const id = await seedPackage(w.tenantId, w.customer, w.userId);
    expect(await sell(w, w.customer, [pkgItem(id), pkgItem(id)])).toEqual({
      ok: false,
      code: 'PACKAGE_ALREADY_SOLD',
    });
    expect(await counts(w)).toEqual({ orders: 0, items: 0 });
    expect(await sell(w, w.customer, [pkgItem(id)])).toMatchObject({ ok: true });
    expect(await sell(w, w.customer, [pkgItem(id)])).toEqual({
      ok: false,
      code: 'PACKAGE_ALREADY_SOLD',
    });
    expect(await counts(w)).toEqual({ orders: 1, items: 1 });
  });

  it('lets exactly one of two concurrent sales through', async () => {
    const w = await world();
    const id = await seedPackage(w.tenantId, w.customer, w.userId);
    const results = await Promise.all([
      sell(w, w.customer, [pkgItem(id)]),
      sell(w, w.customer, [pkgItem(id)]),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: 'PACKAGE_ALREADY_SOLD' }]);
    expect(await counts(w)).toEqual({ orders: 1, items: 1 });
  });

  it('allows selling again after the order is cancelled, leaving the package row alone', async () => {
    const w = await world();
    const id = await seedPackage(w.tenantId, w.customer, w.userId);
    const first = await sell(w, w.customer, [pkgItem(id)]);
    if (!first.ok) throw new Error('seed failed');
    const before = await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`SELECT * FROM customer_packages WHERE id = ${id}`),
    );
    await withTenant(w.tenantId, (tx) =>
      cancelOrder(tx, accessOf(w), { customerId: w.customer, orderId: first.orderId, reason: 'x' }),
    );
    expect(await sell(w, w.customer, [pkgItem(id)])).toMatchObject({ ok: true });
    const after = await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`SELECT * FROM customer_packages WHERE id = ${id}`),
    );
    expect(after.rows).toEqual(before.rows);
  });

  it('writes nothing when a service line next to a package line is unavailable', async () => {
    const w = await world();
    const id = await seedPackage(w.tenantId, w.customer, w.userId);
    const result = await sell(w, w.customer, [
      pkgItem(id),
      { kind: 'service', serviceId: uuidv7(), unitPriceVnd: 1000 },
    ]);
    expect(result).toEqual({ ok: false, code: 'SERVICE_UNAVAILABLE' });
    expect(await counts(w)).toEqual({ orders: 0, items: 0 });
  });

  it('keeps the sold price and shows the current title after a rename', async () => {
    const w = await world();
    const id = await seedPackage(w.tenantId, w.customer, w.userId, { title: 'Old title' });
    const result = await sell(w, w.customer, [pkgItem(id, 400_000)]);
    expect(result).toMatchObject({ ok: true, totalVnd: 400_000 });
    await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`UPDATE customer_packages SET title = 'New title', reference_price_vnd = 1
        WHERE id = ${id}`),
    );
    const { items } = await withTenant(w.tenantId, (tx) =>
      listOrders(tx, accessOf(w).customer, w.customer, { limit: 10 }),
    );
    expect(items[0]).toMatchObject({ totalVnd: 400_000 });
    expect(items[0]!.items[0]).toMatchObject({ unitPriceVnd: 400_000, packageTitle: 'New title' });
  });

  it('answers 404 when the seller scope does not cover the customer', async () => {
    const w = await world();
    const id = await seedPackage(w.tenantId, w.customer, w.userId);
    const error = await sell(w, w.customer, [pkgItem(id)], accessOf(w, none, none)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).getStatus()).toBe(404);
    expect(await counts(w)).toEqual({ orders: 0, items: 0 });
  });

  it('answers 404 for a package of a branch outside the seller write scope', async () => {
    const w = await world();
    const otherBranch = uuidv7();
    await withTenant(w.tenantId, (tx) =>
      tx.execute(
        sql`INSERT INTO branches (id, tenant_id, name) VALUES (${otherBranch}, ${w.tenantId}, 'Beta')`,
      ),
    );
    const branchOnly = verifiedScope({
      all: false,
      branchIds: [w.branchId],
      assigned: false,
      own: false,
    });
    const access = accessOf(w, all, branchOnly);
    const foreign = await seedPackage(w.tenantId, w.customer, w.userId, { branchId: otherBranch });
    const error = await sell(w, w.customer, [pkgItem(foreign)], access).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).getStatus()).toBe(404);
    expect(await counts(w)).toEqual({ orders: 0, items: 0 });
    const nullBranch = await seedPackage(w.tenantId, w.customer, w.userId);
    const sameBranch = await seedPackage(w.tenantId, w.customer, w.userId, {
      branchId: w.branchId,
    });
    expect(await sell(w, w.customer, [pkgItem(nullBranch)], access)).toMatchObject({ ok: true });
    expect(await sell(w, w.customer, [pkgItem(sameBranch)], access)).toMatchObject({ ok: true });
  });
});
