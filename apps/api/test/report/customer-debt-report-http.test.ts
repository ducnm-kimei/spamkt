// S19-05b, S32-08a; invariants 1, 2, 7: real HTTP, scopes, RLS, masked names and totals of the
// customer debt report, grant balance spent on orders and the as-of day.
import { customerDebtReportSchema, maskPhonesInText } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { customerBalance } from '../../src/modules/customer/billing/customer-billing-read.repository.js';
import type { CustomerAccess } from '../../src/modules/customer/customer-scope.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import {
  bindHost,
  call,
  codeOf,
  signedIn,
  startServer,
  type Server,
} from '../support/session-http.js';

let server: Server;
beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

/** A bookable service at `branchIds` (appointments_service_fk needs branch_services). */
async function serviceAt(tx: Tx, tenantId: string, branchIds: readonly string[]) {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
    VALUES (${id}, ${tenantId}, ${`Treatment ${id}`}, 30, 0)`);
  await tx
    .insert(schema.branchServices)
    .values(branchIds.map((branchId) => ({ tenantId, branchId, serviceId: id })));
  return id;
}

/** A cancelled appointment makes the customer a member of the branch. */
const appointmentAt = (
  tx: Tx,
  t: { tenantId: string; service: string; createdBy: string },
  customerId: string,
  branchId: string,
) =>
  tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      starts_at, ends_at, blocked_until, status, source, created_by)
    VALUES (${uuidv7()}, ${t.tenantId}, ${customerId}, ${branchId}, ${t.service},
      now() + interval '1 day', now() + interval '1 day 30 minutes',
      now() + interval '1 day 30 minutes', 'cancelled', 'staff', ${t.createdBy})`);

