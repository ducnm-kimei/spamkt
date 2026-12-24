// S20-04a: two tenants, a phase 2 plan, portal settings and order seeding for GET /portal/me/orders.
// Synthetic data only; orders are written through the real billing repository.
import {
  applyCredit,
  billingWriteAccessOf,
  cancelOrder,
  insertOrder,
  recordPayment,
  reversePayment,
} from '../../src/modules/customer/billing/customer-billing.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { withTenant } from '../../src/platform/db/index.js';
import { PLAN_FEATURE_CUSTOMER_APP, PLAN_FEATURE_CUSTOMER_APP_PHASE2 } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

export interface BillingWorld {
  readonly ta: string;
  readonly tb: string;
  readonly hostA: string;
  readonly hostB: string;
  readonly userA: string;
  readonly branchA: string;
  readonly branchB: string;
  readonly serviceA: string;
  readonly plans: { both: string; appOnly: string; phase2Only: string };
}

export async function billingWorld(): Promise<BillingWorld> {
  const [ta, tb] = await Promise.all([createTestTenant(), createTestTenant()]);
  const plans = {
    both: await createTestPlan(3, 10, {
      features: [PLAN_FEATURE_CUSTOMER_APP, PLAN_FEATURE_CUSTOMER_APP_PHASE2],
    }),
    appOnly: await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP] }),
    phase2Only: await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP_PHASE2] }),
  };
  const ids = { userA: uuid(), userB: uuid(), branchA: uuid(), branchB: uuid(), serviceA: uuid() };
  for (const [tenantId, userId, branchId] of [
    [ta, ids.userA, ids.branchA],
    [tb, ids.userB, ids.branchB],
  ] as const) {
    await insertSubscription(tenantId, { planId: plans.both, branchQuota: 3, userQuota: 10 });
    await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
        VALUES (${userId}, ${tenantId}, ${`Secret Staff ${userId}`}, ${`${userId}@spa.vn`}, 'active')`);
      await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
        VALUES (${branchId}, ${tenantId}, 'Branch One')`);
      await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES (${tenantId}, ${branchId}, ${userId})`);
    });
    await asOwnerTenant(tenantId, (c) =>
      c.query(
        `INSERT INTO portal_settings (tenant_id, enabled, display_name, terms_version, updated_by)
         VALUES ($1, true, 'Portal', 'v1', $2)`,
        [tenantId, userId],
      ),
    );
  }
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${ids.serviceA}, ${ta}, 'Facial', 30, 0)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${ta}, ${ids.branchA}, ${ids.serviceA})`);
  });
  return {
    ta,
    tb,
    hostA: `bill-${uuid()}.spa.localhost`,
    hostB: `bill-${uuid()}.spa.localhost`,
    ...ids,
    plans,
  };
}

export const setPlan = (tenantId: string, planId: string) =>
  asOwnerTenant(tenantId, (c) =>
    c.query('UPDATE subscriptions SET plan_id = $2, updated_at = now() WHERE tenant_id = $1', [
      tenantId,
      planId,
    ]),
  );

export const setPortalEnabled = (tenantId: string, enabled: boolean) =>
  asOwnerTenant(tenantId, (c) =>
    c.query('UPDATE portal_settings SET enabled = $2 WHERE tenant_id = $1', [tenantId, enabled]),
  );

const access = (
  w: BillingWorld,
  permission: 'customer.order' | 'customer.payment' = 'customer.order',
) =>
  billingWriteAccessOf(
    {
      isOwner: false,
      permissions: {
        'customer.view': verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
        'customer.order': verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
        'customer.payment': verifiedScope({
          all: true,
          branchIds: [],
          assigned: false,
          own: false,
        }),
      },
    },
    w.userA,
    permission,
  );

/** Orders of tenant A in one transaction (several orders share created_at). Returns order ids. */
export async function seedOrders(
  w: BillingWorld,
  customerId: string,
  orders: readonly (readonly number[])[],
  cancelIndex?: number,
): Promise<string[]> {
  const out: string[] = [];
  await withTenant(w.ta, async (tx) => {
    for (const prices of orders) {
      const r = await insertOrder(tx, access(w), {
        customerId,
        branchId: w.branchA,
        items: prices.map((unitPriceVnd) => ({
          kind: 'service' as const,
          serviceId: w.serviceA,
          unitPriceVnd,
        })),
      });
      if (!r.ok) throw new Error(`seed order failed: ${r.code}`);
      out.push(r.orderId);
    }
    if (cancelIndex !== undefined) {
      const r = await cancelOrder(tx, access(w), {
        customerId,
        orderId: out[cancelIndex]!,
        reason: 'Secret cancel reason',
      });
      if (!r.ok) throw new Error(`cancel failed: ${r.code}`);
    }
  });
  return out;
}

