// S19-02c: scoped reads over the customer billing ledger (orders, payments, balance, revenue,
// debtors). Runs against real spa_app/RLS inside withTenant; covers cursor lists, merged lineage,
// Vietnam day boundaries, reversal attribution, scopes and cross-tenant isolation.
import * as shared from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import {
  listBranchOrders,
  listOrders,
  listPayments,
  readOrder,
  customerBalance,
  decodeBillingCursor,
  encodeBillingCursor,
} from '../../src/modules/customer/billing/customer-billing-read.repository.js';
import {
  decodeDebtCursor,
  debtorsPage,
  revenueByBranchAndStaff,
} from '../../src/modules/customer/billing/customer-billing-reports.repository.js';
import { closeGrant } from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import {
  type BillingWriteAccess,
  billingWriteAccessOf,
  cancelOrder,
  insertOrder,
  recordPayment,
  reversePayment,
} from '../../src/modules/customer/billing/customer-billing.repository.js';
import {
  type CustomerAccess,
  customerAccessOf,
} from '../../src/modules/customer/customer-scope.js';
import { type ScopeAccess, verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import * as bal from './customer-balance-fixture.js';

afterAll(closeDatabase);

const scope = (patch: Partial<shared.Scope>): shared.Scope =>
  verifiedScope({ all: false, branchIds: [], assigned: false, own: false, ...patch });
const serviceItem = (serviceId: string, unitPriceVnd: number) => ({
  kind: 'service' as const,
  serviceId,
  unitPriceVnd,
});
/** ASCII order matches PostgreSQL uuid/text ordering for canonical lowercase ids and timestamps. */
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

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

interface World {
  tenantId: string;
  B: string;
  C: string;
  sale: string;
  other: string;
  serviceId: string;
  archivedServiceId: string;
  kB: string;
  kC: string;
  assigned: string;
  kept: string;
  merged: string;
  zero: string;
  negative: string;
}

/** Two branches, two staff, active/archived services, B/C members, an assigned customer, a
 * merged pair and two extra customers with no branch tie (for zero/negative debt cases). */
async function world(): Promise<World> {
  const tenantId = await createTestTenant(`Billing read ${uuidv7()}`);
  const [B, C, sale, other, kB, kC, assigned, kept, merged, zero, negative] = Array.from(
    { length: 11 },
    () => uuidv7(),
  ) as [string, string, string, string, string, string, string, string, string, string, string];
  const archivedServiceId = uuidv7();
  let serviceId = '';
  await withTenant(tenantId, async (tx) => {
    await tx.insert(schema.branches).values([
      { id: B, tenantId, name: 'Alpha' },
      { id: C, tenantId, name: 'Beta' },
    ]);
    await tx.insert(schema.users).values([
      { id: sale, tenantId, fullName: 'Sale One', email: `${sale}@spa.vn`, status: 'active' },
      { id: other, tenantId, fullName: 'Sale Two', email: `${other}@spa.vn`, status: 'active' },
    ]);
    await tx.insert(schema.customers).values(
      [kB, kC, assigned, kept, merged, zero, negative].map((id) => ({
        id,
        tenantId,
        source: 'manual' as const,
      })),
    );
    await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      VALUES (${tenantId}, ${assigned}, ${sale}, 'sale')`);
    serviceId = await serviceAt(tx, tenantId, [B, C]);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes,
        status, archived_at)
      VALUES (${archivedServiceId}, ${tenantId}, 'Old treatment', 30, 0, 'archived', now())`);
    const t = { tenantId, service: serviceId, createdBy: sale };
    await appointmentAt(tx, t, kB, B);
    await appointmentAt(tx, t, kC, C);
    await appointmentAt(tx, t, merged, B);
    await tx.execute(sql`UPDATE customers SET merged_into_id = ${kept}, merged_at = now(),
      version = version + 1 WHERE id = ${merged}`);
  });
  return {
    tenantId,
    B,
    C,
    sale,
    other,
    serviceId,
    archivedServiceId,
    kB,
    kC,
    assigned,
    kept,
    merged,
    zero,
    negative,
  };
}

function writeAccess(w: World, userId = w.sale): BillingWriteAccess {
  return billingWriteAccessOf(
    {
      isOwner: false,
      permissions: {
        'customer.view': scope({ all: true }),
        'customer.order': scope({ all: true }),
        'customer.payment': scope({ all: true }),
      },
    },
    userId,
    'customer.order',
  );
}

const customerAccess = (
  w: World,
  patch: Partial<shared.Scope> = { all: true },
  branchFilter?: readonly string[],
  userId = w.sale,
): CustomerAccess => ({
  userId,
  view: scope(patch),
  phone: undefined,
  branchFilter,
});

const reportAccess = (
  w: World,
  patch: Partial<shared.Scope> = { all: true },
  branchFilter?: readonly string[],
  userId = w.sale,
): ScopeAccess => ({ userId, scope: scope(patch), branchFilter });

async function seedOrder(
  w: World,
  customerId: string,
  branchId: string,
  price = 100_000,
  serviceId = w.serviceId,
) {
  return withTenant(w.tenantId, async (tx) => {
    const result = await insertOrder(tx, writeAccess(w), {
      customerId,
      branchId,
      items: [serviceItem(serviceId, price)],
    });
    if (!result.ok) throw new Error(`seed order failed: ${result.code}`);
    return result.orderId;
  });
}

async function seedPayment(
  w: World,
  customerId: string,
  branchId: string,
  amountVnd = 50_000,
  orderId: string | null = null,
) {
  return withTenant(w.tenantId, async (tx) => {
    const result = await recordPayment(tx, writeAccess(w), {
      customerId,
      orderId,
      branchId,
      amountVnd,
      method: 'cash',
    });
    if (!result.ok) throw new Error(`seed payment failed: ${result.code}`);
    return result.paymentId;
  });
}

async function seedReversal(
  w: World,
  customerId: string,
  paymentId: string,
  reason = 'Mistake',
  userId = w.sale,
) {
  return withTenant(w.tenantId, async (tx) => {
    const result = await reversePayment(tx, writeAccess(w, userId), {
      customerId,
      paymentId,
      reason,
    });
    if (!result.ok) throw new Error(`seed reversal failed: ${result.code}`);
    return result.reversalId;
  });
}

async function seedCancel(w: World, customerId: string, orderId: string, reason = 'Cancel') {
  await withTenant(w.tenantId, async (tx) => {
    const result = await cancelOrder(tx, writeAccess(w), { customerId, orderId, reason });
    if (!result.ok) throw new Error(`cancel failed: ${result.code}`);
  });
}

/** A retail product of the tenant, written by the schema owner. */
async function ownerRetailProduct(w: World, name = 'Serum Vitamin C'): Promise<string> {
  const id = uuidv7();
  await asOwnerTenant(w.tenantId, (client) =>
    client.query(
      `INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
       VALUES ($1, $2, $3, $4, 'retail', 'cai', $5)`,
      [id, w.tenantId, `R-${id.slice(-12)}`, name, w.sale],
    ),
  );
  return id;
}