async function ownerOrder(
  w: { tenantId: string; serviceId: string; ownerId: string },
  input: {
    customerId: string;
    branchId: string;
    price?: number;
    status?: 'active' | 'cancelled';
    cancelReason?: string;
    /** Inserts a product line (kind 'product') instead of the service line. */
    productLine?: { productId: string; quantity: number; price: number };
    createdAt?: string;
    /** The cancel time of a cancelled order; defaults to `createdAt`. */
    updatedAt?: string;
  },
): Promise<string> {
  const id = uuidv7();
  const createdAt = input.createdAt ?? new Date().toISOString();
  const status = input.status ?? 'active';
  const reason = status === 'cancelled' ? (input.cancelReason ?? 'Cancel') : null;
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO customer_orders
        (id, tenant_id, customer_id, branch_id, status, cancel_reason, version, created_by,
         created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz)`,
      [
        id,
        w.tenantId,
        input.customerId,
        input.branchId,
        status,
        reason,
        status === 'cancelled' ? 2 : 1,
        w.ownerId,
        createdAt,
        input.updatedAt ?? createdAt,
      ],
    );
    if (input.productLine) {
      await client.query(
        `INSERT INTO customer_order_items
          (id, tenant_id, order_id, kind, product_id, quantity, unit_price_vnd, created_at)
         VALUES ($1, $2, $3, 'product', $4, $5, $6, $7::timestamptz)`,
        [
          uuidv7(),
          w.tenantId,
          id,
          input.productLine.productId,
          input.productLine.quantity,
          input.productLine.price,
          createdAt,
        ],
      );
      return;
    }
    await client.query(
      `INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, service_id, unit_price_vnd, created_at)
       VALUES ($1, $2, $3, 'service', $4, $5, $6::timestamptz)`,
      [uuidv7(), w.tenantId, id, w.serviceId, input.price ?? 100_000, createdAt],
    );
  });
  return id;
}

async function ownerPayment(
  tenantId: string,
  input: {
    customerId: string;
    branchId: string;
    amountVnd: number;
    actorUserId: string;
    orderId?: string;
    createdAt?: string;
  },
): Promise<string> {
  const id = uuidv7();
  await asOwnerTenant(tenantId, (client) =>
    client.query(
      `INSERT INTO customer_payments
        (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind,
         reverses_payment_id, reason, actor_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'payment', $8, $9, $10,
               coalesce($11::timestamptz, now()))`,
      [
        id,
        tenantId,
        input.customerId,
        input.orderId ?? null,
        input.branchId,
        input.amountVnd,
        'cash',
        null,
        null,
        input.actorUserId,
        input.createdAt ?? null,
      ],
    ),
  );
  return id;
}

interface LedgerRow {
  branchId: string;
  amountVnd: number;
  actorUserId: string;
  createdAt?: string;
}

/** Balance given to a customer (kind `grant`, source `adjustment`). */
async function ownerGrant(tenantId: string, input: LedgerRow & { customerId: string }) {
  const id = uuidv7();
  await asOwnerTenant(tenantId, (client) =>
    client.query(
      `INSERT INTO customer_payments
        (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, grant_source, reason,
         actor_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, 'grant', 'grant', 'adjustment', 'Test grant', $6,
               coalesce($7::timestamptz, now()))`,
      [
        id,
        tenantId,
        input.customerId,
        input.branchId,
        input.amountVnd,
        input.actorUserId,
        input.createdAt ?? null,
      ],
    ),
  );
  return id;
}

/** Balance spent on an order: from `grantId`, or from the customer's cash when it is null. */
async function ownerCredit(
  tenantId: string,
  input: LedgerRow & { orderId: string; grantId: string | null },
) {
  const id = uuidv7();
  await asOwnerTenant(tenantId, async (client) => {
    const inserted = await client.query(
      `INSERT INTO customer_payments
        (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind, grant_id,
         actor_user_id, created_at)
       SELECT $1::uuid, o.tenant_id, o.customer_id, o.id, $4::uuid, $5::bigint, 'credit', 'credit',
              $6::uuid, $7::uuid, coalesce($8::timestamptz, now())
         FROM customer_orders o WHERE o.tenant_id = $2::uuid AND o.id = $3::uuid`,
      [
        id,
        tenantId,
        input.orderId,
        input.branchId,
        input.amountVnd,
        input.grantId,
        input.actorUserId,
        input.createdAt ?? null,
      ],
    );
    expect(inserted.rowCount).toBe(1);
  });
  return id;
}

async function fixture() {
  const tenantId = await createTestTenant(`Customer debt ${uuidv7()}`);
  const host = `customer-debt-${uuidv7()}.spa.localhost`;
  bindHost(host, tenantId);
  const signed = await Promise.all(
    ['Owner', 'Manager', 'Sale', 'ReportOnly', 'NoReports'].map((name) => signedIn(tenantId, name)),
  );
  const owner = signed[0]!;
  const manager = signed[1]!;
  const sale = signed[2]!;
  const reportOnly = signed[3]!;
  const noReports = signed[4]!;
  const [a, b] = [uuidv7(), uuidv7()];
  const ids = {
    cA: uuidv7(),
    cB: uuidv7(),
    cAB: uuidv7(),
    lan: uuidv7(),
    noName: uuidv7(),
    displayOnly: uuidv7(),
    cancelledOnly: uuidv7(),
    overpaid: uuidv7(),
    kept: uuidv7(),
    merged: uuidv7(),
    eq1: uuidv7(),
    eq2: uuidv7(),
  };
  let serviceId = '';
  await withTenant(tenantId, async (tx) => {
    const roles = await seedSystemRoles(tx, tenantId);
    await tx.execute(sql`INSERT INTO branches(id,tenant_id,name)
      VALUES (${a},${tenantId},'Branch A'),(${b},${tenantId},'Branch B')`);
    const reportOnlyRole = uuidv7();
    const noReportsRole = uuidv7();
    await tx.execute(sql`INSERT INTO roles(id,tenant_id,name) VALUES
      (${reportOnlyRole},${tenantId},'Report only'),(${noReportsRole},${tenantId},'No reports')`);
    await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
      VALUES (${tenantId},${reportOnlyRole},'report.view','all'),
             (${tenantId},${noReportsRole},'customer.view','all')`);
    for (const [who, role, branch] of [
      [owner, roles.owner, null],
      [manager, roles.manager, a],
      [sale, roles.sale, a],
      [reportOnly, reportOnlyRole, null],
      [noReports, noReportsRole, null],
    ] as const) {
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${tenantId},${who.userId},${role},${branch})`);
    }
    serviceId = await serviceAt(tx, tenantId, [a, b]);
    const source = 'manual' as const;
    await tx.insert(schema.customers).values([
      { id: ids.cA, tenantId, source, fullName: 'Customer A' },
      { id: ids.cB, tenantId, source, fullName: 'Customer B' },
      { id: ids.cAB, tenantId, source, fullName: 'Customer AB' },
      { id: ids.lan, tenantId, source, fullName: 'Lan 0901234567' },
      { id: ids.noName, tenantId, source, fullName: null, displayName: null },
      {
        id: ids.displayOnly,
        tenantId,
        source,
        fullName: null,
        displayName: 'Display Only',
      },
      { id: ids.cancelledOnly, tenantId, source, fullName: 'Cancelled Only' },
      { id: ids.overpaid, tenantId, source, fullName: 'Overpaid' },
      { id: ids.kept, tenantId, source, fullName: 'Kept' },
      { id: ids.merged, tenantId, source, fullName: 'Merged' },
      { id: ids.eq1, tenantId, source, fullName: 'Equal One' },
      { id: ids.eq2, tenantId, source, fullName: 'Equal Two' },
    ]);
    const at = { tenantId, service: serviceId, createdBy: owner.userId };
    await appointmentAt(tx, at, ids.cA, a);
    await appointmentAt(tx, at, ids.cB, b);
    await appointmentAt(tx, at, ids.cAB, a);
    await appointmentAt(tx, at, ids.cAB, b);
    await appointmentAt(tx, at, ids.lan, a);
    await appointmentAt(tx, at, ids.noName, a);
    await appointmentAt(tx, at, ids.displayOnly, a);
    await appointmentAt(tx, at, ids.cancelledOnly, a);
    await appointmentAt(tx, at, ids.overpaid, a);
    await appointmentAt(tx, at, ids.kept, a);
    await appointmentAt(tx, at, ids.eq1, a);
    await appointmentAt(tx, at, ids.eq2, a);
    await tx.execute(sql`UPDATE customers SET merged_into_id = ${ids.kept}, merged_at = now(),
      version = version + 1 WHERE id = ${ids.merged}`);
  });
  const order = (
    customerId: string,
    branchId: string,
    price = 100_000,
    status: 'active' | 'cancelled' = 'active',
    at: { createdAt?: string; updatedAt?: string } = {},
  ) =>
    ownerOrder(
      { tenantId, serviceId, ownerId: owner.userId },
      { customerId, branchId, price, status, ...at },
    );
  /** A product line of `quantity` x `price`; the retail product is created first. */
  const productOrder = async (
    customerId: string,
    branchId: string,
    line: { price: number; quantity: number },
    status: 'active' | 'cancelled' = 'active',
  ) => {
    const productId = uuidv7();
    await asOwnerTenant(tenantId, (client) =>
      client.query(
        `INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
         VALUES ($1, $2, $3, 'Serum Vitamin C', 'retail', 'cai', $4)`,
        [productId, tenantId, `R-${productId.slice(-12)}`, owner.userId],
      ),
    );
    return ownerOrder(
      { tenantId, serviceId, ownerId: owner.userId },
      { customerId, branchId, status, productLine: { productId, ...line } },
    );
  };
  const actorUserId = owner.userId;
  const payment = (
    customerId: string,
    branchId: string,
    amountVnd: number,
    more: { orderId?: string; createdAt?: string } = {},
  ) => ownerPayment(tenantId, { customerId, branchId, amountVnd, actorUserId, ...more });
  const grant = (customerId: string, amountVnd: number, createdAt?: string) =>
    ownerGrant(tenantId, {
      customerId,
      branchId: a,
      amountVnd,
      actorUserId,
      ...(createdAt === undefined ? {} : { createdAt }),
    });
  const credit = (orderId: string, grantId: string | null, amountVnd: number, createdAt?: string) =>
    ownerCredit(tenantId, {
      orderId,
      grantId,
      branchId: a,
      amountVnd,
      actorUserId,
      ...(createdAt === undefined ? {} : { createdAt }),
    });
  const get = (token = owner.token, query = '') =>
    call(
      server,
      'GET',
      host,
      query === '' ? '/reports/customer-debt' : `/reports/customer-debt?${query}`,
      token,
    );
  const parsed = async (token = owner.token, query = '') => {
    const reply = await get(token, query);
    expect(reply.status, reply.text).toBe(200);
    return customerDebtReportSchema.parse(JSON.parse(reply.text));
  };
  const ownerAccess: CustomerAccess = {
    userId: owner.userId,
    view: verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
    phone: undefined,
  };
  return {
    tenantId,
    host,
    a,
    b,
    ...ids,
    owner,
    manager,
    sale,
    reportOnly,
    noReports,
    ownerAccess,
    get,
    parsed,
    order,
    productOrder,
    payment,
    grant,
    credit,
  };
}

const EMPTY = { items: [], nextCursor: null, count: 0, totalDebtVnd: 0 };
/** The report of exactly one debtor. */
const only = (customerId: string, name: string, debtVnd: number) => ({
  items: [{ customerId, name, debtVnd }],
  nextCursor: null,
  count: 1,
  totalDebtVnd: debtVnd,
});

describe('GET /reports/customer-debt', () => {
  it('owner sees 200 no-store, debt DESC with count/total matching customerBalance', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 100_000);
    await f.order(f.cAB, f.a, 70_000);
    await f.payment(f.cAB, f.a, 20_000);
    await f.order(f.cB, f.b, 40_000);
    const reply = await f.get(f.owner.token);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const report = customerDebtReportSchema.parse(JSON.parse(reply.text));
    expect(report).toEqual({
      items: [
        { customerId: f.cA, name: 'Customer A', debtVnd: 100_000 },
        { customerId: f.cAB, name: 'Customer AB', debtVnd: 50_000 },
        { customerId: f.cB, name: 'Customer B', debtVnd: 40_000 },
      ],
      nextCursor: null,
      count: 3,
      totalDebtVnd: 190_000,
    });
    for (const item of report.items) {
      const balance = await withTenant(f.tenantId, (tx) =>
        customerBalance(tx, f.ownerAccess, item.customerId),
      );
      expect(item.debtVnd).toBe(balance.debtVnd);
    }
  });

  it('manager of branch A sees only A members; branchIds=B is empty', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 100_000);
    await f.order(f.cAB, f.a, 60_000);
    await f.order(f.cB, f.b, 40_000);
    expect(await f.parsed(f.manager.token)).toEqual({
      items: [
        { customerId: f.cA, name: 'Customer A', debtVnd: 100_000 },
        { customerId: f.cAB, name: 'Customer AB', debtVnd: 60_000 },
      ],
      nextCursor: null,
      count: 2,
      totalDebtVnd: 160_000,
    });
    expect(await f.parsed(f.manager.token, `branchIds=${f.b}`)).toEqual({
      items: [],
      nextCursor: null,
      count: 0,
      totalDebtVnd: 0,
    });
  });

  it('lists a customer in A and B once for owner and under either branch filter', async () => {
    const f = await fixture();
    await f.order(f.cAB, f.a, 75_000);
    for (const query of ['', `branchIds=${f.a}`, `branchIds=${f.b}`]) {
      expect(await f.parsed(f.owner.token, query), query).toEqual({
        items: [{ customerId: f.cAB, name: 'Customer AB', debtVnd: 75_000 }],
        nextCursor: null,
        count: 1,
        totalDebtVnd: 75_000,
      });
    }
  });

  it('sale with own report scope gets 200 with an empty list', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 50_000);
    expect(await f.parsed(f.sale.token)).toEqual({
      items: [],
      nextCursor: null,
      count: 0,
      totalDebtVnd: 0,
    });
  });

  it('returns 403 without report.view, without customer.view, or after revocation', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 50_000);
    expect(codeOf(await f.get(f.noReports.token))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await f.get(f.reportOnly.token))).toBe('403 PERMISSION_DENIED');
    expect((await f.get(f.manager.token)).status).toBe(200);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE permission_key='report.view'
        AND role_id IN (SELECT role_id FROM user_branch_roles WHERE user_id=${f.manager.userId})`),
    );
    expect(codeOf(await f.get(f.manager.token))).toBe('403 PERMISSION_DENIED');
  });

  it('keeps tenants apart: foreign branch filter is empty and numbers do not change', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 100_000);
    const before = await f.parsed(f.owner.token);
    expect(before.totalDebtVnd).toBe(100_000);
    const g = await fixture();
    await g.order(g.cB, g.b, 90_000);
    expect(await f.parsed(f.owner.token)).toEqual(before);
    expect(await g.parsed(g.owner.token)).toEqual({
      items: [{ customerId: g.cB, name: 'Customer B', debtVnd: 90_000 }],
      nextCursor: null,
      count: 1,
      totalDebtVnd: 90_000,
    });
    expect(await g.parsed(g.owner.token, `branchIds=${f.a}`)).toEqual({
      items: [],
      nextCursor: null,
      count: 0,
      totalDebtVnd: 0,
    });
  });

  it('returns an empty report when the tenant has no ledger', async () => {
    const f = await fixture();
    expect(await f.parsed(f.owner.token)).toEqual({
      items: [],
      nextCursor: null,
      count: 0,
      totalDebtVnd: 0,
    });
  });

  it('omits a cancelled order only and an overpaid customer', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 10_000);
    await f.order(f.cancelledOnly, f.a, 100_000, 'cancelled');
    await f.order(f.overpaid, f.a, 100_000);
    await f.payment(f.overpaid, f.a, 250_000);
    expect(await f.parsed(f.owner.token)).toEqual({
      items: [{ customerId: f.cA, name: 'Customer A', debtVnd: 10_000 }],
      nextCursor: null,
      count: 1,
      totalDebtVnd: 10_000,
    });
  });

  it('counts a product line as price times quantity and omits a cancelled product order', async () => {
    const f = await fixture();
    await f.productOrder(f.cA, f.a, { price: 150_000, quantity: 3 });
    await f.productOrder(f.cancelledOnly, f.a, { price: 150_000, quantity: 3 }, 'cancelled');
    await f.order(f.cAB, f.a, 300_000);
    await f.productOrder(f.cAB, f.a, { price: 150_000, quantity: 3 });
    await f.payment(f.cAB, f.a, 200_000);
    expect(await f.parsed(f.owner.token)).toEqual({
      items: [
        { customerId: f.cAB, name: 'Customer AB', debtVnd: 550_000 },
        { customerId: f.cA, name: 'Customer A', debtVnd: 450_000 },
      ],
      nextCursor: null,
      count: 2,
      totalDebtVnd: 1_000_000,
    });
  });

  it('groups a merged customer under the kept id in one row', async () => {
    const f = await fixture();
    await f.order(f.merged, f.a, 120_000);
    await f.payment(f.kept, f.a, 20_000);
    expect(await f.parsed(f.owner.token)).toEqual({
      items: [{ customerId: f.kept, name: 'Kept', debtVnd: 100_000 }],
      nextCursor: null,
      count: 1,
      totalDebtVnd: 100_000,
    });
  });

  it('pages two equal debts by customer id ASC with the same count and total', async () => {
    const f = await fixture();
    await f.order(f.eq1, f.a, 50_000);
    await f.order(f.eq2, f.a, 50_000);
    const expected = [f.eq1, f.eq2].sort();
    const first = await f.parsed(f.owner.token, 'limit=1');
    expect(first.count).toBe(2);
    expect(first.totalDebtVnd).toBe(100_000);
    expect(first.items).toHaveLength(1);
    expect(first.items[0]!.customerId).toBe(expected[0]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await f.parsed(
      f.owner.token,
      `limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`,
    );
    expect(second.count).toBe(2);
    expect(second.totalDebtVnd).toBe(100_000);
    expect(second.items).toHaveLength(1);
    expect(second.items[0]!.customerId).toBe(expected[1]);
    expect(second.nextCursor).toBeNull();
  });

  it('refuses malformed cursor, limit and extra date keys with 400', async () => {
    const f = await fixture();
    for (const query of ['cursor=abc', 'limit=0', 'limit=51', 'from=2026-01-01', 'asOf=abc']) {
      expect(codeOf(await f.get(f.owner.token, query)), query).toBe('400 BAD_REQUEST');
    }
  });

  it('masks phones in names, shows a null name, and falls back to displayName', async () => {
    const f = await fixture();
    await f.order(f.lan, f.a, 30_000);
    await f.order(f.noName, f.a, 20_000);
    await f.order(f.displayOnly, f.a, 15_000);
    const reply = await f.get(f.owner.token);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.text).not.toContain('0901234567');
    const report = customerDebtReportSchema.parse(JSON.parse(reply.text));
    const byId = new Map(report.items.map((item) => [item.customerId, item] as const));
    expect(byId.get(f.lan)?.name).toBe(maskPhonesInText('Lan 0901234567'));
    expect(byId.get(f.noName)?.name).toBeNull();
    expect(byId.get(f.displayOnly)?.name).toBe('Display Only');
    expect(report.count).toBe(3);
    expect(report.totalDebtVnd).toBe(65_000);
  });

  it('names debtors by alias, else code and name, with the code unmasked (S35-01e)', async () => {
    const f = await fixture();
    for (const id of [f.cA, f.cAB, f.lan, f.displayOnly, f.noName]) await f.order(id, f.a, 30_000);
    await f.order(f.cB, f.b, 30_000);
    await f.order(f.merged, f.a, 30_000);
    await asOwnerTenant(f.tenantId, async (client) => {
      for (const [id, nickname, code] of [
        [f.cA, null, 'KH-A'],
        [f.cAB, 'Chi AB', 'KH-AB'],
        [f.lan, null, 'KH-LAN'],
        [f.displayOnly, null, 'KH-D'],
        [f.noName, null, 'KH-N'],
        [f.cB, null, 'KH-ONLY-B'],
        [f.kept, null, 'KH-K'],
        [f.merged, 'Source alias', 'KH-SRC'],
      ] as const)
        await client.query(`UPDATE customers SET nickname = $2, customer_code = $3 WHERE id = $1`, [
          id,
          nickname,
          code,
        ]);
    });
    const byId = async (token: string) =>
      Object.fromEntries((await f.parsed(token)).items.map((i) => [i.customerId, i.name]));
    const inA = {
      [f.cA]: 'KH-A - Customer A',
      [f.cAB]: 'Chi AB',
      [f.lan]: `KH-LAN - ${maskPhonesInText('Lan 0901234567')}`,
      [f.displayOnly]: 'KH-D - Display Only',
      [f.noName]: 'KH-N',
      [f.kept]: 'KH-K - Kept',
    };
    expect(await byId(f.owner.token)).toEqual({ ...inA, [f.cB]: 'KH-ONLY-B - Customer B' });
    // The manager of branch A never gets the branch B debtor, its code included.
    expect(await byId(f.manager.token)).toEqual(inA);
    expect((await f.get(f.manager.token)).text).not.toContain('KH-ONLY-B');
    expect((await f.get(f.owner.token)).text).not.toContain('KH-SRC');
  });
});