/**
 * One order of tenant A with a single retail product line (S25-02b), by raw INSERT as spa_app
 * (there is no create path for product lines yet). Returns the order id, product id and name.
 */
export async function seedProductOrder(
  w: BillingWorld,
  customerId: string,
  line: { price: number; quantity: number; cancelled?: boolean; kind?: 'retail' | 'consumable' },
): Promise<{ orderId: string; productId: string; productName: string }> {
  const orderId = uuid();
  const productId = uuid();
  const productName = `Serum ${productId.slice(-8)}`;
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
      VALUES (${productId}, ${w.ta}, ${`R-${productId.slice(-12)}`}, ${productName},
        ${line.kind ?? 'retail'}, 'cai', ${w.userA})`);
    // spa_app may INSERT only these five columns of customer_orders (migration 0106 column grants);
    // status and version take their defaults, a cancelled order is then moved by UPDATE (granted).
    await tx.execute(sql`INSERT INTO customer_orders
        (id, tenant_id, customer_id, branch_id, created_by)
      VALUES (${orderId}, ${w.ta}, ${customerId}, ${w.branchA}, ${w.userA})`);
    if (line.cancelled) {
      await tx.execute(sql`UPDATE customer_orders
        SET status = 'cancelled', cancel_reason = ${'Secret cancel reason'},
          version = version + 1, updated_at = now()
        WHERE id = ${orderId}`);
    }
    await tx.execute(sql`INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, product_id, quantity, unit_price_vnd)
      VALUES (${uuid()}, ${w.ta}, ${orderId}, 'product', ${productId}, ${line.quantity},
        ${line.price})`);
  });
  return { orderId, productId, productName };
}

/** One order of tenant A with a package line for a newly inserted customer package. */
export async function seedPackageOrder(
  w: BillingWorld,
  customerId: string,
  title: string,
  price: number,
): Promise<{ orderId: string; packageId: string; itemId: string; orderItemId: string }> {
  const orderId = uuid();
  const packageId = uuid();
  const packageItemId = uuid();
  const orderItemId = uuid();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_packages
        (id, tenant_id, customer_id, title, created_by, reference_price_vnd)
      VALUES (${packageId}, ${w.ta}, ${customerId}, ${title}, ${w.userA}, ${price})`);
    await tx.execute(sql`INSERT INTO customer_package_items
        (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${packageItemId}, ${w.ta}, ${packageId}, ${w.serviceA}, 5)`);
    await tx.execute(sql`INSERT INTO customer_orders
        (id, tenant_id, customer_id, branch_id, created_by)
      VALUES (${orderId}, ${w.ta}, ${customerId}, ${w.branchA}, ${w.userA})`);
    await tx.execute(sql`INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, customer_package_id, unit_price_vnd)
      VALUES (${orderItemId}, ${w.ta}, ${orderId}, 'package', ${packageId}, ${price})`);
  });
  return { orderId, packageId, itemId: packageItemId, orderItemId };
}

/**
 * S32-04: one order of tenant A with a single voucher line, sold through the real insertOrder (the
 * snapshot is copied from the locked catalogue row). Returns the order and voucher ids.
 */
export async function seedVoucherOrder(
  w: BillingWorld,
  customerId: string,
  voucher: { name: string; faceValueVnd: number; salePriceVnd: number },
): Promise<{ orderId: string; voucherId: string }> {
  const voucherId = uuid();
  const orderId = await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO vouchers
        (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days, created_by, updated_by)
      VALUES (${voucherId}, ${w.ta}, ${voucher.name}, ${voucher.faceValueVnd},
        ${voucher.salePriceVnd}, 90, ${w.userA}, ${w.userA})`);
    const r = await insertOrder(tx, access(w), {
      customerId,
      branchId: w.branchA,
      items: [{ kind: 'voucher' as const, voucherId, unitPriceVnd: voucher.salePriceVnd }],
    });
    if (!r.ok) throw new Error(`seed voucher order failed: ${r.code}`);
    return r.orderId;
  });
  return { orderId, voucherId };
}

/** One order of tenant A with a service line and a retail product line (raw INSERT, as spa_app). */
export async function seedMixedOrder(
  w: BillingWorld,
  customerId: string,
  line: { servicePrice: number; productPrice: number; productQuantity: number },
): Promise<{ orderId: string; productName: string }> {
  const orderId = uuid();
  const productId = uuid();
  const productName = `Mixed serum ${productId.slice(-8)}`;
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
      VALUES (${productId}, ${w.ta}, ${`M-${productId.slice(-12)}`}, ${productName}, 'retail', 'cai',
        ${w.userA})`);
    await tx.execute(sql`INSERT INTO customer_orders
        (id, tenant_id, customer_id, branch_id, created_by)
      VALUES (${orderId}, ${w.ta}, ${customerId}, ${w.branchA}, ${w.userA})`);
    await tx.execute(sql`INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
      VALUES (${uuid()}, ${w.ta}, ${orderId}, 'service', ${w.serviceA}, ${line.servicePrice})`);
    await tx.execute(sql`INSERT INTO customer_order_items
        (id, tenant_id, order_id, kind, product_id, quantity, unit_price_vnd)
      VALUES (${uuid()}, ${w.ta}, ${orderId}, 'product', ${productId}, ${line.productQuantity},
        ${line.productPrice})`);
  });
  return { orderId, productName };
}

