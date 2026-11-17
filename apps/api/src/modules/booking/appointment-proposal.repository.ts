import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { fail, frameFor, type Row } from './appointment-write.repository.js';

/** Called after scoped row lock/version/edge checks, inside the transition transaction. */
export async function createProposal(tx: Tx, row: Row, startsAt: string, userId: string) {
  // Transaction time matches the created_at defaults and the expiry-window CHECKs in 0056.
  const timing = (
    await tx.execute<{ future: boolean; expiresAt: Date }>(sql`
    SELECT ${new Date(startsAt)}::timestamptz > now() AS future,
      LEAST(now() + interval '24 hours', ${new Date(startsAt)}::timestamptz) AS "expiresAt"`)
  ).rows[0]!;
  if (!timing.future || Date.parse(startsAt) === new Date(row.startsAt).getTime())
    throw fail(422, 'BAD_REQUEST');
  const frame = await frameFor(
    tx,
    {
      branchId: row.branchId,
      serviceId: row.serviceId,
      startsAt,
      performerUserId: row.performerUserId ?? undefined,
      resourceId: row.resourceId ?? undefined,
    },
    false,
    row.id,
  );
  const conversation = (
    await tx.execute<{ id: string; customerId: string }>(sql`
    SELECT c.id::text, a.customer_id::text AS "customerId" FROM appointments a
    -- A merge moves conversations to the kept customer; the appointment keeps the old id.
    JOIN conversations c ON c.tenant_id=a.tenant_id AND c.customer_id=COALESCE(
      (SELECT m.merged_into_id FROM customers m WHERE m.tenant_id=a.tenant_id AND m.id=a.customer_id),
      a.customer_id)
      AND c.branch_id=a.branch_id AND c.thread_type='user'
    JOIN channel_accounts ca ON ca.tenant_id=c.tenant_id AND ca.id=c.channel_account_id
      AND ca.branch_id=c.branch_id AND ca.lifecycle='active'
    WHERE a.id=${row.id} ORDER BY c.id LIMIT 1`)
  ).rows[0];
  await tx.execute(sql`INSERT INTO appointment_holds
    (id,tenant_id,kind,appointment_id,branch_id,performer_user_id,resource_id,starts_at,ends_at,blocked_until,expires_at)
    VALUES (${uuid()},current_setting('app.tenant_id')::uuid,'proposal',${row.id},${row.branchId},
      ${frame.performerUserId},${frame.resourceId},${new Date(frame.startsAt)},${new Date(frame.endsAt)},
      ${new Date(frame.blockedUntil)},${timing.expiresAt})`);
  let proposalLink: string | null = null;
  if (conversation) {
    // Same byte-digest convention as credential tokens; the bearer value is returned once only.
    const bytes = randomBytes(32);
    const digest = createHash('sha256').update(bytes).digest();
    await tx.execute(sql`INSERT INTO booking_links
      (id,tenant_id,customer_id,branch_id,conversation_id,purpose,appointment_id,token_digest,expires_at,created_by)
      VALUES (${uuid()},current_setting('app.tenant_id')::uuid,${conversation.customerId},${row.branchId},
        ${conversation.id},'proposal',${row.id},${digest},${timing.expiresAt},${userId})`);
    proposalLink = bytes.toString('base64url');
  }
  await tx.execute(sql`UPDATE appointments SET proposed_starts_at=${new Date(frame.startsAt)},
    proposed_ends_at=${new Date(frame.endsAt)},proposed_expires_at=${timing.expiresAt},
    customer_not_notified=${!conversation} WHERE id=${row.id}`);
  return { proposalLink };
}