/** Orders and payments with a fixed created_at must be seeded by the schema owner. */
async function ownerOrder(
  w: World,
  input: {
    customerId: string;
    branchId: string;
    createdAt: string;
    price?: number;
    serviceId?: string;
    status?: 'active' | 'cancelled';
    cancelReason?: string;
    createdBy?: string;
    /** Inserts a product line (kind 'product') instead of the service line. */
    productLine?: { productId: string; quantity: number; price: number };
  },
): Promise<string> {
  const id = uuidv7();
  const status = input.status ?? 'active';
  const reason = status === 'cancelled' ? (input.cancelReason ?? 'Cancel') : null;
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO customer_orders
        (id, tenant_id, customer_id, branch_id, status, cancel_reason, version, created_by,
         created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $9::timestamptz)`,
      [
        id,
        w.tenantId,
        input.customerId,
        input.branchId,
        status,
        reason,
        status === 'cancelled' ? 2 : 1,
        input.createdBy ?? w.sale,
        input.createdAt,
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
          input.createdAt,
        ],
      );
      return;
    }
    await client.query(
      `INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, service_id, unit_price_vnd, created_at)
       VALUES ($1, $2, $3, 'service', $4, $5, $6::timestamptz)`,
      [
        uuidv7(),
        w.tenantId,
        id,
        input.serviceId ?? w.serviceId,
        input.price ?? 100_000,
        input.createdAt,
      ],
    );
  });
  return id;
}

async function ownerPayment(
  w: World,
  input: {
    customerId: string;
    branchId: string;
    amountVnd: number;
    createdAt: string;
    orderId?: string | null;
    method?: shared.CustomerPaymentMethod;
    kind?: shared.CustomerPaymentKind;
    reversesPaymentId?: string | null;
    reason?: string;
    actorUserId?: string;
  },
): Promise<string> {
  const id = uuidv7();
  const kind = input.kind ?? 'payment';
  const reverses = kind === 'reversal' ? (input.reversesPaymentId ?? null) : null;
  const reason = kind === 'reversal' ? (input.reason ?? 'Reverse') : null;
  await asOwnerTenant(w.tenantId, (client) =>
    client.query(
      `INSERT INTO customer_payments
        (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind,
         reverses_payment_id, reason, actor_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz)`,
      [
        id,
        w.tenantId,
        input.customerId,
        input.orderId ?? null,
        input.branchId,
        input.amountVnd,
        input.method ?? 'cash',
        kind,
        reverses,
        reason,
        input.actorUserId ?? w.sale,
        input.createdAt,
      ],
    ),
  );
  return id;
}

async function queryIn<T extends Record<string, unknown>>(tenantId: string, statement: SQL) {
  return withTenant(tenantId, async (tx) => (await tx.execute<T>(statement)).rows);
}
const query = <T extends Record<string, unknown>>(w: World, statement: SQL) =>
  queryIn<T>(w.tenantId, statement);

async function expectFailure(run: () => Promise<unknown>, status: number, code: string) {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(AppException);
    expect(error).toMatchObject({ code });
    if (error instanceof AppException) expect(error.getStatus()).toBe(status);
    return;
  }
  throw new Error('EXPECTED_FAILURE');
}

describe('billing cursors', () => {
  it('round-trips a billing cursor and rejects malformed instants and ids', () => {
    const id = uuidv7();
    const at = '2026-12-10T10:00:00.123456Z';
    const encoded = encodeBillingCursor(at, id);
    expect(encoded).toBe(Buffer.from(`${at}|${id}`).toString('base64url'));
    expect(decodeBillingCursor(encoded)).toEqual({ at, id });
    expect(decodeBillingCursor(encodeBillingCursor(at, id.toUpperCase()))).toEqual({ at, id });
    const encode = (text: string) => Buffer.from(text).toString('base64url');
    for (const bad of [
      '',
      encode(`${at}|${id}|extra`),
      encode(`2026-12-10T10:00:00.12345Z|${id}`),
      encode(`2026-02-31T00:00:00.000000Z|${id}`),
      encode(`2026-12-10T10:00:00.123456Z|not-a-uuid`),
      encode(`0999-12-10T10:00:00.123456Z|${id}`),
    ]) {
      expect(decodeBillingCursor(bad), bad).toBeUndefined();
    }
  });

  it('decodes a valid debt cursor and rejects malformed ones', () => {
    const id = uuidv7();
    const encode = (text: string) => Buffer.from(text).toString('base64url');
    expect(decodeDebtCursor(encode(`50000|${id}`))).toEqual({ debtVnd: 50_000, customerId: id });
    expect(decodeDebtCursor(encode(`50000|${id.toUpperCase()}`))).toEqual({
      debtVnd: 50_000,
      customerId: id,
    });
    for (const bad of [
      '',
      'not-base64-cursor',
      encode(`50000|${id}|extra`),
      encode(`50000|not-a-uuid`),
      encode(`0|${id}`),
      encode(`-50000|${id}`),
      encode(`050000|${id}`),
      encode(`abc|${id}`),
      encode(`50000|${id.replaceAll('-', '')}`),
    ]) {
      expect(decodeDebtCursor(bad), bad).toBeUndefined();
    }
  });
});

describe('billing read lists and balance', () => {
  it('pages orders by (created_at DESC, id DESC) across microseconds and identical timestamps', async () => {
    const w = await world();
    const access = customerAccess(w);
    const times = [
      '2026-12-10T10:00:00.123001Z',
      '2026-12-10T10:00:00.123002Z',
      '2026-12-10T10:00:00.500000Z',
      '2026-12-10T10:00:00.500000Z',
      '2026-12-10T10:00:00.900000Z',
    ];
    const seeded: { id: string; createdAt: string }[] = [];
    for (const createdAt of times) {
      const id = await ownerOrder(w, { customerId: w.kB, branchId: w.B, createdAt });
      seeded.push({ id, createdAt });
    }
    const expected = [...seeded]
      .sort((a, b) => cmp(b.createdAt, a.createdAt) || cmp(b.id, a.id))
      .map((row) => row.id);
    const seen: string[] = [];
    const seenTimes: string[] = [];
    let after: string | undefined;
    let pages = 0;
    for (;;) {
      const result = await withTenant(w.tenantId, (tx) =>
        listOrders(tx, access, w.kB, {
          after: after === undefined ? undefined : decodeBillingCursor(after),
          limit: 2,
        }),
      );
      pages += 1;
      seen.push(...result.items.map((item) => item.id));
      seenTimes.push(...result.items.map((item) => item.createdAt));
      expect(result.items.length).toBeLessThanOrEqual(2);
      if (result.nextCursor === null) break;
      const decoded = decodeBillingCursor(result.nextCursor);
      const last = result.items[result.items.length - 1]!;
      expect(decoded).toEqual({ at: last.createdAt, id: last.id });
      after = result.nextCursor;
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(5);
    expect(seenTimes.sort()).toEqual([...times].sort());
  });

  it('pages payments by (created_at DESC, id DESC) across microseconds and identical timestamps', async () => {
    const w = await world();
    const access = customerAccess(w);
    const times = [
      '2026-12-10T10:00:00.123001Z',
      '2026-12-10T10:00:00.123002Z',
      '2026-12-10T10:00:00.500000Z',
      '2026-12-10T10:00:00.500000Z',
      '2026-12-10T10:00:00.900000Z',
    ];
    const seeded: { id: string; createdAt: string }[] = [];
    for (const [index, createdAt] of times.entries()) {
      const id = await ownerPayment(w, {
        customerId: w.kB,
        branchId: w.B,
        amountVnd: 1_000 + index,
        createdAt,
      });
      seeded.push({ id, createdAt });
    }
    const expected = [...seeded]
      .sort((a, b) => cmp(b.createdAt, a.createdAt) || cmp(b.id, a.id))
      .map((row) => row.id);
    const seen: string[] = [];
    let after: string | undefined;
    let pages = 0;
    for (;;) {
      const result = await withTenant(w.tenantId, (tx) =>
        listPayments(tx, access, w.kB, {
          after: after === undefined ? undefined : decodeBillingCursor(after),
          limit: 2,
        }),
      );
      pages += 1;
      seen.push(...result.items.map((item) => item.id));
      expect(result.items.length).toBeLessThanOrEqual(2);
      if (result.nextCursor === null) break;
      const decoded = decodeBillingCursor(result.nextCursor);
      const last = result.items[result.items.length - 1]!;
      expect(decoded).toEqual({ at: last.createdAt, id: last.id });
      after = result.nextCursor;
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(5);
  });

  it('lists cancelled orders, archived service names and package lines', async () => {
    const w = await world();
    const access = customerAccess(w);
    const activeId = await seedOrder(w, w.kB, w.B, 100_000);
    const packageId = uuidv7();
    await withTenant(w.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
        VALUES (${packageId}, ${w.tenantId}, ${w.kB}, 'Package', ${w.sale})`);
      await tx.execute(sql`INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
        VALUES (${uuidv7()}, ${w.tenantId}, ${activeId}, 'service', ${w.archivedServiceId}, 50000)`);
      await tx.execute(sql`INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, customer_package_id, unit_price_vnd)
        VALUES (${uuidv7()}, ${w.tenantId}, ${activeId}, 'package', ${packageId}, 20000)`);
    });
    const cancelledId = await seedOrder(w, w.kB, w.B, 200_000);
    await seedCancel(w, w.kB, cancelledId, 'Duplicate');
    const { items } = await withTenant(w.tenantId, (tx) =>
      listOrders(tx, access, w.kB, { limit: 10 }),
    );
    expect(items.map((o) => o.id).sort()).toEqual([activeId, cancelledId].sort());
    const active = items.find((o) => o.id === activeId)!;
    expect(active).toMatchObject({
      branchId: w.B,
      branchName: 'Alpha',
      status: 'active',
      cancelReason: null,
      version: 1,
      createdBy: w.sale,
      createdByName: 'Sale One',
      totalVnd: 170_000,
    });
    expect(active.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(active.items).toHaveLength(3);
    expect(active.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: expect.any(String),
          kind: 'service',
          serviceId: w.serviceId,
          serviceName: expect.stringMatching(/^Treatment /),
          customerPackageId: null,
          unitPriceVnd: 100_000,
        }),
        expect.objectContaining({
          id: expect.any(String),
          kind: 'service',
          serviceId: w.archivedServiceId,
          serviceName: 'Old treatment',
          customerPackageId: null,
          unitPriceVnd: 50_000,
        }),
        expect.objectContaining({
          id: expect.any(String),
          kind: 'package',
          serviceId: null,
          serviceName: null,
          customerPackageId: packageId,
          packageTitle: 'Package',
          unitPriceVnd: 20_000,
        }),
      ]),
    );
    const cancelled = items.find((o) => o.id === cancelledId)!;
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      cancelReason: 'Duplicate',
      version: 2,
      totalVnd: 200_000,
    });
  });

  it('returns payment fields and marks the reversed payment', async () => {
    const w = await world();
    const access = customerAccess(w);
    const orderId = await seedOrder(w, w.kB, w.B, 100_000);
    const orderPayment = await withTenant(w.tenantId, async (tx) => {
      const result = await recordPayment(tx, writeAccess(w), {
        customerId: w.kB,
        orderId,
        branchId: w.B,
        amountVnd: 100_000,
        method: 'cash',
      });
      if (!result.ok) throw new Error(`payment failed: ${result.code}`);
      return result.paymentId;
    });
    const general = await seedPayment(w, w.kB, w.B, 50_000);
    const reversal = await seedReversal(w, w.kB, general, 'Wrong amount');
    const { items } = await withTenant(w.tenantId, (tx) =>
      listPayments(tx, access, w.kB, { limit: 10 }),
    );
    expect(items).toHaveLength(3);
    const byId = new Map(items.map((item) => [item.id, item] as const));
    expect(byId.get(orderPayment)).toMatchObject({
      orderId,
      branchId: w.B,
      branchName: 'Alpha',
      amountVnd: 100_000,
      method: 'cash',
      kind: 'payment',
      reversesPaymentId: null,
      reason: null,
      actorUserId: w.sale,
      actorName: 'Sale One',
      reversed: false,
    });
    expect(byId.get(general)).toMatchObject({
      orderId: null,
      amountVnd: 50_000,
      kind: 'payment',
      reversed: true,
    });
    expect(byId.get(reversal)).toMatchObject({
      orderId: null,
      amountVnd: 50_000,
      method: 'cash',
      kind: 'reversal',
      reversesPaymentId: general,
      reason: 'Wrong amount',
      actorUserId: w.sale,
      actorName: 'Sale One',
      reversed: false,
    });
    for (const item of items) {
      expect(item.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    }
  });

  it('lists a cancelled order and excludes it from the balance', async () => {
    const w = await world();
    const access = customerAccess(w);
    const activeId = await seedOrder(w, w.kB, w.B, 100_000);
    const cancelledId = await seedOrder(w, w.kB, w.B, 200_000);
    await seedCancel(w, w.kB, cancelledId, 'Duplicate');
    await seedPayment(w, w.kB, w.B, 30_000);
    const listed = await withTenant(w.tenantId, (tx) =>
      listOrders(tx, access, w.kB, { limit: 10 }),
    );
    expect(listed.items.map((o) => o.id)).toContain(activeId);
    expect(listed.items.map((o) => o.id)).toContain(cancelledId);
    const balance = await withTenant(w.tenantId, (tx) => customerBalance(tx, access, w.kB));
    expect(balance).toEqual({
      orderedVnd: 100_000,
      collectedVnd: 30_000,
      debtVnd: 70_000,
      creditVnd: 0,
      creditAvailableVnd: 30_000,
      cashCreditVnd: 30_000,
      grantCreditVnd: 0,
      grantAppliedVnd: 0,
      grants: [],
    });
  });

  it('equals customerDebt with two orders, a general payment and a reversal', async () => {
    const w = await world();
    const access = customerAccess(w);
    const orderA = await seedOrder(w, w.kB, w.B, 100_000);
    const orderB = await seedOrder(w, w.kB, w.B, 200_000);
    await seedCancel(w, w.kB, orderB, 'Duplicate');
    await seedPayment(w, w.kB, w.B, 30_000);
    const linked = await seedPayment(w, w.kB, w.B, 50_000, orderA);
    await seedReversal(w, w.kB, linked, 'Mistake');
    const expected = shared.customerDebt(
      [
        { status: 'active', items: [{ unitPriceVnd: 100_000 }] },
        { status: 'cancelled', items: [{ unitPriceVnd: 200_000 }] },
      ],
      [
        { kind: 'payment', amountVnd: 30_000 },
        { kind: 'payment', amountVnd: 50_000 },
        { kind: 'reversal', amountVnd: 50_000 },
      ],
    );
    expect(expected.debtVnd).toBe(70_000);
    const balance = await withTenant(w.tenantId, (tx) => customerBalance(tx, access, w.kB));
    expect(balance).toEqual({
      ...expected,
      creditAvailableVnd: 30_000,
      cashCreditVnd: 30_000,
      grantCreditVnd: 0,
      grantAppliedVnd: 0,
      grants: [],
    });
  });

  it('totals product lines as price times quantity and exposes product fields (S25-02b)', async () => {
    const w = await world();
    const access = customerAccess(w);
    const productId = await ownerRetailProduct(w);
    const createdAt = '2026-12-11T10:00:00.000000Z';
    const line = { productId, quantity: 3, price: 150_000 };
    const orderId = await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt,
      productLine: line,
    });
    const order = await withTenant(w.tenantId, (tx) => readOrder(tx, orderId));
    expect(order.totalVnd).toBe(450_000);
    expect(order.items).toEqual([
      expect.objectContaining({
        kind: 'product',
        productId,
        productName: 'Serum Vitamin C',
        serviceId: null,
        customerPackageId: null,
        unitPriceVnd: 150_000,
        quantity: 3,
      }),
    ]);
    expect(Object.keys(order.items[0]!)).not.toContain('costTotalVnd');
    const listed = await withTenant(w.tenantId, (tx) =>
      listOrders(tx, access, w.kB, { limit: 10 }),
    );
    expect(listed.items.find((o) => o.id === orderId)?.totalVnd).toBe(450_000);
    await seedPayment(w, w.kB, w.B, 100_000);
    const balance = await withTenant(w.tenantId, (tx) => customerBalance(tx, access, w.kB));
    expect(balance).toEqual({
      orderedVnd: 450_000,
      collectedVnd: 100_000,
      debtVnd: 350_000,
      creditVnd: 0,
      creditAvailableVnd: 100_000,
      cashCreditVnd: 100_000,
      grantCreditVnd: 0,
      grantAppliedVnd: 0,
      grants: [],
    });
  });

  it('adds a service line and a product line, and drops a cancelled product order', async () => {
    const w = await world();
    const access = customerAccess(w);
    const productId = await ownerRetailProduct(w);
    const createdAt = '2026-12-11T10:00:00.000000Z';
    await ownerOrder(w, { customerId: w.kB, branchId: w.B, createdAt, price: 300_000 });
    await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt,
      productLine: { productId, quantity: 3, price: 150_000 },
    });
    const cancelled = await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt,
      productLine: { productId, quantity: 3, price: 150_000 },
    });
    await seedPayment(w, w.kB, w.B, 200_000);
    const before = await withTenant(w.tenantId, (tx) => customerBalance(tx, access, w.kB));
    expect(before.debtVnd).toBe(1_000_000);
    const result = await withTenant(w.tenantId, (tx) =>
      cancelOrder(tx, writeAccess(w), {
        customerId: w.kB,
        orderId: cancelled,
        reason: 'Duplicate',
      }),
    );
    expect(result).toMatchObject({ ok: true, totalVnd: 450_000 });
    const after = await withTenant(w.tenantId, (tx) => customerBalance(tx, access, w.kB));
    expect(after).toEqual({
      orderedVnd: 750_000,
      collectedVnd: 200_000,
      debtVnd: 550_000,
      creditVnd: 0,
      creditAvailableVnd: 200_000,
      cashCreditVnd: 200_000,
      grantCreditVnd: 0,
      grantAppliedVnd: 0,
      grants: [],
    });
  });

  it('gives an overpaid customer negative debt and positive credit', async () => {
    const w = await world();
    const access = customerAccess(w);
    const orderId = await seedOrder(w, w.kB, w.B, 100_000);
    await seedPayment(w, w.kB, w.B, 250_000, orderId);
    const expected = shared.customerDebt(
      [{ status: 'active', items: [{ unitPriceVnd: 100_000 }] }],
      [{ kind: 'payment', amountVnd: 250_000 }],
    );
    expect(expected.debtVnd).toBe(-150_000);
    expect(expected.creditVnd).toBe(150_000);
    const balance = await withTenant(w.tenantId, (tx) => customerBalance(tx, access, w.kB));
    expect(balance).toEqual({
      ...expected,
      creditAvailableVnd: 150_000,
      cashCreditVnd: 150_000,
      grantCreditVnd: 0,
      grantAppliedVnd: 0,
      grants: [],
    });
  });

  it('lists and sums a merged profile under both ids and shows only the kept id in debtors', async () => {
    const w = await world();
    const access = customerAccess(w);
    const keptOrder = await seedOrder(w, w.kept, w.B, 100_000);
    const mergedOrder = await ownerOrder(w, {
      customerId: w.merged,
      branchId: w.B,
      createdAt: '2026-12-10T09:00:00.000001Z',
      price: 150_000,
    });
    const keptPayment = await seedPayment(w, w.kept, w.B, 30_000);
    const mergedPayment = await withTenant(w.tenantId, async (tx) => {
      const result = await recordPayment(tx, writeAccess(w), {
        customerId: w.kept,
        orderId: mergedOrder,
        branchId: w.B,
        amountVnd: 50_000,
        method: 'cash',
      });
      if (!result.ok || result.customerId !== w.merged) {
        throw new Error('merged payment fixture failed');
      }
      return result.paymentId;
    });
    for (const id of [w.kept, w.merged]) {
      const orders = await withTenant(w.tenantId, (tx) =>
        listOrders(tx, access, id, { limit: 10 }),
      );
      expect(orders.items.map((o) => o.id).sort()).toEqual([keptOrder, mergedOrder].sort());
      const payments = await withTenant(w.tenantId, (tx) =>
        listPayments(tx, access, id, { limit: 10 }),
      );
      expect(payments.items.map((p) => p.id).sort()).toEqual([keptPayment, mergedPayment].sort());
      const balance = await withTenant(w.tenantId, (tx) => customerBalance(tx, access, id));
      expect(balance).toEqual({
        orderedVnd: 250_000,
        collectedVnd: 80_000,
        debtVnd: 170_000,
        creditVnd: 0,
        creditAvailableVnd: 30_000,
        cashCreditVnd: 30_000,
        grantCreditVnd: 0,
        grantAppliedVnd: 0,
        grants: [],
      });
    }
    const debtors = await withTenant(w.tenantId, (tx) => debtorsPage(tx, access, { limit: 10 }));
    expect(debtors).toEqual({
      items: [{ customerId: w.kept, debtVnd: 170_000 }],
      nextCursor: null,
      count: 1,
      totalDebtVnd: 170_000,
    });
  });
});

