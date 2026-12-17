// S12-01b: the portal customer's lock and pending cap, run inside the caller's withTenant
// transaction. Same order as booking-link.repository.ts:createLink: advisory lock, then the
// customer row (FOR NO KEY UPDATE), so two portal requests of one customer never interleave.
import { PORTAL_BOOKING_MAX_PENDING } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { customerLineage } from '../customer/customer-merge.repository.js';

export async function lockPortalCustomerAndCheckCap(
  tx: Tx,
  tenantId: string,
  customerId: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`portal_booking:${tenantId}:${customerId}`},0))`,
  );
  const customer = (
    await tx.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM customers WHERE id=${customerId}::uuid AND merged_into_id IS NULL FOR NO KEY UPDATE`,
    )
  ).rows[0];
  if (!customer) throw new AppException(401, 'PORTAL_SESSION_INVALID');
  const pending = (
    await tx.execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM appointments
      WHERE source='customer_app' AND status IN ('pending','proposed')
        AND customer_id = ANY(${customerLineage(sql`${customerId}::uuid`)})`)
  ).rows[0]!.count;
  if (pending >= PORTAL_BOOKING_MAX_PENDING) throw new AppException(409, 'TOO_MANY_PENDING');
}
