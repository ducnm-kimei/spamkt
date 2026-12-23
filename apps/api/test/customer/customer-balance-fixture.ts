// TEST-ONLY world builder for the customer balance ledger (S32-02b). Raw inserts below
// (rawGrant, rawCredit) simulate time passing: the single-writer guard scans apps/api/src only, so
// tests may write ledger rows directly, e.g. a grant whose last day is already behind us.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import * as schema from '../../src/db/schema/index.js';
import {
  type BillingWriteAccess,
  billingWriteAccessOf,
  insertOrder,
  recordPayment,
} from '../../src/modules/customer/billing/customer-billing.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

export interface BalanceWorld {
  tenantId: string;
  branchId: string;
  userId: string;
  serviceId: string;
  /** The customer the balance is read for. */
  kept: string;
  /** A second customer, not merged until mergeIntoKept. */
  merged: string;
  access: BillingWriteAccess;
}

const all = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });

/** A tenant with one branch, one user, one service and two customers; the user can do everything. */
export async function balanceWorld(): Promise<BalanceWorld> {
  const tenantId = await createTestTenant(`Balance ${uuidv7()}`);
  const branchId = uuidv7();
  const userId = uuidv7();
  const kept = uuidv7();
  const merged = uuidv7();
  const serviceId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(schema.branches).values({ id: branchId, tenantId, name: branchId });
    await tx.insert(schema.users).values({
      id: userId,
      tenantId,
      fullName: 'Cashier',
      email: `${userId}@spa.vn`,
      status: 'active',
    });
    await tx
      .insert(schema.customers)
      .values([kept, merged].map((id) => ({ id, tenantId, source: 'manual' as const })));
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${tenantId}, ${`Treatment ${serviceId}`}, 30, 0)`);
  });
  const access = billingWriteAccessOf(
    {
      isOwner: false,
      permissions: { 'customer.view': all, 'customer.order': all, 'customer.payment': all },
    },
    userId,
    'customer.order',
  );
  return { tenantId, branchId, userId, serviceId, kept, merged, access };
}

/** What the raw ledger writers need, so a suite with another world can use them too. */
export type LedgerWorld = Pick<BalanceWorld, 'tenantId' | 'branchId' | 'userId' | 'kept'>;

export const inTenant = <T>(w: Pick<BalanceWorld, 'tenantId'>, fn: (tx: Tx) => Promise<T>) =>
  withTenant(w.tenantId, fn);

export async function rowsIn<T extends Record<string, unknown>>(tenantId: string, q: SQL) {
  return withTenant(tenantId, async (tx) => (await tx.execute<T>(q)).rows);
}
export const rows = <T extends Record<string, unknown>>(w: BalanceWorld, q: SQL) =>
  rowsIn<T>(w.tenantId, q);

/** An active order with one service line of `totalVnd`. */
export async function makeOrder(
  w: BalanceWorld,
  totalVnd: number,
  customerId = w.kept,
): Promise<string> {
  return inTenant(w, async (tx) => {
    const result = await insertOrder(tx, w.access, {
      customerId,
      branchId: w.branchId,
      items: [{ kind: 'service' as const, serviceId: w.serviceId, unitPriceVnd: totalVnd }],
    });
    if (!result.ok) throw new Error(`seed order failed: ${result.code}`);
    return result.orderId;
  });
}

/**
 * An active order with only voucher lines of `priceVnd` each, sold from a new catalogue voucher.
 * Face value defaults to the price, the validity to none, the line count to 1.
 */
export async function makeVoucherOrder(
  w: BalanceWorld,
  priceVnd: number,
  opts: {
    faceValueVnd?: number;
    validDays?: number | null;
    lines?: number;
    customerId?: string;
  } = {},
): Promise<string> {
  const voucherId = uuidv7();
  return inTenant(w, async (tx) => {
    await tx.execute(sql`INSERT INTO vouchers
      (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days, created_by, updated_by)
      VALUES (${voucherId}, ${w.tenantId}, ${`Voucher ${voucherId}`},
        ${opts.faceValueVnd ?? priceVnd}, ${priceVnd}, ${opts.validDays ?? null},
        ${w.userId}, ${w.userId})`);
    const result = await insertOrder(tx, w.access, {
      customerId: opts.customerId ?? w.kept,
      branchId: w.branchId,
      items: Array.from({ length: opts.lines ?? 1 }, () => ({
        kind: 'voucher' as const,
        voucherId,
        unitPriceVnd: priceVnd,
      })),
    });
    if (!result.ok) throw new Error(`seed voucher order failed: ${result.code}`);
    return result.orderId;
  });
}

/** A cash payment, on `orderId` or general (null). */
export async function cash(
  w: BalanceWorld,
  orderId: string | null,
  amountVnd: number,
  customerId = w.kept,
): Promise<string> {
  return inTenant(w, async (tx) => {
    const result = await recordPayment(tx, w.access, {
      customerId,
      orderId,
      branchId: w.branchId,
      amountVnd,
      method: 'cash',
    });
    if (!result.ok) throw new Error(`seed payment failed: ${result.code}`);
    return result.paymentId;
  });
}

export async function firstItemId(w: BalanceWorld, orderId: string): Promise<string> {
  const [row] = await rows<{ id: string }>(
    w,
    sql`SELECT id::text AS id FROM customer_order_items WHERE order_id = ${orderId}::uuid LIMIT 1`,
  );
  return row!.id;
}

/** Today in Vietnam plus `days`, as YYYY-MM-DD (what the repository calls `today`). */
export async function todayPlus(w: Pick<BalanceWorld, 'tenantId'>, days: number): Promise<string> {
  const [row] = await rowsIn<{ day: string }>(
    w.tenantId,
    sql`SELECT (((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) + ${days}::int)::text AS day`,
  );
  return row!.day;
}

/**
 * A grant written straight into the ledger, so it may already be past its last day. With
 * `orderItemId` it is the voucher grant of that line.
 */
export async function rawGrant(
  w: LedgerWorld,
  input: {
    expiresOn: string | null;
    amountVnd: number;
    customerId?: string;
    orderItemId?: string;
  },
): Promise<string> {
  const id = uuidv7();
  await inTenant(w, (tx) =>
    tx.execute(sql`INSERT INTO customer_payments
      (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, grant_source, expires_on,
        order_item_id, reason, actor_user_id)
      VALUES (${id}::uuid, ${w.tenantId}::uuid, ${input.customerId ?? w.kept}::uuid,
        ${w.branchId}::uuid, ${input.amountVnd}::bigint, 'grant', 'grant',
        ${input.orderItemId === undefined ? 'adjustment' : 'voucher'}::text,
        ${input.expiresOn}::date, ${input.orderItemId ?? null}::uuid, 'raw test grant',
        ${w.userId}::uuid)`),
  );
  return id;
}

/** A credit row that spends `grantId` on `orderId`, written straight into the ledger. */
export async function rawCredit(
  w: LedgerWorld,
  input: { orderId: string; grantId: string; amountVnd: number },
): Promise<string> {
  const id = uuidv7();
  await inTenant(w, (tx) =>
    tx.execute(sql`INSERT INTO customer_payments
      (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind, grant_id,
        actor_user_id)
      SELECT ${id}::uuid, o.tenant_id, o.customer_id, o.id, ${w.branchId}::uuid,
        ${input.amountVnd}::bigint, 'credit', 'credit', ${input.grantId}::uuid, ${w.userId}::uuid
      FROM customer_orders o WHERE o.id = ${input.orderId}::uuid`),
  );
  return id;
}

/** Merges `merged` into `kept` (the customer rows keep their ledger rows; reads go via lineage). */
export async function mergeIntoKept(w: BalanceWorld): Promise<void> {
  await inTenant(w, (tx) =>
    tx.execute(sql`UPDATE customers SET merged_into_id = ${w.kept}::uuid, merged_at = now()
      WHERE id = ${w.merged}::uuid`),
  );
}