describe('billing read access', () => {
  it('returns 403 without customer.view', () => {
    try {
      customerAccessOf({ isOwner: false, permissions: {} }, uuidv7());
      throw new Error('EXPECTED_DENIAL');
    } catch (error) {
      expect(error).toBeInstanceOf(AppException);
      expect(error).toMatchObject({ code: 'PERMISSION_DENIED' });
      if (error instanceof AppException) expect(error.getStatus()).toBe(403);
    }
  });

  it('returns 404 for out-of-scope and malformed customer ids', async () => {
    const w = await world();
    const access = customerAccess(w, { branchIds: [w.B] });
    const calls: Array<(tx: Tx, customerId: string) => Promise<unknown>> = [
      (tx: Tx, customerId: string) => listOrders(tx, access, customerId, { limit: 10 }),
      (tx: Tx, customerId: string) => listPayments(tx, access, customerId, { limit: 10 }),
      (tx: Tx, customerId: string) => customerBalance(tx, access, customerId),
    ];
    for (const call of calls) {
      await expectFailure(() => withTenant(w.tenantId, (tx) => call(tx, w.kC)), 404, 'NOT_FOUND');
      await expectFailure(
        () => withTenant(w.tenantId, (tx) => call(tx, 'not-a-uuid')),
        404,
        'NOT_FOUND',
      );
    }
    const orders = await withTenant(w.tenantId, (tx) =>
      listOrders(tx, access, w.kB, { limit: 10 }),
    );
    expect(orders.items).toEqual([]);
  });

  it("never shows another tenant's customer, ledger, debtors or revenue", async () => {
    const w = await world();
    const other = await world();
    await seedOrder(w, w.kB, w.B, 100_000);
    await ownerPayment(w, {
      customerId: w.kB,
      branchId: w.B,
      amountVnd: 1_000,
      createdAt: '2026-12-11T10:00:00.000000Z',
    });
    await ownerOrder(other, {
      customerId: other.kB,
      branchId: other.B,
      createdAt: '2026-12-11T10:00:00.000000Z',
      price: 500_000,
    });
    await ownerOrder(other, {
      customerId: other.kB,
      branchId: other.B,
      createdAt: '2026-12-11T10:00:00.000000Z',
      productLine: {
        productId: await ownerRetailProduct(other, 'Other tenant product'),
        quantity: 3,
        price: 150_000,
      },
    });
    await ownerPayment(other, {
      customerId: other.kB,
      branchId: other.B,
      amountVnd: 2_000,
      createdAt: '2026-12-11T10:00:00.000000Z',
    });
    const access = customerAccess(w);
    const calls: Array<(tx: Tx) => Promise<unknown>> = [
      (tx: Tx) => listOrders(tx, access, other.kB, { limit: 10 }),
      (tx: Tx) => listPayments(tx, access, other.kB, { limit: 10 }),
      (tx: Tx) => customerBalance(tx, access, other.kB),
    ];
    for (const call of calls) {
      await expectFailure(() => withTenant(w.tenantId, call), 404, 'NOT_FOUND');
    }
    const debtors = await withTenant(w.tenantId, (tx) => debtorsPage(tx, access, { limit: 10 }));
    expect(debtors.items).toEqual([{ customerId: w.kB, debtVnd: 99_000 }]);
    expect(debtors.count).toBe(1);
    expect(debtors.totalDebtVnd).toBe(99_000);
    const report = await withTenant(w.tenantId, (tx) =>
      revenueByBranchAndStaff(tx, reportAccess(w), { from: '2026-12-11', to: '2026-12-11' }),
    );
    expect(report).toEqual({
      totalVnd: 1_000,
      rows: [
        {
          branchId: w.B,
          branchName: 'Alpha',
          staffUserId: w.sale,
          staffName: 'Sale One',
          netVnd: 1_000,
        },
      ],
    });
  });
});