describe('GET /reports/customer-debt: grant balance spent on orders', () => {
  it('omits a customer whose order is fully paid from a grant', async () => {
    const f = await fixture();
    const order = await f.order(f.cA, f.a, 30_000);
    await f.credit(order, await f.grant(f.cA, 30_000), 30_000);
    expect(await f.parsed()).toEqual(EMPTY);
  });

  it('subtracts grant spend and payments, matching customerBalance', async () => {
    const f = await fixture();
    const order = await f.order(f.cA, f.a, 100_000);
    await f.credit(order, await f.grant(f.cA, 30_000), 30_000);
    await f.payment(f.cA, f.a, 20_000, { orderId: order });
    expect(await f.parsed()).toEqual(only(f.cA, 'Customer A', 50_000));
    const balance = await withTenant(f.tenantId, (tx) => customerBalance(tx, f.ownerAccess, f.cA));
    expect(balance.debtVnd).toBe(50_000);
  });

  it('does not subtract cash credit twice', async () => {
    const f = await fixture();
    const order = await f.order(f.cA, f.a, 100_000);
    await f.payment(f.cA, f.a, 40_000);
    await f.credit(order, null, 40_000);
    expect(await f.parsed()).toEqual(only(f.cA, 'Customer A', 60_000));
  });

  it('ignores grant spend on a cancelled order', async () => {
    const f = await fixture();
    const cancelled = await f.order(f.cA, f.a, 30_000, 'cancelled');
    await f.credit(cancelled, await f.grant(f.cA, 30_000), 30_000);
    await f.order(f.cA, f.a, 10_000);
    expect(await f.parsed()).toEqual(only(f.cA, 'Customer A', 10_000));
  });

  it('counts a grant of the merged profile spent on an order of the kept one', async () => {
    const f = await fixture();
    const order = await f.order(f.kept, f.a, 50_000);
    await f.credit(order, await f.grant(f.merged, 20_000), 20_000);
    expect(await f.parsed()).toEqual(only(f.kept, 'Kept', 30_000));
  });
});

