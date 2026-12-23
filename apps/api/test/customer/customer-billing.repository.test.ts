// S19-02b: scoped writes for customer orders, order items and the append-only payment ledger
// (migration 0106). Runs against real spa_app/RLS inside withTenant; the scope cases cover the
// 403/404/no-cross-tenant rules of invariants 1-2.
import {
  balanceSummary,
  type EffectivePermissions,
  type Permission,
  type Scope,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import {
  type BillingWriteAccess,
  applyCredit,
  billingWriteAccessOf,
  cancelOrder,
  insertOrder,
  recordPayment,
  reversePayment,
} from '../../src/modules/customer/billing/customer-billing.repository.js';
import {
  lockCustomerBilling,
  readBalanceState,
} from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import * as bal from './customer-balance-fixture.js';

afterAll(closeDatabase);

const scope = (patch: Partial<Scope>): Scope =>
  verifiedScope({ all: false, branchIds: [], assigned: false, own: false, ...patch });
const serviceItem = (serviceId: string, unitPriceVnd: number) => ({
  kind: 'service' as const,
  serviceId,
  unitPriceVnd,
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

/** A cancelled appointment (no performer needed) makes the customer a member of the branch. */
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
  userId: string;
  serviceId: string;
  service2Id: string;
  archivedServiceId: string;
  kB: string;
  kC: string;
  assigned: string;
  kept: string;
  merged: string;
}

/** Two branches B and C, a user, two active services and an archived one, customers kB (member of
 * B), kC (member of C), assigned (assigned to the user), and kept/merged (merged into kept). */
async function world(): Promise<World> {
  const tenantId = await createTestTenant(`Billing ${uuidv7()}`);
  const [B, C, userId, kB, kC, assigned, kept, merged] = Array.from({ length: 8 }, () =>
    uuidv7(),
  ) as [string, string, string, string, string, string, string, string];
  const archivedServiceId = uuidv7();
  let serviceId = '';
  let service2Id = '';
  await withTenant(tenantId, async (tx) => {
    await tx.insert(schema.branches).values([B, C].map((id) => ({ id, tenantId, name: id })));
    await tx.insert(schema.users).values({
      id: userId,
      tenantId,
      fullName: 'Sale',
      email: `${userId}@spa.vn`,
      status: 'active',
    });
    await tx.insert(schema.customers).values(
      [kB, kC, assigned, kept, merged].map((id) => ({
        id,
        tenantId,
        source: 'manual' as const,
      })),
    );
    await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      VALUES (${tenantId}, ${assigned}, ${userId}, 'sale')`);
    serviceId = await serviceAt(tx, tenantId, [B, C]);
    service2Id = await serviceAt(tx, tenantId, [B, C]);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes,
        status, archived_at)
      VALUES (${archivedServiceId}, ${tenantId}, 'Archived service', 30, 0, 'archived', now())`);
    const t = { tenantId, service: serviceId, createdBy: userId };
    await appointmentAt(tx, t, kB, B);
    await appointmentAt(tx, t, kC, C);
    await appointmentAt(tx, t, merged, B);
    await tx.execute(sql`UPDATE customers SET merged_into_id = ${kept}, merged_at = now()
      WHERE id = ${merged}`);
  });
  return {
    tenantId,
    B,
    C,
    userId,
    serviceId,
    service2Id,
    archivedServiceId,
    kB,
    kC,
    assigned,
    kept,
    merged,
  };
}

function fullAccess(w: World): BillingWriteAccess {
  return billingWriteAccessOf(
    {
      isOwner: false,
      permissions: {
        'customer.view': scope({ all: true }),
        'customer.order': scope({ all: true }),
        'customer.payment': scope({ all: true }),
      },
    },
    w.userId,
    'customer.order',
  );
}

function accessOf(w: World, view: Scope, write: Scope): BillingWriteAccess {
  const permissions: Partial<Record<Permission, Scope>> = {
    'customer.view': view,
    'customer.order': write,
    'customer.payment': write,
  };
  return billingWriteAccessOf({ isOwner: false, permissions }, w.userId, 'customer.order');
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

async function seedOrder(w: World, customerId: string, branchId: string, price = 100_000) {
  return withTenant(w.tenantId, async (tx) => {
    const result = await insertOrder(tx, fullAccess(w), {
      customerId,
      branchId,
      items: [serviceItem(w.serviceId, price)],
    });
    if (!result.ok) throw new Error(`seed order failed: ${result.code}`);
    return result.orderId;
  });
}

async function seedPayment(w: World, customerId: string, branchId: string, amountVnd = 50_000) {
  return withTenant(w.tenantId, async (tx) => {
    const result = await recordPayment(tx, fullAccess(w), {
      customerId,
      orderId: null,
      branchId,
      amountVnd,
      method: 'cash',
    });
    if (!result.ok) throw new Error(`seed payment failed: ${result.code}`);
    return result.paymentId;
  });
}

async function tableCounts(w: World) {
  const [row] = await query<{ orders: number; items: number; payments: number }>(
    w,
    sql`SELECT (SELECT count(*)::int FROM customer_orders) AS orders,
      (SELECT count(*)::int FROM customer_order_items) AS items,
      (SELECT count(*)::int FROM customer_payments) AS payments`,
  );
  return row!;
}

describe('billingWriteAccessOf', () => {
  it('requires the write permission and customer.view (403 PERMISSION_DENIED)', () => {
    const userId = uuidv7();
    const all = scope({ all: true });
    const denied = (
      permissions: Partial<Record<Permission, Scope>>,
      permission: 'customer.order' | 'customer.payment',
    ) => {
      try {
        billingWriteAccessOf({ isOwner: false, permissions }, userId, permission);
        throw new Error('EXPECTED_DENIAL');
      } catch (error) {
        expect(error).toBeInstanceOf(AppException);
        expect(error).toMatchObject({ code: 'PERMISSION_DENIED' });
        if (error instanceof AppException) expect(error.getStatus()).toBe(403);
      }
    };
    denied({ 'customer.view': all }, 'customer.order');
    denied({ 'customer.view': all }, 'customer.payment');
    denied({ 'customer.order': all }, 'customer.order');
    denied({ 'customer.payment': all }, 'customer.payment');
    const effective: EffectivePermissions = {
      isOwner: false,
      permissions: { 'customer.view': all, 'customer.order': all },
    };
    const access = billingWriteAccessOf(effective, userId, 'customer.order');
    expect(access.customer.userId).toBe(userId);
    expect(access.write).toEqual(all);
  });
});

describe('customer billing writes', () => {
  it('refuses applying credit when the target order branch is outside the write scope', async () => {
    const w = await world();
    const orderC = await seedOrder(w, w.kB, w.C, 100_000);
    await seedPayment(w, w.kB, w.B, 100_000);
    const branchB = accessOf(w, scope({ branchIds: [w.B] }), scope({ branchIds: [w.B] }));
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          applyCredit(tx, branchB, {
            customerId: w.kB,
            orderId: orderC,
            branchId: w.B,
            amountVnd: 50_000,
          }),
        ),
      404,
      'NOT_FOUND',
    );
  });

  it('creates an order with a free line, records payments, reverses one and cancels', async () => {
    const w = await world();
    const access = fullAccess(w);
    const created = await withTenant(w.tenantId, (tx) =>
      insertOrder(tx, access, {
        customerId: w.kB,
        branchId: w.B,
        items: [serviceItem(w.serviceId, 200_000), serviceItem(w.service2Id, 0)],
      }),
    );
    expect(created).toMatchObject({
      ok: true,
      customerId: w.kB,
      totalVnd: 200_000,
    });
    if (!created.ok) return;
    const [orderRow] = await query<{
      customer_id: string;
      branch_id: string;
      created_by: string;
      status: string;
      version: number;
      cancel_reason: string | null;
    }>(
      w,
      sql`SELECT customer_id, branch_id, created_by, status, version, cancel_reason
        FROM customer_orders WHERE id = ${created.orderId}`,
    );
    expect(orderRow).toEqual({
      customer_id: w.kB,
      branch_id: w.B,
      created_by: w.userId,
      status: 'active',
      version: 1,
      cancel_reason: null,
    });
    const itemRows = await query<{ kind: string; service_id: string; price: string }>(
      w,
      sql`SELECT kind, service_id, unit_price_vnd::text AS price FROM customer_order_items
        WHERE order_id = ${created.orderId} ORDER BY unit_price_vnd DESC, service_id`,
    );
    expect(itemRows).toEqual([
      { kind: 'service', service_id: w.serviceId, price: '200000' },
      { kind: 'service', service_id: w.service2Id, price: '0' },
    ]);

    const paid = await withTenant(w.tenantId, (tx) =>
      recordPayment(tx, access, {
        customerId: w.kB,
        orderId: created.orderId,
        branchId: w.B,
        amountVnd: 150_000,
        method: 'cash',
      }),
    );
    expect(paid).toMatchObject({ ok: true, customerId: w.kB });
    if (!paid.ok) return;
    const [paymentRow] = await query<{
      customer_id: string;
      order_id: string;
      branch_id: string;
      amount: string;
      method: string;
      kind: string;
      actor_user_id: string;
      reverses_payment_id: string | null;
      reason: string | null;
    }>(
      w,
      sql`SELECT customer_id, order_id, branch_id, amount_vnd::text AS amount, method, kind,
          actor_user_id, reverses_payment_id, reason
        FROM customer_payments WHERE id = ${paid.paymentId}`,
    );
    expect(paymentRow).toEqual({
      customer_id: w.kB,
      order_id: created.orderId,
      branch_id: w.B,
      amount: '150000',
      method: 'cash',
      kind: 'payment',
      actor_user_id: w.userId,
      reverses_payment_id: null,
      reason: null,
    });

    const general = await withTenant(w.tenantId, (tx) =>
      recordPayment(tx, access, {
        customerId: w.kB,
        orderId: null,
        branchId: w.B,
        amountVnd: 50_000,
        method: 'transfer',
      }),
    );
    expect(general).toMatchObject({ ok: true, customerId: w.kB });
    if (!general.ok) return;
    const [generalRow] = await query<{ order_id: string | null; kind: string; method: string }>(
      w,
      sql`SELECT order_id, kind, method FROM customer_payments WHERE id = ${general.paymentId}`,
    );
    expect(generalRow).toEqual({ order_id: null, kind: 'payment', method: 'transfer' });

    const reversed = await withTenant(w.tenantId, (tx) =>
      reversePayment(tx, access, {
        customerId: w.kB,
        paymentId: paid.paymentId,
        reason: '  Wrong amount  ',
      }),
    );
    expect(reversed).toMatchObject({
      ok: true,
      amountVnd: 150_000,
      method: 'cash',
      orderId: created.orderId,
    });
    if (!reversed.ok) return;
    const [reversalRow] = await query<{
      customer_id: string;
      order_id: string;
      branch_id: string;
      amount: string;
      method: string;
      kind: string;
      reverses_payment_id: string;
      reason: string;
      actor_user_id: string;
    }>(
      w,
      sql`SELECT customer_id, order_id, branch_id, amount_vnd::text AS amount, method, kind,
          reverses_payment_id, reason, actor_user_id
        FROM customer_payments WHERE id = ${reversed.reversalId}`,
    );
    expect(reversalRow).toEqual({
      customer_id: w.kB,
      order_id: created.orderId,
      branch_id: w.B,
      amount: '150000',
      method: 'cash',
      kind: 'reversal',
      reverses_payment_id: paid.paymentId,
      reason: 'Wrong amount',
      actor_user_id: w.userId,
    });

    const cancelled = await withTenant(w.tenantId, (tx) =>
      cancelOrder(tx, access, {
        customerId: w.kB,
        orderId: created.orderId,
        reason: 'Duplicate order',
      }),
    );
    expect(cancelled).toEqual({
      ok: true,
      version: 2,
      itemCount: 2,
      totalVnd: 200_000,
      customerId: w.kB,
      saleDocumentId: null,
      reversalDocumentId: null,
      reversalWarehouseIds: [],
      reversalLineCount: 0,
      release: { cashCreditReleasedVnd: 0, grantLostVnd: 0, grantReturnedVnd: 0 },
    });
    const [cancelledRow] = await query<{
      status: string;
      cancel_reason: string;
      version: number;
      items: number;
    }>(
      w,
      sql`SELECT o.status, o.cancel_reason, o.version,
          (SELECT count(*)::int FROM customer_order_items i WHERE i.order_id = o.id) AS items
        FROM customer_orders o WHERE o.id = ${created.orderId}`,
    );
    expect(cancelledRow).toEqual({
      status: 'cancelled',
      cancel_reason: 'Duplicate order',
      version: 2,
      items: 2,
    });
  });

  it('refuses assigned-scope writes on an unassigned customer (404) and allows assigned ones', async () => {
    const w = await world();
    const access = accessOf(w, scope({ all: true }), scope({ assigned: true }));
    const orderId = await seedOrder(w, w.kB, w.B);
    const paymentId = await seedPayment(w, w.kB, w.B);
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          insertOrder(tx, access, {
            customerId: w.kB,
            branchId: w.B,
            items: [serviceItem(w.serviceId, 1_000)],
          }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          cancelOrder(tx, access, { customerId: w.kB, orderId, reason: 'No scope' }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          recordPayment(tx, access, {
            customerId: w.kB,
            orderId: null,
            branchId: w.B,
            amountVnd: 1_000,
            method: 'cash',
          }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          reversePayment(tx, access, {
            customerId: w.kB,
            paymentId,
            reason: 'No scope',
          }),
        ),
      404,
      'NOT_FOUND',
    );

    const created = await withTenant(w.tenantId, (tx) =>
      insertOrder(tx, access, {
        customerId: w.assigned,
        branchId: w.B,
        items: [serviceItem(w.serviceId, 1_000)],
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const paid = await withTenant(w.tenantId, (tx) =>
      recordPayment(tx, access, {
        customerId: w.assigned,
        orderId: created.orderId,
        branchId: w.B,
        amountVnd: 500,
        method: 'cash',
      }),
    );
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    const reversed = await withTenant(w.tenantId, (tx) =>
      reversePayment(tx, access, {
        customerId: w.assigned,
        paymentId: paid.paymentId,
        reason: 'Mistake',
      }),
    );
    expect(reversed.ok).toBe(true);
    const cancelled = await withTenant(w.tenantId, (tx) =>
      cancelOrder(tx, access, {
        customerId: w.assigned,
        orderId: created.orderId,
        reason: 'Cancel',
      }),
    );
    expect(cancelled.ok).toBe(true);
  });

  it('refuses branch-only [B] writes for a member of B at C and for a member of C only (404)', async () => {
    const w = await world();
    const access = accessOf(w, scope({ all: true }), scope({ branchIds: [w.B] }));
    const orderBAtC = await seedOrder(w, w.kB, w.C);
    const orderCAtB = await seedOrder(w, w.kC, w.B);
    const payBAtC = await seedPayment(w, w.kB, w.C);
    const payCAtB = await seedPayment(w, w.kC, w.B);
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          insertOrder(tx, access, {
            customerId: w.kB,
            branchId: w.C,
            items: [serviceItem(w.serviceId, 1_000)],
          }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          recordPayment(tx, access, {
            customerId: w.kB,
            orderId: null,
            branchId: w.C,
            amountVnd: 1_000,
            method: 'cash',
          }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          cancelOrder(tx, access, { customerId: w.kB, orderId: orderBAtC, reason: 'No scope' }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          reversePayment(tx, access, { customerId: w.kB, paymentId: payBAtC, reason: 'No scope' }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          insertOrder(tx, access, {
            customerId: w.kC,
            branchId: w.B,
            items: [serviceItem(w.serviceId, 1_000)],
          }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          recordPayment(tx, access, {
            customerId: w.kC,
            orderId: null,
            branchId: w.B,
            amountVnd: 1_000,
            method: 'cash',
          }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          cancelOrder(tx, access, { customerId: w.kC, orderId: orderCAtB, reason: 'No scope' }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          reversePayment(tx, access, { customerId: w.kC, paymentId: payCAtB, reason: 'No scope' }),
        ),
      404,
      'NOT_FOUND',
    );
    const allowed = await withTenant(w.tenantId, (tx) =>
      insertOrder(tx, access, {
        customerId: w.kB,
        branchId: w.B,
        items: [serviceItem(w.serviceId, 1_000)],
      }),
    );
    expect(allowed.ok).toBe(true);
  });

  it("refuses another tenant's customer, order and payment ids with 404 and writes nothing", async () => {
    const w = await world();
    const other = await world();
    const otherOrder = await seedOrder(other, other.kB, other.B);
    const otherPayment = await seedPayment(other, other.kB, other.B);
    const access = fullAccess(w);
    const before = await tableCounts(w);
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          insertOrder(tx, access, {
            customerId: other.kB,
            branchId: w.B,
            items: [serviceItem(w.serviceId, 1_000)],
          }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          cancelOrder(tx, access, {
            customerId: w.kB,
            orderId: otherOrder,
            reason: 'Other tenant',
          }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          recordPayment(tx, access, {
            customerId: other.kB,
            orderId: null,
            branchId: w.B,
            amountVnd: 1_000,
            method: 'cash',
          }),
        ),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () =>
        withTenant(w.tenantId, (tx) =>
          reversePayment(tx, access, {
            customerId: w.kB,
            paymentId: otherPayment,
            reason: 'Other tenant',
          }),
        ),
      404,
      'NOT_FOUND',
    );
    expect(await tableCounts(w)).toEqual(before);
    const [otherRow] = await queryIn<{ status: string }>(
      other.tenantId,
      sql`SELECT status FROM customer_orders WHERE id = ${otherOrder}`,
    );
    expect(otherRow?.status).toBe('active');
  });

  it('resolves merged and kept ids and keeps the source customer_id on the rows', async () => {
    const w = await world();
    const access = fullAccess(w);
    const orderId = uuidv7();
    await withTenant(w.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
        VALUES (${orderId}, ${w.tenantId}, ${w.merged}, ${w.B}, ${w.userId})`);
      await tx.execute(sql`INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
        VALUES (${uuidv7()}, ${w.tenantId}, ${orderId}, 'service', ${w.serviceId}, 100000)`);
    });

    const paid = await withTenant(w.tenantId, (tx) =>
      recordPayment(tx, access, {
        customerId: w.merged,
        orderId,
        branchId: w.B,
        amountVnd: 50_000,
        method: 'cash',
      }),
    );
    expect(paid).toMatchObject({ ok: true, customerId: w.merged });
    if (!paid.ok) return;
    const [paymentRow] = await query<{ customer_id: string }>(
      w,
      sql`SELECT customer_id FROM customer_payments WHERE id = ${paid.paymentId}`,
    );
    expect(paymentRow?.customer_id).toBe(w.merged);

    const reversed = await withTenant(w.tenantId, (tx) =>
      reversePayment(tx, access, {
        customerId: w.kept,
        paymentId: paid.paymentId,
        reason: 'Mistake',
      }),
    );
    expect(reversed.ok).toBe(true);
    if (!reversed.ok) return;
    const [reversalRow] = await query<{
      customer_id: string;
      reverses_payment_id: string;
      kind: string;
      amount: string;
    }>(
      w,
      sql`SELECT customer_id, reverses_payment_id, kind, amount_vnd::text AS amount
        FROM customer_payments WHERE id = ${reversed.reversalId}`,
    );
    expect(reversalRow).toEqual({
      customer_id: w.merged,
      reverses_payment_id: paid.paymentId,
      kind: 'reversal',
      amount: '50000',
    });

    const cancelled = await withTenant(w.tenantId, (tx) =>
      cancelOrder(tx, access, {
        customerId: w.merged,
        orderId,
        reason: 'Customer changed mind',
      }),
    );
    expect(cancelled).toEqual({
      ok: true,
      version: 2,
      itemCount: 1,
      totalVnd: 100_000,
      customerId: w.kept,
      saleDocumentId: null,
      reversalDocumentId: null,
      reversalWarehouseIds: [],
      reversalLineCount: 0,
      release: { cashCreditReleasedVnd: 0, grantLostVnd: 0, grantReturnedVnd: 0 },
    });
    const [orderRow] = await query<{ customer_id: string; status: string }>(
      w,
      sql`SELECT customer_id, status FROM customer_orders WHERE id = ${orderId}`,
    );
    expect(orderRow).toEqual({ customer_id: w.merged, status: 'cancelled' });

    const created = await withTenant(w.tenantId, (tx) =>
      insertOrder(tx, access, {
        customerId: w.merged,
        branchId: w.B,
        items: [serviceItem(w.serviceId, 1_000)],
      }),
    );
    expect(created).toMatchObject({ ok: true, customerId: w.kept });
    if (!created.ok) return;
    const [newOrderRow] = await query<{ customer_id: string }>(
      w,
      sql`SELECT customer_id FROM customer_orders WHERE id = ${created.orderId}`,
    );
    expect(newOrderRow?.customer_id).toBe(w.kept);
  });

  it('refuses package lines, archived or unknown services and archived or unknown branches', async () => {
    const w = await world();
    const access = fullAccess(w);
    const before = await tableCounts(w);
    const packageLine = await withTenant(w.tenantId, (tx) =>
      insertOrder(tx, access, {
        customerId: w.kB,
        branchId: w.B,
        items: [{ kind: 'package', customerPackageId: uuidv7(), unitPriceVnd: 1_000 }],
      }),
    );
    expect(packageLine).toEqual({ ok: false, code: 'ORDER_CUSTOMER_MISMATCH' });
    const archivedService = await withTenant(w.tenantId, (tx) =>
      insertOrder(tx, access, {
        customerId: w.kB,
        branchId: w.B,
        items: [serviceItem(w.archivedServiceId, 1_000)],
      }),
    );
    expect(archivedService).toEqual({ ok: false, code: 'SERVICE_UNAVAILABLE' });
    const unknownService = await withTenant(w.tenantId, (tx) =>
      insertOrder(tx, access, {
        customerId: w.kB,
        branchId: w.B,
        items: [serviceItem(uuidv7(), 1_000)],
      }),
    );
    expect(unknownService).toEqual({ ok: false, code: 'SERVICE_UNAVAILABLE' });
    const unknownBranch = await withTenant(w.tenantId, (tx) =>
      insertOrder(tx, access, {
        customerId: w.kB,
        branchId: uuidv7(),
        items: [serviceItem(w.serviceId, 1_000)],
      }),
    );
    expect(unknownBranch).toEqual({ ok: false, code: 'BRANCH_UNAVAILABLE' });
    await withTenant(w.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE branches SET status = 'archived', archived_at = now() WHERE id = ${w.B}`,
      ),
    );
    const archivedBranchOrder = await withTenant(w.tenantId, (tx) =>
      insertOrder(tx, access, {
        customerId: w.kB,
        branchId: w.B,
        items: [serviceItem(w.serviceId, 1_000)],
      }),
    );
    expect(archivedBranchOrder).toEqual({ ok: false, code: 'BRANCH_UNAVAILABLE' });
    const archivedBranchPayment = await withTenant(w.tenantId, (tx) =>
      recordPayment(tx, access, {
        customerId: w.kB,
        orderId: null,
        branchId: w.B,
        amountVnd: 1_000,
        method: 'cash',
      }),
    );
    expect(archivedBranchPayment).toEqual({ ok: false, code: 'BRANCH_UNAVAILABLE' });
    expect(await tableCounts(w)).toEqual(before);
  });

  it('still reverses a payment after its branch is archived', async () => {
    const w = await world();
    const access = fullAccess(w);
    const paymentId = await seedPayment(w, w.kB, w.B);
    await withTenant(w.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE branches SET status = 'archived', archived_at = now() WHERE id = ${w.B}`,
      ),
    );
    const reversed = await withTenant(w.tenantId, (tx) =>
      reversePayment(tx, access, {
        customerId: w.kB,
        paymentId,
        reason: 'Archived branch refund',
      }),
    );
    expect(reversed).toMatchObject({
      ok: true,
      amountVnd: 50_000,
      method: 'cash',
      orderId: null,
    });
    if (!reversed.ok) return;
    const [row] = await query<{ kind: string; amount: string }>(
      w,
      sql`SELECT kind, amount_vnd::text AS amount FROM customer_payments
        WHERE id = ${reversed.reversalId}`,
    );
    expect(row).toEqual({ kind: 'reversal', amount: '50000' });
  });

  it("refuses payment on another customer's order and on a cancelled order", async () => {
    const w = await world();
    const access = fullAccess(w);
    const orderId = await seedOrder(w, w.kB, w.B);
    const mismatch = await withTenant(w.tenantId, (tx) =>
      recordPayment(tx, access, {
        customerId: w.kC,
        orderId,
        branchId: w.B,
        amountVnd: 1_000,
        method: 'cash',
      }),
    );
    expect(mismatch).toEqual({ ok: false, code: 'ORDER_CUSTOMER_MISMATCH' });
    const cancelled = await withTenant(w.tenantId, (tx) =>
      cancelOrder(tx, access, { customerId: w.kB, orderId, reason: 'Cancel order' }),
    );
    expect(cancelled.ok).toBe(true);
    const onCancelled = await withTenant(w.tenantId, (tx) =>
      recordPayment(tx, access, {
        customerId: w.kB,
        orderId,
        branchId: w.B,
        amountVnd: 1_000,
        method: 'cash',
      }),
    );
    expect(onCancelled).toEqual({ ok: false, code: 'ORDER_NOT_EDITABLE' });
  });

  it('refuses cancelling twice and keeps the items', async () => {
    const w = await world();
    const access = fullAccess(w);
    const created = await withTenant(w.tenantId, (tx) =>
      insertOrder(tx, access, {
        customerId: w.kB,
        branchId: w.B,
        items: [serviceItem(w.serviceId, 100_000), serviceItem(w.service2Id, 0)],
      }),
    );
    if (!created.ok) throw new Error('seed order failed');
    const first = await withTenant(w.tenantId, (tx) =>
      cancelOrder(tx, access, { customerId: w.kB, orderId: created.orderId, reason: 'First' }),
    );
    expect(first).toMatchObject({ ok: true, version: 2, itemCount: 2, totalVnd: 100_000 });
    const second = await withTenant(w.tenantId, (tx) =>
      cancelOrder(tx, access, { customerId: w.kB, orderId: created.orderId, reason: 'Second' }),
    );
    expect(second).toEqual({ ok: false, code: 'ORDER_NOT_EDITABLE' });
    const [row] = await query<{
      status: string;
      version: number;
      cancel_reason: string;
      items: number;
    }>(
      w,
      sql`SELECT o.status, o.version, o.cancel_reason,
          (SELECT count(*)::int FROM customer_order_items i WHERE i.order_id = o.id) AS items
        FROM customer_orders o WHERE o.id = ${created.orderId}`,
    );
    expect(row).toEqual({
      status: 'cancelled',
      version: 2,
      cancel_reason: 'First',
      items: 2,
    });
  });

  it('refuses reversing a payment twice and reversing a reversal', async () => {
    const w = await world();
    const access = fullAccess(w);
    const paymentId = await seedPayment(w, w.kB, w.B);
    const first = await withTenant(w.tenantId, (tx) =>
      reversePayment(tx, access, { customerId: w.kB, paymentId, reason: 'First' }),
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await withTenant(w.tenantId, (tx) =>
      reversePayment(tx, access, { customerId: w.kB, paymentId, reason: 'Second' }),
    );
    expect(second).toEqual({ ok: false, code: 'PAYMENT_ALREADY_REVERSED' });
    const ofReversal = await withTenant(w.tenantId, (tx) =>
      reversePayment(tx, access, {
        customerId: w.kB,
        paymentId: first.reversalId,
        reason: 'Reverse the reversal',
      }),
    );
    expect(ofReversal).toEqual({ ok: false, code: 'PAYMENT_NOT_REVERSIBLE' });
    const [row] = await query<{ n: number }>(
      w,
      sql`SELECT count(*)::int AS n FROM customer_payments WHERE reverses_payment_id = ${paymentId}`,
    );
    expect(row?.n).toBe(1);
  });

  it('lets only one of two parallel reversals write a reversal row', async () => {
    const w = await world();
    const access = fullAccess(w);
    const paymentId = await seedPayment(w, w.kB, w.B);
    const reverse = () =>
      withTenant(w.tenantId, (tx) =>
        reversePayment(tx, access, { customerId: w.kB, paymentId, reason: 'Parallel' }),
      );
    const results = await Promise.all([reverse(), reverse()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      { ok: false, code: 'PAYMENT_ALREADY_REVERSED' },
    ]);
    const rows = await query<{ kind: string; n: number }>(
      w,
      sql`SELECT kind, count(*)::int AS n FROM customer_payments
        WHERE reverses_payment_id = ${paymentId} GROUP BY kind`,
    );
    expect(rows).toEqual([{ kind: 'reversal', n: 1 }]);
  });

  it('accepts an overpayment linked to an order', async () => {
    const w = await world();
    const access = fullAccess(w);
    const orderId = await seedOrder(w, w.kB, w.B, 100_000);
    const paid = await withTenant(w.tenantId, (tx) =>
      recordPayment(tx, access, {
        customerId: w.kB,
        orderId,
        branchId: w.B,
        amountVnd: 250_000,
        method: 'card',
      }),
    );
    expect(paid).toMatchObject({ ok: true, customerId: w.kB });
    if (!paid.ok) return;
    const [row] = await query<{ amount: string; method: string; order_id: string }>(
      w,
      sql`SELECT amount_vnd::text AS amount, method, order_id FROM customer_payments
        WHERE id = ${paid.paymentId}`,
    );
    expect(row).toEqual({ amount: '250000', method: 'card', order_id: orderId });
  });
});

// S32-02c: credit, cancel and reversal run on the balance ledger.
describe('balance ledger routing (S32-02c)', () => {
  const credit = (bw: bal.BalanceWorld, orderId: string, amountVnd: number) =>
    bal.inTenant(bw, (tx) =>
      applyCredit(tx, bw.access, {
        customerId: bw.kept,
        orderId,
        branchId: bw.branchId,
        amountVnd,
      }),
    );
  const ledgerCount = async (bw: bal.BalanceWorld) =>
    (await bal.rows<{ n: number }>(bw, sql`SELECT count(*)::int AS n FROM customer_payments`))[0]!
      .n;

  it('splits a credit into grant-first allocations and ok-results every row id', async () => {
    const bw = await bal.balanceWorld();
    const grantId = await bal.rawGrant(bw, { expiresOn: null, amountVnd: 6_000_000 });
    await bal.cash(bw, null, 2_000_000);
    const orderId = await bal.makeOrder(bw, 8_000_000);
    const applied = await credit(bw, orderId, 8_000_000);
    expect(applied).toMatchObject({
      ok: true,
      customerId: bw.kept,
      allocations: [
        { grantId, amountVnd: 6_000_000 },
        { grantId: null, amountVnd: 2_000_000 },
      ],
    });
    if (!applied.ok) return;
    expect(applied.paymentIds).toHaveLength(2);
    expect(applied.paymentId).toBe(applied.paymentIds[0]);
  });

  it('cancel returns an open grant and the cash credit, writing no ledger row', async () => {
    const bw = await bal.balanceWorld();
    const grantId = await bal.rawGrant(bw, {
      expiresOn: await bal.todayPlus(bw, 30),
      amountVnd: 6_000_000,
    });
    await bal.cash(bw, null, 2_000_000);
    const orderId = await bal.makeOrder(bw, 8_000_000);
    expect((await credit(bw, orderId, 8_000_000)).ok).toBe(true);
    const before = await ledgerCount(bw);
    const cancelled = await bal.inTenant(bw, (tx) =>
      cancelOrder(tx, bw.access, { customerId: bw.kept, orderId, reason: 'Khach doi y' }),
    );
    expect(cancelled).toMatchObject({
      ok: true,
      release: { cashCreditReleasedVnd: 2_000_000, grantReturnedVnd: 6_000_000, grantLostVnd: 0 },
    });
    expect(await ledgerCount(bw)).toBe(before);
    const summary = balanceSummary(await bal.inTenant(bw, (tx) => readBalanceState(tx, bw.kept)));
    expect(summary.grants).toMatchObject([{ id: grantId, remainingVnd: 6_000_000, open: true }]);
    expect(summary.availableVnd).toBe(8_000_000);
  });

  it('cancel loses what an expired grant paid and leaves the balance at 0', async () => {
    const bw = await bal.balanceWorld();
    const grantId = await bal.rawGrant(bw, {
      expiresOn: await bal.todayPlus(bw, -1),
      amountVnd: 3_000_000,
    });
    const orderId = await bal.makeOrder(bw, 3_000_000);
    await bal.rawCredit(bw, { orderId, grantId, amountVnd: 3_000_000 });
    const cancelled = await bal.inTenant(bw, (tx) =>
      cancelOrder(tx, bw.access, { customerId: bw.kept, orderId, reason: 'Khach doi y' }),
    );
    expect(cancelled).toMatchObject({
      ok: true,
      release: { cashCreditReleasedVnd: 0, grantReturnedVnd: 0, grantLostVnd: 3_000_000 },
    });
    const summary = balanceSummary(await bal.inTenant(bw, (tx) => readBalanceState(tx, bw.kept)));
    expect(summary.availableVnd).toBe(0);
  });

  it('reverses cash next to grant spend, refuses cash a cash credit depends on, never a grant', async () => {
    const bw = await bal.balanceWorld();
    const grantId = await bal.rawGrant(bw, { expiresOn: null, amountVnd: 4_000_000 });
    const orderId = await bal.makeOrder(bw, 10_000_000);
    const cashId = await bal.cash(bw, orderId, 6_000_000);
    await bal.rawCredit(bw, { orderId, grantId, amountVnd: 4_000_000 });
    const reverse = (paymentId: string) =>
      bal.inTenant(bw, (tx) =>
        reversePayment(tx, bw.access, { customerId: bw.kept, paymentId, reason: 'Nhap nham' }),
      );
    expect(await reverse(grantId)).toEqual({ ok: false, code: 'PAYMENT_NOT_REVERSIBLE' });
    expect(await reverse(cashId)).toMatchObject({ ok: true, amountVnd: 6_000_000 });

    const first = await bal.makeOrder(bw, 100_000);
    const second = await bal.makeOrder(bw, 100_000);
    const funding = await bal.cash(bw, first, 200_000);
    expect((await credit(bw, second, 100_000)).ok).toBe(true);
    expect(await reverse(funding)).toEqual({ ok: false, code: 'PAYMENT_CREDIT_IN_USE' });
  });

  it('a payment waits for the customer billing lock, then succeeds', async () => {
    const bw = await bal.balanceWorld();
    const orderId = await bal.makeOrder(bw, 100_000);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = bal.inTenant(bw, async (tx) => {
      await lockCustomerBilling(tx, bw.kept);
      locked();
      await hold;
    });
    await isLocked;
    let finished = false;
    const payer = bal
      .inTenant(bw, (tx) =>
        recordPayment(tx, bw.access, {
          customerId: bw.kept,
          orderId,
          branchId: bw.branchId,
          amountVnd: 50_000,
          method: 'cash',
        }),
      )
      .then((result) => {
        finished = true;
        return result;
      });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(finished).toBe(false);
    release();
    await holder;
    expect(await payer).toMatchObject({ ok: true });
  });
});