describe('billing revenue', () => {
  it('includes payments inside the Vietnam day and excludes the 17:00Z boundaries', async () => {
    const w = await world();
    const access = reportAccess(w);
    await ownerPayment(w, {
      customerId: w.kB,
      branchId: w.B,
      amountVnd: 1_000,
      createdAt: '2026-12-10T16:59:59.999999Z',
    });
    await ownerPayment(w, {
      customerId: w.kB,
      branchId: w.B,
      amountVnd: 2_000,
      createdAt: '2026-12-10T17:00:00.000000Z',
    });
    await ownerPayment(w, {
      customerId: w.kB,
      branchId: w.B,
      amountVnd: 4_000,
      createdAt: '2026-12-11T16:59:59.999999Z',
    });
    await ownerPayment(w, {
      customerId: w.kB,
      branchId: w.B,
      amountVnd: 8_000,
      createdAt: '2026-12-11T17:00:00.000000Z',
    });
    const day = (from: string, to = from) =>
      withTenant(w.tenantId, (tx) => revenueByBranchAndStaff(tx, access, { from, to }));
    expect(await day('2026-12-11')).toEqual({
      totalVnd: 6_000,
      rows: [
        {
          branchId: w.B,
          branchName: 'Alpha',
          staffUserId: w.sale,
          staffName: 'Sale One',
          netVnd: 6_000,
        },
      ],
    });
    expect((await day('2026-12-10')).totalVnd).toBe(1_000);
    expect((await day('2026-12-12')).totalVnd).toBe(8_000);
    expect(await day('2026-12-12', '2026-12-11')).toEqual({ totalVnd: 0, rows: [] });
    expect(
      await withTenant(w.tenantId, (tx) =>
        revenueByBranchAndStaff(
          tx,
          { userId: w.sale, scope: undefined },
          { from: '2026-12-11', to: '2026-12-11' },
        ),
      ),
    ).toEqual({ totalVnd: 0, rows: [] });
  });

  it('credits a later-period reversal negatively to the original collector and branch', async () => {
    const w = await world();
    const access = reportAccess(w);
    const paymentId = await ownerPayment(w, {
      customerId: w.kB,
      branchId: w.B,
      amountVnd: 120_000,
      createdAt: '2026-12-11T10:00:00.123456Z',
      actorUserId: w.sale,
    });
    await ownerPayment(w, {
      customerId: w.kB,
      branchId: w.B,
      amountVnd: 120_000,
      createdAt: '2026-12-12T10:00:00.654321Z',
      actorUserId: w.other,
      kind: 'reversal',
      reversesPaymentId: paymentId,
      reason: 'Wrong amount',
    });
    const day = (from: string) =>
      withTenant(w.tenantId, (tx) => revenueByBranchAndStaff(tx, access, { from, to: from }));
    const later = await day('2026-12-12');
    expect(later).toEqual({
      totalVnd: -120_000,
      rows: [
        {
          branchId: w.B,
          branchName: 'Alpha',
          staffUserId: w.sale,
          staffName: 'Sale One',
          netVnd: -120_000,
        },
      ],
    });
    const earlier = await day('2026-12-11');
    expect(earlier.totalVnd).toBe(120_000);
    expect(earlier.rows[0]).toMatchObject({
      branchId: w.B,
      staffUserId: w.sale,
      netVnd: 120_000,
    });
    const entries = await query<{
      kind: shared.CustomerPaymentKind;
      amountVnd: string;
      createdAt: string;
    }>(
      w,
      sql`SELECT p.kind, p.amount_vnd::text AS "amountVnd",
            to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
          FROM customer_payments p
         WHERE p.tenant_id = current_setting('app.tenant_id')::uuid
         ORDER BY p.created_at, p.id`,
    );
    const sharedEntries = entries.map((entry) => ({
      kind: entry.kind,
      amountVnd: shared.vndFromText(entry.amountVnd),
      createdAt: entry.createdAt,
    }));
    expect(shared.periodRevenueVnd(sharedEntries, '2026-12-12', '2026-12-12')).toBe(later.totalVnd);
    expect(shared.periodRevenueVnd(sharedEntries, '2026-12-11', '2026-12-11')).toBe(
      earlier.totalVnd,
    );
  });

  it('applies report.view scope all, branch [B], own, assigned and branch filter', async () => {
    const w = await world();
    await ownerPayment(w, {
      customerId: w.kB,
      branchId: w.B,
      amountVnd: 100_000,
      createdAt: '2026-12-11T09:00:00.000000Z',
    });
    await ownerPayment(w, {
      customerId: w.kC,
      branchId: w.C,
      amountVnd: 40_000,
      createdAt: '2026-12-11T10:00:00.000000Z',
    });
    const day = { from: '2026-12-11', to: '2026-12-11' };
    const revenue = (access: ScopeAccess) =>
      withTenant(w.tenantId, (tx) => revenueByBranchAndStaff(tx, access, day));
    const all = await revenue(reportAccess(w));
    expect(all).toEqual({
      totalVnd: 140_000,
      rows: [
        {
          branchId: w.B,
          branchName: 'Alpha',
          staffUserId: w.sale,
          staffName: 'Sale One',
          netVnd: 100_000,
        },
        {
          branchId: w.C,
          branchName: 'Beta',
          staffUserId: w.sale,
          staffName: 'Sale One',
          netVnd: 40_000,
        },
      ],
    });
    expect(await revenue(reportAccess(w, { branchIds: [w.B] }))).toEqual({
      totalVnd: 100_000,
      rows: [all.rows[0]!],
    });
    expect(await revenue(reportAccess(w, { own: true }))).toEqual({ totalVnd: 0, rows: [] });
    expect(await revenue(reportAccess(w, { assigned: true }))).toEqual({
      totalVnd: 0,
      rows: [],
    });
    expect(await revenue(reportAccess(w, { all: true }, [w.C]))).toEqual({
      totalVnd: 40_000,
      rows: [all.rows[1]!],
    });
    expect(await revenue(reportAccess(w, { branchIds: [w.B] }, [w.C]))).toEqual({
      totalVnd: 0,
      rows: [],
    });
    expect(await revenue({ userId: w.sale, scope: undefined })).toEqual({
      totalVnd: 0,
      rows: [],
    });
  });
});

