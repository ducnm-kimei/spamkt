// S30-01b: checks and locks the package line a staff member chose for a walk-in. Writes nothing:
// the caller stores the id on the appointment in the same withTenant transaction and the ledger
// charges it on completion. The package lock, held until COMMIT, only serialises the check within
// the transaction: open walk-ins do not reserve sessions, so two of them can choose the same last
// session (accepted risk). Lock order: package, then its item rows, then the time slot and
// appointment.
// Sessions are only counted by lockItems (the ledger), never here.
// Scope failures throw the 404, business refusals return { ok: false, code }.
import { CUSTOMER_PACKAGE_ERROR_CODES as CODES } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { foundInScope, scopedNotFound } from '../../rbac/scope-sql.js';
import {
  type BillingWriteAccess,
  requireWritable,
  resolveBillingCustomer,
} from '../billing/customer-billing.repository.js';
import { customerLineage } from '../customer-merge.repository.js';
import { lockItems, lockPackage } from './customer-package-ledger.repository.js';

const uuid = z.uuid();

export type PinRefusal =
  'PACKAGE_NOT_ACTIVE' | 'PACKAGE_EXHAUSTED' | 'BRANCH_UNAVAILABLE' | 'SERVICE_MISMATCH';
export type PinResult = { ok: true; itemId: string } | { ok: false; code: PinRefusal };

const refuse = (code: PinRefusal): PinResult => ({ ok: false, code });

export async function pinPackageItem(
  tx: Tx,
  access: BillingWriteAccess,
  input: { customerId: string; itemId: string; serviceId: string; branchId: string },
): Promise<PinResult> {
  if (!uuid.safeParse(input.itemId).success) throw scopedNotFound();
  const itemId = input.itemId.toLowerCase();
  const serviceId = input.serviceId.toLowerCase();
  const branchId = input.branchId.toLowerCase();

  const kept = await resolveBillingCustomer(tx, access.customer, input.customerId);
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT p.id
    FROM customer_package_items i
    JOIN customer_packages p ON p.tenant_id = i.tenant_id AND p.id = i.package_id
    WHERE i.id = ${itemId} AND p.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})`);
  const pkg = await lockPackage(tx, foundInScope(rows).id);
  if (!pkg) throw scopedNotFound();
  await requireWritable(tx, access, kept, pkg.branchId);
  // An edit that committed while the lock was awaited may have replaced the line.
  const item = (await lockItems(tx, pkg.id)).find((line) => line.id === itemId);
  if (!item) throw scopedNotFound();

  if (item.serviceId !== serviceId) return refuse('SERVICE_MISMATCH');
  if (pkg.branchId !== null && pkg.branchId !== branchId) return refuse(CODES.BRANCH_UNAVAILABLE);
  if (pkg.status === 'cancelled' || pkg.status === 'expired' || pkg.expired)
    return refuse(CODES.PACKAGE_NOT_ACTIVE);
  if (item.sessionsIncluded !== null && item.taken >= item.sessionsIncluded)
    return refuse(CODES.PACKAGE_EXHAUSTED);
  if (pkg.status !== 'active') return refuse(CODES.PACKAGE_NOT_ACTIVE);
  return { ok: true, itemId: item.id };
}
