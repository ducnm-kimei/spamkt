import { createHash, randomBytes } from 'node:crypto';
import { BOOKING_LINK_MAX_LIVE, type Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { findByKey } from '../chat/inbound/message.repository.js';
import { loadMessage } from '../chat/send/outbound.repository.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { branchCovered } from './booking-access.js';

type Target = { customerId: string; branchId: string; id: string };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
const linkView = (row: { id: string; expiresAt: Date | string }) => ({
  id: row.id,
  expiresAt: new Date(row.expiresAt).toISOString(),
});
/** Serialize retries before the customer/branch cap lock; all reads remain under RLS. */
export async function replay(
  tx: Tx,
  tenantId: string,
  userId: string,
  id: string,
  key: string,
  accountId: string,
) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`booking_send:${tenantId}:${key}`},0))`,
  );
  const existing = await findByKey(tx, accountId, 'external_message_id', key, null);
  if (existing === null) return undefined;
  if ('placeholder' in existing) throw scopedNotFound();
  const row = await loadMessage(tx, existing.messageId, existing.sentAt);
  if (!row) return undefined;
  if (row.conversationId !== id || row.sentByUserId !== userId) throw scopedNotFound();
  const token = row.rawText?.match(/\/dat-lich\/([A-Za-z0-9_-]{43})$/)?.[1];
  if (!token) throw scopedNotFound();
  const link = (
    await tx.execute<{ id: string; expiresAt: Date }>(sql`
    SELECT id::text,expires_at AS "expiresAt" FROM booking_links
    WHERE token_digest=${digest(Buffer.from(token, 'base64url'))}
      AND conversation_id=${id} AND created_by=${userId} AND purpose='booking'`)
  ).rows[0];
  if (!link) throw scopedNotFound();
  return { link: linkView(link), message: row.message, replayed: true };
}
/** ADR 0003 M10: the branches a booking link from this account may carry: the account's branch
 * list ∩ active branches ∩ the caller's appointment.create scope (same test as a staff booking). */
export async function choosableBranches(
  tx: Tx,
  userId: string,
  createScope: Scope,
  accountId: string,
): Promise<{ id: string; name: string }[]> {
  const { rows } = await tx.execute<{ id: string; name: string }>(sql`
    SELECT b.id::text AS id, b.name FROM channel_account_branches cab
    JOIN branches b ON b.tenant_id = cab.tenant_id AND b.id = cab.branch_id
    WHERE cab.channel_account_id = ${accountId} AND b.status = 'active'
    ORDER BY b.name, b.id`);
  const p = { isOwner: false, permissions: { 'appointment.create': createScope } };
  const choices: { id: string; name: string }[] = [];
  for (const row of rows)
    if (await branchCovered(tx, userId, p, row.id, true))
      choices.push({ id: row.id.toLowerCase(), name: row.name });
  return choices;
}
export async function createLink(tx: Tx, tenantId: string, userId: string, target: Target) {
  const { customerId, branchId, id: conversationId } = target;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`booking_link:${tenantId}:${customerId}:${branchId}`},0))`,
  );
  // Match inbound/thread.repository.ts: customer before conversation (including the link FK lock).
  await tx.execute(sql`SELECT id FROM customers WHERE id=${customerId} FOR NO KEY UPDATE`);
  const revoked = await tx.execute<{ id: string }>(sql`WITH live AS (
    SELECT id,row_number() OVER (ORDER BY created_at,id) AS position,count(*) OVER () AS total
    FROM booking_links WHERE customer_id=${customerId} AND branch_id=${branchId}
      AND purpose='booking' AND campaign_id IS NULL AND revoked_at IS NULL
      AND expires_at>clock_timestamp()
  ) UPDATE booking_links SET revoked_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE id IN (SELECT id FROM live WHERE position<=total-${BOOKING_LINK_MAX_LIVE - 1}) RETURNING id::text`);
  const bytes = randomBytes(32);
  const row = (
    await tx.execute<{ id: string; expiresAt: Date }>(sql`INSERT INTO booking_links
    (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
    VALUES (${uuid()},${tenantId},${customerId},${branchId},${conversationId},'booking',
      ${digest(bytes)},now()+interval '7 days',${userId}) RETURNING id::text,expires_at AS "expiresAt"`)
  ).rows[0]!;
  return {
    link: linkView(row),
    token: bytes.toString('base64url'),
    revokedLinkIds: revoked.rows.map((r) => r.id),
  };
}

/** S6-09c (erd.md decision 47): the booking link of one campaign message, inside the campaign.send
 * runner's transaction. Outside the cap of 3 live staff links (no advisory lock, no customer lock,
 * nothing revoked); created_by is the campaign's creator. The caller makes the token first
 * (newCampaignLinkToken) and inserts the link only once the message is certain to be queued. */
export function newCampaignLinkToken(): { bytes: Buffer; token: string } {
  const bytes = randomBytes(32);
  return { bytes, token: bytes.toString('base64url') };
}

export async function createCampaignLink(
  tx: Tx,
  input: {
    tenantId: string;
    customerId: string;
    branchId: string;
    conversationId: string;
    campaignId: string;
    createdBy: string;
    bytes: Buffer;
  },
): Promise<void> {
  await tx.execute(sql`INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,
      purpose,token_digest,expires_at,created_by,campaign_id)
    VALUES (${uuid()},${input.tenantId},${input.customerId},${input.branchId},${input.conversationId},
      'booking',${digest(input.bytes)},now()+interval '7 days',${input.createdBy},${input.campaignId})`);
}