describe('billing debtors', () => {
  it('keeps only assigned or branch-scoped customers with positive debt', async () => {
    const w = await world();
    await seedOrder(w, w.kB, w.B, 100_000);
    await seedOrder(w, w.kC, w.C, 80_000);
    await seedPayment(w, w.kC, w.C, 30_000);
    await seedOrder(w, w.assigned, w.B, 70_000);
    await seedPayment(w, w.assigned, w.B, 20_000);
    await seedOrder(w, w.zero, w.B, 50_000);
    await seedPayment(w, w.zero, w.B, 50_000);
    await seedOrder(w, w.negative, w.B, 60_000);
    await seedPayment(w, w.negative, w.B, 90_000);
    const page = (access: CustomerAccess) =>
      withTenant(w.tenantId, (tx) => debtorsPage(tx, access, { limit: 10 }));

    expect(await page(customerAccess(w, { assigned: true }))).toEqual({
      items: [{ customerId: w.assigned, debtVnd: 50_000 }],
      nextCursor: null,
      count: 1,
      totalDebtVnd: 50_000,
    });
    expect(await page(customerAccess(w, { branchIds: [w.B] }))).toEqual({
      items: [{ customerId: w.kB, debtVnd: 100_000 }],
      nextCursor: null,
      count: 1,
      totalDebtVnd: 100_000,
    });
    expect(await page(customerAccess(w, { all: true }, [w.C]))).toEqual({
      items: [{ customerId: w.kC, debtVnd: 50_000 }],
      nextCursor: null,
      count: 1,
      totalDebtVnd: 50_000,
    });
    const all = await page(customerAccess(w));
    const equalDebt = [w.kC, w.assigned]
      .sort((a, b) => cmp(a, b))
      .map((customerId) => ({ customerId, debtVnd: 50_000 }));
    expect(all).toEqual({
      items: [{ customerId: w.kB, debtVnd: 100_000 }, ...equalDebt],
      nextCursor: null,
      count: 3,
      totalDebtVnd: 200_000,
    });
    expect(await page(customerAccess(w, { own: true }))).toEqual({
      items: [],
      nextCursor: null,
      count: 0,
      totalDebtVnd: 0,
    });
  });

  it('pages equal debts stably with limit 1 and exposes count/total ignoring the cursor', async () => {
    const w = await world();
    const access = customerAccess(w);
    await seedOrder(w, w.kB, w.B, 80_000);
    await seedOrder(w, w.kC, w.C, 50_000);
    await seedOrder(w, w.assigned, w.B, 50_000);
    await seedOrder(w, w.zero, w.B, 50_000);
    const expected = [
      { customerId: w.kB, debtVnd: 80_000 },
      ...[w.kC, w.assigned, w.zero]
        .sort((a, b) => cmp(a, b))
        .map((customerId) => ({ customerId, debtVnd: 50_000 })),
    ];
    const items: { customerId: string; debtVnd: number }[] = [];
    let after: string | undefined;
    let pageCount = 0;
    for (;;) {
      const page = await withTenant(w.tenantId, (tx) =>
        debtorsPage(tx, access, {
          after: after === undefined ? undefined : decodeDebtCursor(after),
          limit: 1,
        }),
      );
      pageCount += 1;
      expect(page.count).toBe(4);
      expect(page.totalDebtVnd).toBe(230_000);
      expect(page.items).toHaveLength(1);
      items.push(...page.items);
      if (page.nextCursor === null) break;
      expect(decodeDebtCursor(page.nextCursor)).toEqual({
        debtVnd: page.items[0]!.debtVnd,
        customerId: page.items[0]!.customerId,
      });
      after = page.nextCursor;
      expect(pageCount).toBeLessThan(10);
    }
    expect(pageCount).toBe(4);
    expect(items).toEqual(expected);
  });
});

