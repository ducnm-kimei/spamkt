// S20-03b: POST /customers/:id/package-sales over real HTTP, spa_app under RLS: package + one-line
// package order + optional payment in one transaction (CLAUDE.md invariants 1, 2, 8). Permissions
// (403) before body (400); scoped misses 404; any failure rolls the whole sale back. No external
// service.
import {
  billingSummarySchema,
  customerPackageSaleSchema,
  MAX_UNIT_PRICE_VND,
  PLAN_FEATURE_CUSTOMER_APP,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { customerPackageAutoUseSubscription } from '../../src/modules/customer/packages/customer-package-auto-use.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  problemOf,
  type Key,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
let serviceId: string;
let archivedService: string;
let archivedBranch: string;

const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;

const pkgBody = (over: Record<string, unknown> = {}) => ({
  title: 'Goi ban',
  items: [{ serviceId, sessionsIncluded: 5, priceVnd: 1_000_000 }],
  ...over,
});
const saleBody = (over: Record<string, unknown> = {}) => ({
  package: pkgBody(),
  sale: { branchId: w.B, discountVnd: 0 },
  ...over,
});
const sell = (key: Key, customerId: string, body: unknown = saleBody()) =>
  request(w, key, 'POST', `/customers/${customerId}/package-sales`, body);
const debtOf = async (customerId: string) =>
  billingSummarySchema.parse(
    json((await request(w, 'owner', 'GET', `/customers/${customerId}/billing`)).text),
  );

const counts = async () =>
  (
    await inTenant<Record<string, number>>(sql`SELECT
      (SELECT count(*)::int FROM customer_packages) AS packages,
      (SELECT count(*)::int FROM customer_orders) AS orders,
      (SELECT count(*)::int FROM customer_payments) AS payments,
      (SELECT count(*)::int FROM audit_logs) AS audits,
      (SELECT count(*)::int FROM outbox_events) AS outbox`)
  )[0]!;

/** Sets exactly which of `keys` the user's branch roles hold (scope branch), restoring the rows after. */
async function withRolePerms(
  key: Key,
  grants: Record<string, boolean>,
  fn: () => Promise<void>,
): Promise<void> {
  const keys = Object.keys(grants);
  const keyList = sql.join(
    keys.map((k) => sql`${k}`),
    sql`, `,
  );
  const roles = sql`SELECT role_id FROM user_branch_roles WHERE tenant_id = ${w.ta}
    AND user_id = ${w.actors[key].userId}`;
  const saved = await inTenant<{ role_id: string; permission_key: string; scope: string }>(
    sql`SELECT role_id, permission_key, scope FROM role_permissions WHERE tenant_id = ${w.ta}
      AND permission_key IN (${keyList}) AND role_id IN (${roles})`,
  );
  await inTenant(sql`DELETE FROM role_permissions WHERE tenant_id = ${w.ta}
    AND permission_key IN (${keyList}) AND role_id IN (${roles})`);
  try {
    for (const [permission, on] of Object.entries(grants))
      if (on)
        await inTenant(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
          SELECT ${w.ta}, role_id, ${permission}, 'branch' FROM user_branch_roles
          WHERE tenant_id = ${w.ta} AND user_id = ${w.actors[key].userId}`);
    await fn();
  } finally {
    await inTenant(sql`DELETE FROM role_permissions WHERE tenant_id = ${w.ta}
      AND permission_key IN (${keyList}) AND role_id IN (${roles})`);
    for (const row of saved)
      await inTenant(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        VALUES (${w.ta}, ${row.role_id}, ${row.permission_key}, ${row.scope})`);
  }
}

const newCustomer = async () => {
  const id = uuidv7();
  await inTenant(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${w.ta}, 'manual')`,
  );
  return id;
};

const packageState = async (packageId: string) =>
  (
    await inTenant<{ state: unknown }>(sql`SELECT jsonb_build_object(
      'pkg', (SELECT to_jsonb(p) - 'updated_at' FROM customer_packages p WHERE p.id = ${packageId}::uuid),
      'items', (SELECT coalesce(jsonb_agg(to_jsonb(i) - 'updated_at' ORDER BY i.id), '[]'::jsonb)
        FROM customer_package_items i WHERE i.package_id = ${packageId}::uuid),
      'usages', (SELECT coalesce(jsonb_agg(u.id ORDER BY u.id), '[]'::jsonb)
        FROM customer_package_usages u WHERE u.package_id = ${packageId}::uuid)) AS state`)
  )[0]!.state;

beforeAll(async () => {
  w = await buildProfileWorld('customer-package-sale');
  const planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP] });
  for (const tenantId of [w.ta, w.tb])
    await insertSubscription(tenantId, { planId, branchQuota: 3, userQuota: 10 });
  [serviceId, archivedService, archivedBranch] = [uuidv7(), uuidv7(), uuidv7()];
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes,
        cleanup_minutes, status, archived_at) VALUES
      (${serviceId}, ${w.ta}, 'Massage', 30, 0, 'active', NULL),
      (${archivedService}, ${w.ta}, 'Old', 30, 0, 'archived', now())`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${w.ta}, ${w.B}, ${serviceId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name, status, archived_at)
      VALUES (${archivedBranch}, ${w.ta}, 'Closed', 'archived', now())`);
  });
}, 60_000);

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('POST /customers/:id/package-sales', () => {
  it('sells without payment: one package, one order, one line, debt = price, two audits', async () => {
    const before = await counts();
    const reply = await sell('owner', w.k.kB);
    expect(reply.status, reply.text).toBe(201);
    expect(reply.headers['cache-control']).toBe('no-store');
    const sale = customerPackageSaleSchema.parse(json(reply.text));
    expect(sale.payment).toBeNull();
    expect(sale.order.items).toHaveLength(1);
    expect(sale.order.items[0]).toMatchObject({
      kind: 'package',
      customerPackageId: sale.package.id,
      unitPriceVnd: 1_000_000,
    });
    expect(sale.order.totalVnd).toBe(1_000_000);
    const after = await counts();
    expect(after.packages).toBe(before.packages! + 1);
    expect(after.orders).toBe(before.orders! + 1);
    expect(after.payments).toBe(before.payments);
    expect(after.audits).toBe(before.audits! + 2);
    const actions = await inTenant<{ action: string }>(
      sql`SELECT action FROM audit_logs WHERE object_id IN (${sale.package.id}::uuid, ${sale.order.id}::uuid)`,
    );
    expect(actions.map((a) => a.action).sort()).toEqual([
      'customer.order_created',
      'customer.package_created',
    ]);
  });

  it.each([
    ['partial', 400_000, 600_000, 0],
    ['full', 1_000_000, 0, 0],
    ['over', 1_200_000, -200_000, 200_000],
  ])('%s payment links to the order and moves debt/credit', async (_name, paid, debt, credit) => {
    const customer = await newCustomer();
    const before = await debtOf(customer);
    const reply = await sell(
      'owner',
      customer,
      saleBody({ payment: { amountVnd: paid, method: 'cash' } }),
    );
    expect(reply.status, reply.text).toBe(201);
    const sale = customerPackageSaleSchema.parse(json(reply.text));
    expect(sale.payment).toMatchObject({
      orderId: sale.order.id,
      amountVnd: paid,
      kind: 'payment',
    });
    const after = await debtOf(customer);
    expect(after.orderedVnd - before.orderedVnd).toBe(1_000_000);
    expect(after.collectedVnd - before.collectedVnd).toBe(paid);
    expect(after.debtVnd - before.debtVnd).toBe(debt);
    expect(after.creditVnd).toBeGreaterThanOrEqual(credit);
  });

  it('price 0 without payment answers 201 with total 0', async () => {
    const reply = await sell(
      'owner',
      w.k.kB,
      saleBody({ sale: { branchId: w.B, discountVnd: 1_000_000 } }),
    );
    expect(reply.status, reply.text).toBe(201);
    expect(customerPackageSaleSchema.parse(json(reply.text)).order.totalVnd).toBe(0);
  });

  it('invalid bodies answer 400 and write nothing', async () => {
    const before = await counts();
    const bad: unknown[] = [
      saleBody({ payment: { amountVnd: 0, method: 'cash' } }),
      saleBody({ sale: { branchId: w.B, discountVnd: -1 } }),
      saleBody({ extra: 1 }),
      saleBody({ orderId: uuidv7() }),
      saleBody({ payment: { amountVnd: 1, method: 'cash', orderId: uuidv7() } }),
      saleBody({ package: pkgBody({ items: [] }) }),
      saleBody({
        package: pkgBody({
          items: Array.from({ length: 11 }, () => ({
            serviceId: uuidv7(),
            sessionsIncluded: 1,
            priceVnd: 1,
          })),
        }),
      }),
    ];
    for (const body of bad)
      expect(codeOf(await sell('owner', w.k.kB, body))).toBe('400 BAD_REQUEST');
    expect(await counts()).toEqual(before);
  });

  it('missing permissions answer 403 before parsing and write nothing', async () => {
    const before = await counts();
    for (const key of ['ktvB', 'doctor', 'chatOnly'] as const)
      expect(codeOf(await sell(key, w.k.kB, {}))).toBe('403 PERMISSION_DENIED');
    expect(await counts()).toEqual(before);
  });

  it('customer.package + view without customer.order answers 403 even for an invalid body', async () => {
    const before = await counts();
    await withRolePerms(
      'saleB',
      { 'customer.package': true, 'customer.view': true, 'customer.order': false },
      async () => {
        for (const body of [{}, saleBody({ sale: { branchId: w.B, discountVnd: -1 } }), saleBody()])
          expect(codeOf(await sell('saleB', w.k.kSale, body))).toBe('403 PERMISSION_DENIED');
      },
    );
    await withRolePerms('saleB', { 'customer.package': false }, async () => {
      expect(codeOf(await sell('saleB', w.k.kSale, {}))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await sell('saleB', w.k.kSale))).toBe('403 PERMISSION_DENIED');
    });
    expect(await counts()).toEqual(before);
  });

  it('without customer.payment: payment null/omitted sells (201), a payment is 403 before parsing', async () => {
    await withRolePerms(
      'saleB',
      {
        'customer.package': true,
        'customer.order': true,
        'customer.view': true,
        'customer.payment': false,
      },
      async () => {
        const sale = (over: Record<string, unknown>) =>
          sell('saleB', w.k.kB, saleBody({ ...over }));
        expect((await sale({ payment: null })).status).toBe(201);
        expect((await sale({})).status).toBe(201);
        const before = await counts();
        expect(codeOf(await sale({ payment: { amountVnd: 1, method: 'cash' } }))).toBe(
          '403 PERMISSION_DENIED',
        );
        expect(codeOf(await sale({ payment: { amountVnd: -5, method: 'bad' } }))).toBe(
          '403 PERMISSION_DENIED',
        );
        expect(await counts()).toEqual(before);
      },
    );
  });

  it('a sale branch outside the caller write scope answers 404 and rolls the package back', async () => {
    const before = await counts();
    let reply!: Awaited<ReturnType<typeof sell>>;
    await withRolePerms(
      'saleB',
      { 'customer.package': true, 'customer.order': true, 'customer.view': true },
      async () => {
        reply = await sell('saleB', w.k.kB, saleBody({ sale: { branchId: w.C, discountVnd: 0 } }));
      },
    );
    expect(reply.status, reply.text).toBe(404);
    expect(codeOf(reply)).toBe('404 NOT_FOUND');
    expect(await counts()).toEqual(before);
  });

  it('role in another branch, other tenant and malformed ids give the same 404 and write nothing', async () => {
    const before = await counts();
    let first!: Awaited<ReturnType<typeof sell>>;
    await withRolePerms(
      'saleB',
      { 'customer.package': true, 'customer.order': true, 'customer.view': true },
      async () => {
        first = await sell('saleB', w.k.kSale);
      },
    );
    const misses = [
      first,
      await sell('ownerT2', w.k.kB),
      await sell('owner', uuidv7()),
      await sell('owner', 'not-a-uuid'),
    ];
    for (const reply of misses) expect(reply.status, reply.text).toBe(404);
    expect(new Set(misses.map((r) => JSON.stringify(problemOf(r.text)))).size).toBe(1);
    expect(await counts()).toEqual(before);
  });

  it('an archived sale branch answers 422 and rolls the package back', async () => {
    const before = await counts();
    const reply = await sell(
      'owner',
      w.k.kB,
      saleBody({ sale: { branchId: archivedBranch, discountVnd: 0 } }),
    );
    expect(codeOf(reply)).toBe('422 BRANCH_UNAVAILABLE');
    expect(await counts()).toEqual(before);
  });

  it('an archived service answers the S13 error and creates no order', async () => {
    const before = await counts();
    const reply = await sell(
      'owner',
      w.k.kB,
      saleBody({
        package: pkgBody({
          items: [{ serviceId: archivedService, sessionsIncluded: 1, priceVnd: 1 }],
        }),
      }),
    );
    expect(codeOf(reply)).toBe('422 PACKAGE_SERVICE_UNAVAILABLE');
    expect(await counts()).toEqual(before);
  });

  it('a failing payment audit rolls package, order and payment back', async () => {
    const real = AuditWriter.prototype.record;
    vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(async function (
      this: AuditWriter,
      ...args
    ) {
      if (args[1].action === 'customer.payment_recorded') throw new Error('audit down');
      return real.apply(this, args);
    });
    const before = await counts();
    const reply = await sell(
      'owner',
      w.k.kB,
      saleBody({ payment: { amountVnd: 1_000, method: 'cash' } }),
    );
    expect(reply.status).toBe(500);
    expect(await counts()).toEqual(before);
  });

  it('two identical requests create two packages and two orders (not idempotent)', async () => {
    const before = await counts();
    expect((await sell('owner', w.k.kB)).status).toBe(201);
    expect((await sell('owner', w.k.kB)).status).toBe(201);
    const after = await counts();
    expect(after.packages).toBe(before.packages! + 2);
    expect(after.orders).toBe(before.orders! + 2);
  });

  it('later package edits and a cancelled order do not move the order price or the package', async () => {
    const reply = await sell(
      'owner',
      w.k.kB,
      saleBody({ payment: { amountVnd: 500_000, method: 'transfer' } }),
    );
    const sale = customerPackageSaleSchema.parse(json(reply.text));
    const path = `/customers/${w.k.kB}/packages/${sale.package.id}`;
    const repriced = await request(w, 'owner', 'PATCH', path, {
      referencePriceVnd: 1,
      version: sale.package.version,
    });
    expect(codeOf(repriced)).toBe('409 PACKAGE_PRICED');
    const edit = await request(w, 'owner', 'PATCH', path, {
      title: 'Doi ten',
      version: sale.package.version,
    });
    expect(edit.status, edit.text).toBe(200);
    const cancelled = await request(
      w,
      'owner',
      'POST',
      `/customers/${w.k.kB}/orders/${sale.order.id}/cancel`,
      { reason: 'Khach doi y' },
    );
    expect(cancelled.status, cancelled.text).toBe(200);
    const orderLines = await inTenant<{ unit: number }>(
      sql`SELECT unit_price_vnd::int AS unit FROM customer_order_items WHERE order_id = ${sale.order.id}::uuid`,
    );
    expect(orderLines).toEqual([{ unit: 1_000_000 }]);
    const pkg = await request(
      w,
      'owner',
      'GET',
      `/customers/${w.k.kB}/packages/${sale.package.id}`,
    );
    expect(json(pkg.text)).toMatchObject({ status: 'active', title: 'Doi ten' });
    const payments = await inTenant<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM customer_payments WHERE order_id = ${sale.order.id}::uuid AND kind = 'reversal'`,
    );
    expect(payments[0]!.n).toBe(0);
  });

  it('cancelling the package and reversing a usage after a sale leave the order, payments and debt alone', async () => {
    const customer = await newCustomer();
    const sale = customerPackageSaleSchema.parse(
      json(
        (
          await sell(
            'owner',
            customer,
            saleBody({ payment: { amountVnd: 400_000, method: 'cash' } }),
          )
        ).text,
      ),
    );
    const base = `/customers/${customer}/packages/${sale.package.id}`;
    const afterSale = await debtOf(customer);
    const use = await request(w, 'owner', 'POST', `${base}/usages`, {
      itemId: sale.package.items[0]!.id,
      reason: 'Dung tay',
    });
    expect(use.status, use.text).toBe(201);
    const [usage] = await inTenant<{ id: string }>(
      sql`SELECT id FROM customer_package_usages WHERE package_id = ${sale.package.id}::uuid`,
    );
    const reversed = await request(w, 'owner', 'POST', `${base}/usages/${usage!.id}/reverse`, {
      reason: 'Nhap nham',
    });
    expect(reversed.status, reversed.text).toBe(201);
    const used = await request(w, 'owner', 'POST', `${base}/usages`, {
      itemId: sale.package.items[0]!.id,
      reason: 'Dung lai',
    });
    expect(used.status, used.text).toBe(201);
    const current = (json((await request(w, 'owner', 'GET', base)).text) as { version: number })
      .version;
    const cancelledPkg = await request(w, 'owner', 'POST', `${base}/cancel`, {
      reason: 'Khach doi y',
      version: current,
    });
    expect(cancelledPkg.status, cancelledPkg.text).toBe(200);

    const orderState = () =>
      inTenant<{ status: string; payments: number; reversals: number }>(
        sql`SELECT o.status,
          (SELECT count(*)::int FROM customer_payments p WHERE p.order_id = o.id AND p.kind = 'payment') AS payments,
          (SELECT count(*)::int FROM customer_payments p WHERE p.order_id = o.id AND p.kind = 'reversal') AS reversals
          FROM customer_orders o WHERE o.id = ${sale.order.id}::uuid`,
      );
    expect(await orderState()).toEqual([{ status: 'active', payments: 1, reversals: 0 }]);
    expect(await debtOf(customer)).toEqual(afterSale);

    const pkgBefore = await packageState(sale.package.id);
    const beforeOrderCancel = await debtOf(customer);
    const cancelledOrder = await request(
      w,
      'owner',
      'POST',
      `/customers/${customer}/orders/${sale.order.id}/cancel`,
      { reason: 'Khach doi y' },
    );
    expect(cancelledOrder.status, cancelledOrder.text).toBe(200);
    expect(await packageState(sale.package.id)).toEqual(pkgBefore);
    expect(await orderState()).toEqual([{ status: 'cancelled', payments: 1, reversals: 0 }]);
    const afterCancel = await debtOf(customer);
    expect(afterCancel.orderedVnd).toBe(beforeOrderCancel.orderedVnd - 1_000_000);
    expect(afterCancel.collectedVnd).toBe(beforeOrderCancel.collectedVnd);
    expect(afterCancel.creditVnd).toBeGreaterThanOrEqual(400_000);
  });

  it('a duplicate appointment.completed uses one session once, also after the order was cancelled', async () => {
    const performer = w.actors.doctor.userId;
    const appointment = async (customerId: string) => {
      const id = uuidv7();
      const at = new Date(Date.now() + 3_600_000).toISOString();
      await asOwnerTenant(w.ta, async (client) => {
        await client.query(
          `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
             performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz - interval '1 hour', $7::timestamptz,
             $7::timestamptz, 'completed', 'staff', $6)`,
          [id, w.ta, customerId, w.B, serviceId, performer, at],
        );
        await client.query(
          `INSERT INTO appointment_status_history
             (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
           VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4::timestamptz)`,
          [uuidv7(), w.ta, id, at],
        );
      });
      return id;
    };
    const consume = (customerId: string, appointmentId: string) =>
      customerPackageAutoUseSubscription.handle({
        eventId: uuidv7(),
        tenantId: w.ta,
        data: { appointmentId, customerId, serviceId, branchId: w.B },
      });
    const usedOnce = async (packageId: string) => {
      expect(
        (
          await inTenant<{ n: number; audits: number; used: number }>(sql`SELECT
            (SELECT count(*)::int FROM customer_package_usages WHERE package_id = ${packageId}::uuid) AS n,
            (SELECT count(*)::int FROM audit_logs WHERE action = 'customer.package_auto_used'
              AND object_id = ${packageId}::uuid) AS audits,
            (SELECT count(*)::int FROM customer_package_usages WHERE package_id = ${packageId}::uuid
              AND kind <> 'manual_reversal') AS used`)
        )[0],
      ).toEqual({ n: 1, audits: 1, used: 1 });
    };
    const sellFor = async (customerId: string) =>
      customerPackageSaleSchema.parse(
        json(
          (
            await sell(
              'owner',
              customerId,
              saleBody({
                package: pkgBody({
                  items: [{ serviceId, sessionsIncluded: 3, priceVnd: 1_000_000 }],
                }),
              }),
            )
          ).text,
        ),
      );

    const c1 = await newCustomer();
    const sale1 = await sellFor(c1);
    const a1 = await appointment(c1);
    await consume(c1, a1);
    await consume(c1, a1);
    await usedOnce(sale1.package.id);

    const c2 = await newCustomer();
    const sale2 = await sellFor(c2);
    const cancelled = await request(
      w,
      'owner',
      'POST',
      `/customers/${c2}/orders/${sale2.order.id}/cancel`,
      { reason: 'Khach doi y' },
    );
    expect(cancelled.status, cancelled.text).toBe(200);
    const lines = await packageState(sale2.package.id);
    const a2 = await appointment(c2);
    await consume(c2, a2);
    await consume(c2, a2);
    await usedOnce(sale2.package.id);
    const [status] = await inTenant<{ status: string }>(
      sql`SELECT status FROM customer_packages WHERE id = ${sale2.package.id}::uuid`,
    );
    expect(status!.status).toBe('active');
    expect((lines as { pkg: { status: string } }).pkg.status).toBe('active');
  });
});