/** One appointment of tenant A at `startsAt`, optionally completing as `status`. */
export async function seedAppointment(
  w: BillingWorld,
  customerId: string,
  o: { startsAt: string; status: 'completed' | 'cancelled' | 'confirmed' },
): Promise<string> {
  const id = uuid();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO appointments
        (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at,
         blocked_until, status, source, created_by)
      VALUES (${id}, ${w.ta}, ${customerId}, ${w.branchA}, ${w.serviceA}, ${w.userA},
        ${o.startsAt}::timestamptz, ${o.startsAt}::timestamptz + interval '30 minutes',
        ${o.startsAt}::timestamptz + interval '30 minutes', ${o.status}, 'staff', ${w.userA})`);
  });
  return id;
}

/** Records an automatic session use of an appointment on a package item (no double count as single). */
export async function seedAutoUsage(
  w: BillingWorld,
  packageId: string,
  packageItemId: string,
  appointmentId: string,
): Promise<string> {
  const id = uuid();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_package_usages
        (id, tenant_id, package_id, package_item_id, kind, appointment_id)
      VALUES (${id}, ${w.ta}, ${packageId}, ${packageItemId}, 'auto', ${appointmentId})`);
  });
  return id;
}

/** One payment of tenant A in its own transaction (so created_at differs). Returns the payment id. */
export async function seedPayment(
  w: BillingWorld,
  customerId: string,
  amountVnd: number,
  orderId: string | null = null,
): Promise<string> {
  return withTenant(w.ta, async (tx) => {
    const r = await recordPayment(tx, access(w, 'customer.payment'), {
      customerId,
      orderId,
      branchId: w.branchA,
      amountVnd,
      method: 'cash',
    });
    if (!r.ok) throw new Error(`seed payment failed: ${r.code}`);
    return r.paymentId;
  });
}

/**
 * A grant of tenant A written straight into the ledger (S32-03; nothing in the product creates one
 * before S32-05). Returns the grant id. The reason is a marker the portal must never show.
 */
export async function seedGrant(
  w: BillingWorld,
  customerId: string,
  amountVnd: number,
  expiresOn: string | null = null,
): Promise<string> {
  const id = uuid();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO customer_payments
      (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, grant_source, expires_on,
        reason, actor_user_id)
      VALUES (${id}::uuid, ${w.ta}::uuid, ${customerId}::uuid, ${w.branchA}::uuid,
        ${amountVnd}::bigint, 'grant', 'grant', 'adjustment', ${expiresOn}::date,
        'Secret grant reason', ${w.userA}::uuid)`),
  );
  return id;
}

/** Applies existing customer credit to an order of tenant A. Returns the credit ledger id. */
export async function seedCreditPayment(
  w: BillingWorld,
  customerId: string,
  amountVnd: number,
  orderId: string,
): Promise<string> {
  return withTenant(w.ta, async (tx) => {
    const r = await applyCredit(tx, access(w, 'customer.payment'), {
      customerId,
      orderId,
      branchId: w.branchA,
      amountVnd,
    });
    if (!r.ok) throw new Error(`seed credit failed: ${r.code}`);
    return r.paymentId;
  });
}

/** Reverses a payment of tenant A in its own transaction. Returns the reversal id. */
export async function seedReversal(
  w: BillingWorld,
  customerId: string,
  paymentId: string,
): Promise<string> {
  return withTenant(w.ta, async (tx) => {
    const r = await reversePayment(tx, access(w, 'customer.payment'), {
      customerId,
      paymentId,
      reason: 'Secret reversal reason',
    });
    if (!r.ok) throw new Error(`seed reversal failed: ${r.code}`);
    return r.reversalId;
  });
}