describe('listBranchOrders (S25-05a)', () => {
  const list = (
    w: World,
    access: CustomerAccess,
    q: Partial<Parameters<typeof listBranchOrders>[2]> = {},
  ) =>
    withTenant(w.tenantId, (tx) =>
      listBranchOrders(tx, access, { branchId: w.B, limit: 50, ...q }),
    );

  it('walks newest first with the cursor, no duplicate, no skip', async () => {
    const w = await world();
    const times = [
      '2026-12-10T10:00:00.123001Z',
      '2026-12-10T10:00:00.123002Z',
      '2026-12-10T10:00:00.500000Z',
      '2026-12-10T10:00:00.500000Z',
      '2026-12-10T10:00:00.900000Z',
    ];
    const seeded: { id: string; createdAt: string }[] = [];
    for (const createdAt of times) {
      const customerId = seeded.length % 2 === 0 ? w.kB : w.assigned;
      const id = await ownerOrder(w, { customerId, branchId: w.B, createdAt });
      seeded.push({ id, createdAt });
    }
    const expected = [...seeded]
      .sort((a, b) => cmp(b.createdAt, a.createdAt) || cmp(b.id, a.id))
      .map((row) => row.id);
    const access = customerAccess(w);
    const seen: string[] = [];
    let after: string | undefined;
    for (let pages = 0; pages < 10; pages += 1) {
      const page = await list(w, access, {
        limit: 2,
        after: after === undefined ? undefined : decodeBillingCursor(after),
      });
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((item) => item.id));
      if (page.nextCursor === null) break;
      after = page.nextCursor;
    }
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(5);
  });

  it('lists only the asked branch and carries the customer id and name', async () => {
    const w = await world();
    await asOwnerTenant(w.tenantId, (client) =>
      client.query(`UPDATE customers SET full_name = 'Lan Anh' WHERE id = $1`, [w.kB]),
    );
    const inB = await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt: '2026-12-10T10:00:00.000000Z',
    });
    await ownerOrder(w, {
      customerId: w.kC,
      branchId: w.C,
      createdAt: '2026-12-10T11:00:00.000000Z',
    });
    const page = await list(w, customerAccess(w));
    expect(page.items.map((item) => item.id)).toEqual([inB]);
    expect(page.items[0]).toMatchObject({
      customerId: w.kB,
      customerName: 'Lan Anh',
      branchId: w.B,
      branchName: 'Alpha',
    });
    expect(Object.keys(page.items[0]!)).not.toContain('phone');
    expect(page.nextCursor).toBeNull();
  });

  it('filters by the creating employee', async () => {
    const w = await world();
    const bySale = await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt: '2026-12-10T10:00:00.000000Z',
    });
    const byOther = await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt: '2026-12-10T11:00:00.000000Z',
      createdBy: w.other,
    });
    const access = customerAccess(w);
    expect((await list(w, access, { createdBy: w.other })).items.map((i) => i.id)).toEqual([
      byOther,
    ]);
    expect((await list(w, access, { createdBy: w.sale })).items.map((i) => i.id)).toEqual([bySale]);
  });

  it('treats from and to as inclusive Vietnam calendar days', async () => {
    const w = await world();
    const before = await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt: '2026-12-10T16:59:59Z',
    });
    const first = await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt: '2026-12-10T17:00:00Z',
    });
    const last = await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt: '2026-12-11T16:59:59Z',
    });
    const after = await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt: '2026-12-11T17:00:00Z',
    });
    const access = customerAccess(w);
    const ids = async (q: { from?: string; to?: string }) =>
      (await list(w, access, q)).items.map((item) => item.id).sort();
    expect(await ids({ from: '2026-12-11', to: '2026-12-11' })).toEqual([first, last].sort());
    expect(await ids({ from: '2026-12-11' })).toEqual([first, last, after].sort());
    expect(await ids({ to: '2026-12-10' })).toEqual([before].sort());
    expect(await ids({ from: '2026-12-10', to: '2026-12-12' })).toEqual(
      [before, first, last, after].sort(),
    );
  });

  it('shows only the customers in the caller scope', async () => {
    const w = await world();
    const ofB = await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt: '2026-12-10T10:00:00.000000Z',
    });
    const ofAssigned = await ownerOrder(w, {
      customerId: w.assigned,
      branchId: w.B,
      createdAt: '2026-12-10T11:00:00.000000Z',
    });
    const ofKC = await ownerOrder(w, {
      customerId: w.kC,
      branchId: w.B,
      createdAt: '2026-12-10T12:00:00.000000Z',
    });
    const ids = async (access: CustomerAccess) =>
      (await list(w, access)).items.map((item) => item.id).sort();
    expect(await ids(customerAccess(w, { all: true }))).toEqual([ofB, ofAssigned, ofKC].sort());
    expect(await ids(customerAccess(w, { assigned: true }))).toEqual([ofAssigned]);
    // branch scope = customers with an appointment at the branch (kB), not the order's branch
    expect(await ids(customerAccess(w, { branchIds: [w.B] }))).toEqual([ofB]);
    expect(await ids(customerAccess(w, { branchIds: [w.C] }))).toEqual([ofKC]);
  });

  it('lists the order of a merged profile under the kept customer', async () => {
    const w = await world();
    const id = await ownerOrder(w, {
      customerId: w.merged,
      branchId: w.B,
      createdAt: '2026-12-10T10:00:00.000000Z',
    });
    const page = await list(w, customerAccess(w));
    expect(page.items.map((item) => item.id)).toEqual([id]);
    expect(page.items[0]!.customerId).toBe(w.kept);
  });

  it("answers empty for another tenant's branch", async () => {
    const w = await world();
    const w2 = await world();
    await ownerOrder(w2, {
      customerId: w2.kB,
      branchId: w2.B,
      createdAt: '2026-12-10T10:00:00.000000Z',
    });
    const page = await withTenant(w.tenantId, (tx) =>
      listBranchOrders(tx, customerAccess(w), { branchId: w2.B, limit: 50 }),
    );
    expect(page).toEqual({ items: [], nextCursor: null });
  });

  it('masks a phone-like customer name', async () => {
    const w = await world();
    await asOwnerTenant(w.tenantId, (client) =>
      client.query(`UPDATE customers SET full_name = $2 WHERE id = $1`, [w.kB, '0901234567']),
    );
    await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt: '2026-12-10T10:00:00.000000Z',
    });
    const page = await list(w, customerAccess(w));
    expect(page.items[0]!.customerName).not.toContain('0901234567');
    expect(page.items[0]!.customerName).toBe(shared.maskPhonesInText('0901234567'));
  });

  const setNames = (
    w: World,
    customerId: string,
    names: { nickname?: string; code?: string; fullName?: string; displayName?: string },
  ) =>
    asOwnerTenant(w.tenantId, (client) =>
      client.query(
        `UPDATE customers SET nickname = $2, customer_code = $3, full_name = $4, display_name = $5
          WHERE id = $1`,
        [
          customerId,
          names.nickname ?? null,
          names.code ?? null,
          names.fullName ?? null,
          names.displayName ?? null,
        ],
      ),
    );
  const nameIn = async (w: World) => (await list(w, customerAccess(w))).items[0]!.customerName;

  it('applies the list name rule and never masks the code (S35-01e)', async () => {
    const w = await world();
    await ownerOrder(w, {
      customerId: w.kB,
      branchId: w.B,
      createdAt: '2026-12-10T10:00:00.000000Z',
    });
    const cases = [
      [{ nickname: 'Chi Alias', code: 'KH-01', fullName: 'Full' }, 'Chi Alias'],
      [{ code: 'KH-01', fullName: 'Full', displayName: 'Zalo' }, 'KH-01 - Full'],
      [{ code: 'KH-01', displayName: 'Zalo' }, 'KH-01 - Zalo'],
      [{ code: 'KH-01' }, 'KH-01'],
      [{ code: '\t', fullName: 'Full' }, 'Full'],
      [
        { code: 'KH-01', fullName: '0901234567' },
        `KH-01 - ${shared.maskPhonesInText('0901234567')}`,
      ],
      [
        { nickname: 'Lan 0901234567', code: 'KH-01', fullName: 'Full' },
        shared.maskPhonesInText('Lan 0901234567'),
      ],
      [{}, null],
    ] as const;
    for (const [names, expected] of cases) {
      await setNames(w, w.kB, names);
      expect(await nameIn(w), JSON.stringify(names)).toBe(expected);
    }
  });

  it('names a merged order by the kept profile, never with the source code (S35-01e)', async () => {
    const w = await world();
    await ownerOrder(w, {
      customerId: w.merged,
      branchId: w.B,
      createdAt: '2026-12-10T10:00:00.000000Z',
    });
    await setNames(w, w.merged, { nickname: 'Source alias', code: 'SRC-01', fullName: 'Old' });
    await setNames(w, w.kept, { fullName: 'Kept Name' });
    expect(await nameIn(w)).toBe('Kept Name');
    await setNames(w, w.kept, { code: 'KH-K1', fullName: 'Kept Name' });
    expect(await nameIn(w)).toBe('KH-K1 - Kept Name');
  });
});