describe('GET /reports/customer-debt?asOf', () => {
  const DEC_5 = '2026-12-05T03:00:00.000Z';
  const DEC_12 = '2026-12-12T03:00:00.000Z';
  const DEC_15 = '2026-12-15T03:00:00.000Z';

  it('leaves out a payment made after the day', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 100_000, 'active', { createdAt: DEC_5 });
    await f.payment(f.cA, f.a, 40_000, { createdAt: DEC_12 });
    const owner = f.owner.token;
    expect(await f.parsed(owner, 'asOf=2026-12-10')).toEqual(only(f.cA, 'Customer A', 100_000));
    expect(await f.parsed(owner, 'asOf=2026-12-12')).toEqual(only(f.cA, 'Customer A', 60_000));
    expect(await f.parsed(owner)).toEqual(only(f.cA, 'Customer A', 60_000));
  });

  it('counts an order until the day it was cancelled', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 50_000, 'cancelled', { createdAt: DEC_5, updatedAt: DEC_15 });
    const owner = f.owner.token;
    expect(await f.parsed(owner, 'asOf=2026-12-10')).toEqual(only(f.cA, 'Customer A', 50_000));
    expect(await f.parsed(owner, 'asOf=2026-12-15')).toEqual(EMPTY);
  });

  it('leaves out grant spend made after the day', async () => {
    const f = await fixture();
    const order = await f.order(f.cA, f.a, 30_000, 'active', { createdAt: DEC_5 });
    await f.credit(order, await f.grant(f.cA, 30_000, DEC_5), 30_000, DEC_12);
    expect(await f.parsed(f.owner.token, 'asOf=2026-12-10')).toEqual(
      only(f.cA, 'Customer A', 30_000),
    );
    expect(await f.parsed()).toEqual(EMPTY);
  });

  it('ends the day at midnight in Vietnam', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 1_000, 'active', { createdAt: '2026-12-10T16:59:59.999Z' });
    await f.order(f.cA, f.a, 2_000, 'active', { createdAt: '2026-12-10T17:00:00.000Z' });
    const owner = f.owner.token;
    expect(await f.parsed(owner, 'asOf=2026-12-10')).toEqual(only(f.cA, 'Customer A', 1_000));
    expect(await f.parsed(owner, 'asOf=2026-12-11')).toEqual(only(f.cA, 'Customer A', 3_000));
  });

  it('answers a future day with the current debt', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 100_000);
    await f.payment(f.cA, f.a, 40_000);
    const now = await f.parsed();
    expect(now).toEqual(only(f.cA, 'Customer A', 60_000));
    expect(await f.parsed(f.owner.token, 'asOf=2100-01-01')).toEqual(now);
  });

  it('keeps the branch scope: manager of A never sees a customer of B only', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 10_000, 'active', { createdAt: DEC_5 });
    await f.order(f.cB, f.b, 40_000, 'active', { createdAt: DEC_5 });
    const manager = f.manager.token;
    expect(await f.parsed(manager, 'asOf=2026-12-10')).toEqual(only(f.cA, 'Customer A', 10_000));
    expect(await f.parsed(manager, `asOf=2026-12-10&branchIds=${f.b}`)).toEqual(EMPTY);
  });

  it('keeps tenants apart', async () => {
    const f = await fixture();
    await f.order(f.cA, f.a, 10_000, 'active', { createdAt: DEC_5 });
    const g = await fixture();
    const order = await g.order(g.cA, g.a, 90_000, 'active', { createdAt: DEC_5 });
    await g.credit(order, await g.grant(g.cA, 20_000, DEC_5), 20_000, DEC_5);
    expect(await f.parsed(f.owner.token, 'asOf=2026-12-10')).toEqual(
      only(f.cA, 'Customer A', 10_000),
    );
    expect(await g.parsed(g.owner.token, 'asOf=2026-12-10')).toEqual(
      only(g.cA, 'Customer A', 70_000),
    );
  });

  it('pages equal debts with the same count and total', async () => {
    const f = await fixture();
    for (const id of [f.eq1, f.eq2]) {
      await f.order(id, f.a, 50_000, 'active', { createdAt: DEC_5 });
      await f.payment(id, f.a, 50_000, { createdAt: DEC_12 });
    }
    const expected = [f.eq1, f.eq2].sort();
    const query = 'limit=1&asOf=2026-12-10';
    const first = await f.parsed(f.owner.token, query);
    expect(first.items.map((item) => item.customerId)).toEqual([expected[0]]);
    expect(first).toMatchObject({ count: 2, totalDebtVnd: 100_000 });
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await f.parsed(
      f.owner.token,
      `${query}&cursor=${encodeURIComponent(first.nextCursor!)}`,
    );
    expect(second.items.map((item) => item.customerId)).toEqual([expected[1]]);
    expect(second).toMatchObject({ count: 2, totalDebtVnd: 100_000, nextCursor: null });
  });
});