// S31-01: a custom package is priced per line: total = sum of the lines minus the discount.
describe('POST /customers/:id/package-sales with line prices (S31-01)', () => {
  const extra: string[] = [];
  beforeAll(async () => {
    for (let i = 0; i < 10; i += 1) {
      const id = uuidv7();
      extra.push(id);
      await inTenant(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${id}, ${w.ta}, ${`Line ${i}`}, 30)`);
    }
  });
  const lines = (prices: (number | undefined)[]) =>
    prices.map((priceVnd, i) => ({
      serviceId: extra[i]!,
      sessionsIncluded: 2,
      ...(priceVnd === undefined ? {} : { priceVnd }),
    }));
  const priced = (
    prices: (number | undefined)[],
    discountVnd: number,
    over: Record<string, unknown> = {},
  ) =>
    saleBody({
      package: pkgBody({ items: lines(prices), ...over }),
      sale: { branchId: w.B, discountVnd },
    });

  it.each([1, 10])('sells %i lines: one order line at sum minus discount', async (count) => {
    const prices = Array.from({ length: count }, (_, i) => 100_000 + i);
    const total = prices.reduce((sum, price) => sum + price, 0) - 5_000;
    const reply = await sell('owner', await newCustomer(), priced(prices, 5_000));
    expect(reply.status, reply.text).toBe(201);
    const sale = customerPackageSaleSchema.parse(json(reply.text));
    expect(sale.package.referencePriceVnd).toBe(total);
    expect(sale.package.items.map((item) => item.priceVnd)).toEqual(prices);
    expect(sale.order.items).toHaveLength(1);
    expect(sale.order.items[0]).toMatchObject({ kind: 'package', unitPriceVnd: total });
    const [audit] = await inTenant<{ after: unknown }>(sql`SELECT after FROM audit_logs
      WHERE action = 'customer.package_created' AND object_id = ${sale.package.id}::uuid`);
    expect(audit!.after).toMatchObject({ discountVnd: 5_000, itemCount: count });
  });

  it('a discount equal to the sum gives total 0', async () => {
    const reply = await sell('owner', w.k.kB, priced([300, 200], 500));
    expect(reply.status, reply.text).toBe(201);
    const sale = customerPackageSaleSchema.parse(json(reply.text));
    expect(sale.order.totalVnd).toBe(0);
    expect(sale.package.referencePriceVnd).toBe(0);
  });

  it('bad money answers 400 and writes nothing', async () => {
    const before = await counts();
    const bad: unknown[] = [
      priced([500], -1),
      priced([500], 501),
      priced([MAX_UNIT_PRICE_VND, 1], 0),
      priced([500, undefined], 0),
      priced([500], 0, { referencePriceVnd: 500 }),
      saleBody({ sale: { branchId: w.B, unitPriceVnd: 1 } }),
      saleBody({ sale: { branchId: w.B, discountVnd: 0, unitPriceVnd: 1 } }),
    ];
    for (const body of bad)
      expect(codeOf(await sell('owner', w.k.kB, body))).toBe('400 BAD_REQUEST');
    expect(await counts()).toEqual(before);
  });

  it('keeps the four permission cases with priced lines', async () => {
    const grants = { 'customer.package': true, 'customer.order': true, 'customer.view': true };
    await withRolePerms('saleB', grants, async () => {
      expect((await sell('saleB', w.k.kB)).status).toBe(201);
      const before = await counts();
      const outside = saleBody({ sale: { branchId: w.C, discountVnd: 0 } });
      expect(codeOf(await sell('saleB', w.k.kB, outside))).toBe('404 NOT_FOUND');
      expect(codeOf(await sell('saleB', w.k.kSale))).toBe('404 NOT_FOUND');
      expect(codeOf(await sell('ktvB', w.k.kB))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await sell('ownerT2', w.k.kB))).toBe('404 NOT_FOUND');
      expect(await counts()).toEqual(before);
    });
  });

  it('a tenant with no catalogue package sells a custom one', async () => {
    const [customer, service] = [uuidv7(), uuidv7()];
    const branchId = await withTenant(w.tb, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
        VALUES (${customer}, ${w.tb}, 'manual')`);
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
        VALUES (${service}, ${w.tb}, 'Massage', 30)`);
      const catalog = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM service_packages`,
      );
      expect(catalog.rows[0]!.n).toBe(0);
      const branch = await tx.execute<{ id: string }>(
        sql`SELECT id FROM branches WHERE status = 'active' ORDER BY name, id LIMIT 1`,
      );
      return branch.rows[0]!.id;
    });
    const reply = await sell('ownerT2', customer, {
      package: {
        title: 'Goi tu tao',
        items: [{ serviceId: service, sessionsIncluded: 1, priceVnd: 100 }],
      },
      sale: { branchId, discountVnd: 0 },
    });
    expect(reply.status, reply.text).toBe(201);
    expect(customerPackageSaleSchema.parse(json(reply.text)).order.totalVnd).toBe(100);
  });
});

