import { type SQL, sql } from 'drizzle-orm';
import type { AvailabilityInput } from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { loadAvailabilityInput, type AvailabilityParams } from './availability.repository.js';

const rowsOf = async <T>(tx: Tx, query: SQL) =>
  (await tx.execute<T & Record<string, unknown>>(query)).rows;

export async function lockFrame(
  tx: Tx,
  params: AvailabilityParams & {
    resourceCandidateIds: readonly string[];
    performerUserId?: string;
    performerUserIds?: readonly string[];
  },
): Promise<AvailabilityInput> {
  if (params.resourceCandidateIds.length) {
    await rowsOf(
      tx,
      sql`SELECT id FROM resources WHERE id = ANY(${sql.param([...params.resourceCandidateIds])}::uuid[])
      ORDER BY id FOR NO KEY UPDATE`,
    );
  }
  const performerIds =
    params.performerUserIds ?? (params.performerUserId ? [params.performerUserId] : []);
  if (performerIds.length) {
    await rowsOf(
      tx,
      sql`SELECT branch_id FROM branch_performers
      WHERE user_id = ANY(${sql.param([...performerIds])}::uuid[])
      ORDER BY user_id, branch_id FOR NO KEY UPDATE`,
    );
  }
  return loadAvailabilityInput(tx, {
    branchId: params.branchId,
    serviceId: params.serviceId,
    date: params.date,
    ...(params.performerUserId ? { preferredPerformerId: params.performerUserId } : {}),
  });
}

export async function releaseBookingHold(
  tx: Tx,
  ownerId: string,
  kind: 'booking' | 'proposal' | 'portal' = 'booking',
): Promise<void> {
  const owner =
    kind === 'booking'
      ? sql`booking_link_id = ${ownerId}::uuid`
      : kind === 'portal'
        ? sql`customer_id = ${ownerId}::uuid`
        : sql`appointment_id = ${ownerId}::uuid`;
  await tx.execute(sql`UPDATE appointment_holds SET released_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE kind = ${kind} AND ${owner} AND released_at IS NULL`);
}

export async function deleteExpiredHolds(
  tx: Tx,
  limit: number,
): Promise<{ count: number; more: boolean }> {
  const rows = await rowsOf<{ id: string }>(
    tx,
    sql`WITH batch AS (
    SELECT id FROM appointment_holds
    WHERE released_at IS NOT NULL OR expires_at <= clock_timestamp()
    ORDER BY id LIMIT ${limit + 1} FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM appointment_holds h USING (SELECT id FROM batch ORDER BY id LIMIT ${limit}) b
    WHERE h.id = b.id RETURNING h.id
  ) SELECT id::text FROM removed`,
  );
  return { count: rows.length, more: rows.length === limit };
}
