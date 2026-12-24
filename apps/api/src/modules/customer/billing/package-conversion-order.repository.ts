// S33-01d (owner decision Q-106, 2026-12-24): a customer never gets more balance than they paid.
// Two checks tie the money of an order to the package sessions turned into balance: the order must
// be fully paid before a conversion, and must stay fully paid while a conversion is not undone.
// Runs in the caller's withTenant, raw SQL with an explicit tenant_id predicate; no writes. The
// caller checks permission and scope.
// LOCK ORDER of a conversion: package row, its item rows, lockCustomerBilling, customer_orders.
// Cancelling an order, recording a payment for one and reversing one of its payments all take
// lockCustomerBilling, then the order row, and never lock a package. So none can deadlock with a
// conversion. The order row matters when a merge changes the kept customer, and with it the billing
// lock, between two of them.
import * as shared from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { customerLineage } from '../customer-merge.repository.js';
import { lockCustomerBilling, readBalanceState } from './customer-balance-ledger.repository.js';

const TENANT = sql`current_setting('app.tenant_id')::uuid`;

const list = async <T extends Record<string, unknown>>(tx: Tx, q: SQL) =>
  (await tx.execute<T>(q)).rows;

/**
 * True when every active order that sold the package is fully paid (paying with balance counts).
 * False without an active order: nobody has paid for a package given by hand or whose order was
 * cancelled. The caller holds the package row lock; this takes the billing lock and then the order
 * rows, so the answer holds until the caller's transaction ends.
 */
export async function packageOrderPaid(tx: Tx, kept: string, packageId: string): Promise<boolean> {
  await lockCustomerBilling(tx, kept);
  // A statement of its own: its snapshot sees what committed while the lock was awaited.
  const orders = await list<{ id: string }>(
    tx,
    sql`SELECT o.id::text AS id FROM customer_order_items i
      JOIN customer_orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
      WHERE i.tenant_id = ${TENANT} AND i.customer_package_id = ${packageId}::uuid
        AND o.status = 'active' AND o.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})
      FOR SHARE OF o`,
  );
  if (orders.length === 0) return false;
  const state = await readBalanceState(tx, kept);
  return orders.every(({ id }) => {
    const order = state.orders.find((o) => o.id === id);
    if (order === undefined) throw new Error('package order missing from the balance state');
    return shared.orderRemainingVnd(state, order) <= 0;
  });
}

/**
 * True when the order is active and sold a package with a conversion that was not undone, a
 * conversion worth 0 included. Takes no lock: the caller holds lockCustomerBilling.
 */
export async function orderHasOpenConversion(tx: Tx, orderId: string): Promise<boolean> {
  const rows = await list<{ found: boolean }>(
    tx,
    sql`SELECT EXISTS (SELECT 1 FROM customer_order_items i
      JOIN customer_orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
      JOIN customer_package_usages u
        ON u.tenant_id = i.tenant_id AND u.package_id = i.customer_package_id
      WHERE i.tenant_id = ${TENANT} AND i.order_id = ${orderId}::uuid AND o.status = 'active'
        AND u.kind = 'conversion'
        AND NOT EXISTS (SELECT 1 FROM customer_package_usages r
          WHERE r.tenant_id = u.tenant_id AND r.reverses_usage_id = u.id)) AS found`,
  );
  return rows[0]?.found !== false;
}