// S32-02c: the balance, the debt and the payment list read from the ledger.
describe('balance and payments over grants (S32-02c)', () => {
  it('an order paid entirely by a grant has no debt, and none after cancel', async () => {
    const bw = await bal.balanceWorld();
    const grantId = await bal.rawGrant(bw, { expiresOn: null, amountVnd: 5_000_000 });
    const orderId = await bal.makeOrder(bw, 5_000_000);
    await bal.rawCredit(bw, { orderId, grantId, amountVnd: 5_000_000 });
    const read = () => bal.inTenant(bw, (tx) => customerBalance(tx, bw.access.customer, bw.kept));
    expect(await read()).toEqual({
      orderedVnd: 5_000_000,
      collectedVnd: 0,
      debtVnd: 0,
      creditVnd: 0,
      creditAvailableVnd: 0,
      cashCreditVnd: 0,
      grantCreditVnd: 0,
      grantAppliedVnd: 5_000_000,
      grants: [
        {
          id: grantId,
          amountVnd: 5_000_000,
          remainingVnd: 0,
          expiresOn: null,
          open: true,
          voucherName: null,
        },
      ],
    });
    const cancelled = await bal.inTenant(bw, (tx) =>
      cancelOrder(tx, bw.access, { customerId: bw.kept, orderId, reason: 'Khach doi y' }),
    );
    expect(cancelled.ok).toBe(true);
    expect(await read()).toMatchObject({ orderedVnd: 0, debtVnd: 0, creditVnd: 0 });
  });

  it('lists payments without grant or grant_close rows', async () => {
    const bw = await bal.balanceWorld();
    const grantId = await bal.rawGrant(bw, { expiresOn: null, amountVnd: 1_000_000 });
    const closed = await bal.inTenant(bw, (tx) =>
      closeGrant(tx, { grantId, reason: 'voided', actorUserId: bw.userId }),
    );
    expect(closed).toMatchObject({ ok: true, status: 'closed' });
    await bal.cash(bw, null, 50_000);
    const page = await bal.inTenant(bw, (tx) =>
      listPayments(tx, bw.access.customer, bw.kept, { limit: 50 }),
    );
    expect(page.items.map((row) => row.kind)).toEqual(['payment']);
    expect(shared.customerPaymentListSchema.safeParse(page).success).toBe(true);
  });
});