// S25-07: the same sale from a catalogue template (`package: { catalogPackageId }`).
describe('POST /customers/:id/package-sales from a catalogue template (S25-07)', () => {
  let templateSeq = 0;
  async function template(archive = false, name?: string): Promise<string> {
    const title = name ?? `Goi mau ban ${++templateSeq}`;
    const id = uuidv7();
    await asOwnerTenant(w.ta, async (c) => {
      await c.query(
        `INSERT INTO service_packages (id, tenant_id, name, reference_price_vnd, created_by, updated_by)
         VALUES ($1, $2, $3, 800000, $4, $4)`,
        [id, w.ta, title, w.actors.owner.userId],
      );
      await c.query(
        `INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
         VALUES ($1, $2, $3, $4, 7)`,
        [uuidv7(), w.ta, id, serviceId],
      );
      if (archive)
        await c.query(
          `UPDATE service_packages SET status = 'archived', archived_at = now() WHERE id = $1`,
          [id],
        );
    });
    return id;
  }
  const templateSale = (catalogPackageId: string, over: Record<string, unknown> = {}) =>
    saleBody({
      package: { catalogPackageId },
      sale: { branchId: w.B, unitPriceVnd: 1_000_000 },
      ...over,
    });

  it('refuses a discount or a line price on a template sale', async () => {
    const id = await template();
    const before = await counts();
    const bad = [
      templateSale(id, { sale: { branchId: w.B, discountVnd: 0 } }),
      templateSale(id, {
        package: {
          catalogPackageId: id,
          items: [{ serviceId, sessionsIncluded: 7, priceVnd: 1 }],
        },
      }),
    ];
    for (const body of bad)
      expect(codeOf(await sell('owner', w.k.kB, body))).toBe('400 BAD_REQUEST');
    expect(await counts()).toEqual(before);
  });

  it('sells a time template and a custom time package: expiry from today in Vietnam (S31-03)', async () => {
    const id = uuidv7();
    await asOwnerTenant(w.ta, async (c) => {
      await c.query(
        `INSERT INTO service_packages
           (id, tenant_id, name, reference_price_vnd, kind, valid_days, created_by, updated_by)
         VALUES ($1, $2, 'Goi mau theo thoi gian', 800000, 'time', 30, $3, $3)`,
        [id, w.ta, w.actors.owner.userId],
      );
      await c.query(
        `INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
         VALUES ($1, $2, $3, $4, NULL)`,
        [uuidv7(), w.ta, id, serviceId],
      );
    });
    const [today] = await inTenant<{ day: string }>(sql`SELECT
      ((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30)::text AS day`);
    const custom = saleBody({
      package: pkgBody({
        kind: 'time',
        validDays: 30,
        items: [{ serviceId, sessionsIncluded: null, priceVnd: 1_000_000 }],
      }),
    });
    for (const body of [templateSale(id), custom]) {
      const reply = await sell('owner', await newCustomer(), body);
      expect(reply.status, reply.text).toBe(201);
      const sale = customerPackageSaleSchema.parse(json(reply.text));
      expect(sale.package).toMatchObject({
        kind: 'time',
        validDays: 30,
        expiresOn: today!.day,
        totalSessions: null,
        remainingSessions: null,
      });
      expect(sale.package.items).toMatchObject([{ sessionsIncluded: null, remaining: null }]);
    }
  });

  it('links the package to the template, one package line at the sale price, debt = price', async () => {
    const id = await template(false, 'Goi mau ban');
    const customer = await newCustomer();
    const before = await debtOf(customer);
    const reply = await sell('owner', customer, templateSale(id));
    expect(reply.status, reply.text).toBe(201);
    const sale = customerPackageSaleSchema.parse(json(reply.text));
    expect(sale.package).toMatchObject({
      title: 'Goi mau ban',
      referencePriceVnd: 800_000,
      totalSessions: 7,
    });
    expect(sale.order.items).toHaveLength(1);
    expect(sale.order.items[0]).toMatchObject({
      kind: 'package',
      customerPackageId: sale.package.id,
      unitPriceVnd: 1_000_000,
    });
    const [row] = await inTenant<{ catalogId: string | null }>(
      sql`SELECT catalog_package_id::text AS "catalogId" FROM customer_packages
        WHERE id = ${sale.package.id}::uuid`,
    );
    expect(row!.catalogId).toBe(id);
    const after = await debtOf(customer);
    expect(after.orderedVnd - before.orderedVnd).toBe(1_000_000);
    expect(after.collectedVnd - before.collectedVnd).toBe(0);
    expect(after.debtVnd - before.debtVnd).toBe(1_000_000);
  });

  it('a payment without customer.payment is 403 and an archived template is 404; nothing is written', async () => {
    const id = await template();
    const archived = await template(true);
    const before = await counts();
    await withRolePerms(
      'saleB',
      {
        'customer.package': true,
        'customer.order': true,
        'customer.view': true,
        'customer.payment': false,
      },
      async () => {
        const reply = await sell(
          'saleB',
          w.k.kSale,
          templateSale(id, { payment: { amountVnd: 1_000, method: 'cash' } }),
        );
        expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
      },
    );
    expect(await counts()).toEqual(before);
    expect(codeOf(await sell('owner', w.k.kB, templateSale(archived)))).toBe('404 NOT_FOUND');
    expect(codeOf(await sell('owner', w.k.kB, templateSale(uuidv7())))).toBe('404 NOT_FOUND');
    expect(await counts()).toEqual(before);
  });
});