describe('voucher order lines (S32-04)', () => {
  async function seedVoucher(
    tenantId: string,
    createdBy: string,
    patch: { name?: string; face?: number; price?: number; validDays?: number | null } = {},
  ) {
    const id = uuidv7();
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`INSERT INTO vouchers
          (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days, created_by, updated_by)
        VALUES (${id}, ${tenantId}, ${patch.name ?? `Voucher ${id}`}, ${patch.face ?? 10_000_000},
          ${patch.price ?? 7_000_000}, ${patch.validDays === undefined ? 90 : patch.validDays},
          ${createdBy}, ${createdBy})`),
    );
    return id;
  }
  const voucherLine = (voucherId: string, unitPriceVnd: number) => ({
    kind: 'voucher' as const,
    voucherId,
    unitPriceVnd,
  });
  const sell = (w: World, items: unknown[]) =>
    withTenant(w.tenantId, (tx) =>
      insertOrder(tx, writeAccess(w), { customerId: w.kB, branchId: w.B, items }),
    );
  const countItems = async (w: World) =>
    withTenant(
      w.tenantId,
      async (tx) =>
        (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM customer_order_items`))
          .rows[0]!.n,
    );

  it('freezes name, face value, validity and price in the line and keeps them after the catalogue changes', async () => {
    const w = await world();
    const voucherId = await seedVoucher(w.tenantId, w.sale, { name: 'Voucher 7tr' });
    const sold = await sell(w, [voucherLine(voucherId, 7_000_000)]);
    if (!sold.ok) throw new Error(`sale refused: ${sold.code}`);
    expect(sold.totalVnd).toBe(7_000_000);
    const expectedLine = {
      kind: 'voucher',
      voucherId,
      voucherName: 'Voucher 7tr',
      faceValueVnd: 10_000_000,
      validDays: 90,
      unitPriceVnd: 7_000_000,
      quantity: 1,
      serviceId: null,
      serviceName: null,
      customerPackageId: null,
      packageTitle: null,
      productId: null,
      productName: null,
    };
    const access = customerAccess(w);
    const first = await withTenant(w.tenantId, (tx) => readOrder(tx, sold.orderId));
    expect(first.items).toEqual([expect.objectContaining(expectedLine)]);
    expect(shared.customerOrderSchema.safeParse(first).success).toBe(true);
    expect(await withTenant(w.tenantId, (tx) => customerBalance(tx, access, w.kB))).toMatchObject({
      orderedVnd: 7_000_000,
      debtVnd: 7_000_000,
    });

    await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`UPDATE vouchers SET sale_price_vnd = 8000000, face_value_vnd = 12000000,
        name = 'Renamed', version = version + 1 WHERE id = ${voucherId}`),
    );
    await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`UPDATE vouchers SET status = 'archived', archived_at = now(),
        version = version + 1 WHERE id = ${voucherId}`),
    );
    const again = await withTenant(w.tenantId, (tx) => readOrder(tx, sold.orderId));
    expect(again.items).toEqual([expect.objectContaining(expectedLine)]);
    expect(await withTenant(w.tenantId, (tx) => customerBalance(tx, access, w.kB))).toMatchObject({
      debtVnd: 7_000_000,
    });
    const listed = await withTenant(w.tenantId, (tx) =>
      listOrders(tx, access, w.kB, { limit: 10 }),
    );
    expect(listed.items.find((o) => o.id === sold.orderId)?.items[0]).toMatchObject({
      voucherName: 'Voucher 7tr',
      faceValueVnd: 10_000_000,
    });

    const refused = await sell(w, [voucherLine(voucherId, 8_000_000)]);
    expect(refused).toEqual({ ok: false, code: 'VOUCHER_UNAVAILABLE' });
  });

  it('keeps a null validity and refuses a changed price without writing any line', async () => {
    const w = await world();
    const forever = await seedVoucher(w.tenantId, w.sale, { validDays: null });
    const sold = await sell(w, [voucherLine(forever, 7_000_000)]);
    if (!sold.ok) throw new Error(`sale refused: ${sold.code}`);
    const read = await withTenant(w.tenantId, (tx) => readOrder(tx, sold.orderId));
    expect(read.items[0]).toMatchObject({ validDays: null, faceValueVnd: 10_000_000 });

    const before = await countItems(w);
    const refused = await sell(w, [
      voucherLine(forever, 7_000_000),
      voucherLine(forever, 6_999_999),
    ]);
    expect(refused).toEqual({ ok: false, code: 'VOUCHER_PRICE_CHANGED' });
    expect(await countItems(w)).toBe(before);
  });

  it('refuses an unknown id and another tenant voucher (RLS hides it) before a price check', async () => {
    const w = await world();
    const other = await world();
    const foreign = await seedVoucher(other.tenantId, other.sale);
    expect(await sell(w, [voucherLine(foreign, 7_000_000)])).toEqual({
      ok: false,
      code: 'VOUCHER_UNAVAILABLE',
    });
    expect(await sell(w, [voucherLine(uuidv7(), 1)])).toEqual({
      ok: false,
      code: 'VOUCHER_UNAVAILABLE',
    });
    const mine = await seedVoucher(w.tenantId, w.sale);
    // A wrong price on one line plus an unknown id on another: existence is checked first.
    expect(await sell(w, [voucherLine(mine, 1), voucherLine(uuidv7(), 7_000_000)])).toEqual({
      ok: false,
      code: 'VOUCHER_UNAVAILABLE',
    });
  });

  it('refuses a service plus a voucher and sells the same voucher twice as one-unit lines', async () => {
    const w = await world();
    const voucherId = await seedVoucher(w.tenantId, w.sale);
    const before = await countItems(w);
    const mixed = await sell(w, [
      serviceItem(w.serviceId, 300_000),
      voucherLine(voucherId, 7_000_000),
    ]);
    expect(mixed).toEqual({ ok: false, code: 'ORDER_VOUCHER_MIXED' });
    expect(await countItems(w)).toBe(before);
    const twice = await sell(w, [
      voucherLine(voucherId, 7_000_000),
      voucherLine(voucherId, 7_000_000),
    ]);
    if (!twice.ok) throw new Error(`sale refused: ${twice.code}`);
    expect(twice.totalVnd).toBe(14_000_000);
    const read = await withTenant(w.tenantId, (tx) => readOrder(tx, twice.orderId));
    expect(read.items).toHaveLength(2);
    expect(read.items.map((i) => i.quantity)).toEqual([1, 1]);
    expect(new Set(read.items.map((i) => i.id)).size).toBe(2);
    expect(read.items.every((i) => i.voucherName !== null && i.faceValueVnd === 10_000_000)).toBe(
      true,
    );
  });

  it('cancels an unpaid voucher order without any payment row', async () => {
    const w = await world();
    const voucherId = await seedVoucher(w.tenantId, w.sale);
    const sold = await sell(w, [voucherLine(voucherId, 7_000_000)]);
    if (!sold.ok) throw new Error(`sale refused: ${sold.code}`);
    const cancelled = await withTenant(w.tenantId, (tx) =>
      cancelOrder(tx, writeAccess(w), {
        customerId: w.kB,
        orderId: sold.orderId,
        reason: 'Changed mind',
      }),
    );
    expect(cancelled.ok).toBe(true);
    const payments = await withTenant(
      w.tenantId,
      async (tx) =>
        (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM customer_payments`))
          .rows[0]!.n,
    );
    expect(payments).toBe(0);
  });
});
