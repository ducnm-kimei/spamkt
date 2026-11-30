// S7-10a; erd.md decisions 42, 52. Reporting attribution runs after ingest commits, never inside it.
// Lock exactly one customer, then enrollments by id, then recipients by id. A merge that moved the
// conversation while the customer lock was pending is retried by reconciliation in a fresh tx.
import { attributeReply } from '@spamkt/shared';
import { createLogger, LOG, type AppLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';

type InboundMessage = { messageId: string; sentAt: string };

export async function attributeInboundMessage(
  tx: Tx,
  input: InboundMessage,
): Promise<'attributed' | 'none'> {
  const message = await tx.execute<{
    conversationId: string;
    customerId: string;
    sentAt: string;
    receivedAt: number;
    text: string | null;
  }>(sql`SELECT m.conversation_id::text AS "conversationId", c.customer_id::text AS "customerId",
      to_char(m.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "sentAt",
      (extract(epoch FROM m.sent_at) * 1000)::float8 AS "receivedAt",
      CASE WHEN m.content_kind = 'text' THEN m.text ELSE NULL END AS text
    FROM messages m JOIN conversations c ON c.tenant_id = m.tenant_id AND c.id = m.conversation_id
    WHERE m.id = ${input.messageId}::uuid AND m.sent_at = ${input.sentAt}::timestamptz
      AND m.direction = 'inbound' AND m.origin = 'customer' AND m.recalled_at IS NULL
      AND c.thread_type = 'user' AND c.customer_id IS NOT NULL`);
  const m = message.rows[0];
  if (m === undefined) return 'none';

  const customer = await tx.execute(sql`SELECT id FROM customers
    WHERE id = ${m.customerId}::uuid FOR NO KEY UPDATE`);
  if (customer.rows.length === 0) return 'none';
  const conversation = await tx.execute<{ customerId: string | null }>(sql`
    SELECT customer_id::text AS "customerId" FROM conversations WHERE id = ${m.conversationId}::uuid`);
  // Never follow the new owner while holding the old owner's lock (merge locks two customers).
  if (conversation.rows[0]?.customerId !== m.customerId) return 'none';

  const candidates = await tx.execute<{ id: string; enrollment: string | null }>(sql`
    SELECT id::text AS id, enrollment_id::text AS enrollment FROM campaign_recipients
    WHERE conversation_id = ${m.conversationId}::uuid AND status = 'sent'
      AND message_sent_at IS NOT NULL AND message_sent_at < ${m.sentAt}::timestamptz
      AND message_sent_at >= ${m.sentAt}::timestamptz - interval '72 hours'`);
  if (candidates.rows.length === 0) return 'none';
  const enrollments = [
    ...new Set(candidates.rows.flatMap((r) => (r.enrollment === null ? [] : [r.enrollment]))),
  ];
  if (enrollments.length > 0)
    await tx.execute(sql`SELECT id FROM campaign_enrollments
      WHERE id IN (${sql.join(
        enrollments.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      ORDER BY id FOR UPDATE`);
  const ids = sql.join(
    candidates.rows.map(({ id }) => sql`${id}::uuid`),
    sql`, `,
  );
  await tx.execute(sql`SELECT id FROM campaign_recipients
    WHERE id IN (${ids}) ORDER BY id FOR UPDATE`);

  // Re-read after waiting: an outcome/transition may have changed a candidate's status.
  const recipients = await tx.execute<{
    recipientId: string;
    conversationId: string;
    status: string;
    sentAt: number;
  }>(sql`SELECT id::text AS "recipientId", conversation_id::text AS "conversationId", status,
      (extract(epoch FROM message_sent_at) * 1000)::float8 AS "sentAt"
    FROM campaign_recipients WHERE id IN (${ids}) AND status = 'sent'
      AND conversation_id = ${m.conversationId}::uuid AND message_sent_at IS NOT NULL
      AND message_sent_at < ${m.sentAt}::timestamptz
      AND message_sent_at >= ${m.sentAt}::timestamptz - interval '72 hours'`);
  const recipientId = attributeReply({
    conversationId: m.conversationId,
    receivedAt: m.receivedAt,
    text: m.text,
    recipients: recipients.rows,
  });
  if (recipientId === null) return 'none';
  const updated = await tx.execute<{
    campaign: string;
  }>(sql`UPDATE campaign_recipients SET replied_at = ${m.sentAt}::timestamptz
    WHERE id = ${recipientId}::uuid AND status = 'sent'
      AND (replied_at IS NULL OR replied_at > ${m.sentAt}::timestamptz)
    RETURNING campaign_id::text AS campaign`);
  if (updated.rows.length !== 1) return 'none';
  const campaignId = updated.rows[0]!.campaign;
  await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
    VALUES (${uuidv5(`${recipientId.toLowerCase()}/campaign-progress-reply`, uuidv5.URL)}::uuid,
      current_setting('app.tenant_id')::uuid, 'campaign.progress', 1,
      ${JSON.stringify({ campaignId })}::jsonb)
    ON CONFLICT DO NOTHING`);
  return 'attributed';
}

/** Pub/sub has no replay: scan without locks, commit, then isolate each retry's locks and errors. */
export async function reconcileReplies(
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
  limit = 100,
  logger: AppLogger = createLogger('warn'),
): Promise<{ attributed: number; failed: number }> {
  const candidates = await run(async (tx) => {
    const { rows } = await tx.execute<{ messages: InboundMessage[] }>(sql`SELECT replies.messages
      FROM campaign_recipients r
      CROSS JOIN LATERAL (
        SELECT json_agg(inbound ORDER BY inbound."sentAt", inbound."messageId") AS messages
        FROM (
          SELECT m.id::text AS "messageId",
            to_char(m.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "sentAt"
          FROM messages m
          WHERE m.tenant_id = r.tenant_id AND m.conversation_id = r.conversation_id
            AND m.direction = 'inbound' AND m.origin = 'customer' AND m.recalled_at IS NULL
            AND m.sent_at > r.message_sent_at AND m.sent_at <= r.message_sent_at + interval '72 hours'
          ORDER BY m.sent_at, m.id LIMIT 5
        ) inbound
        HAVING count(*) > 0
      ) replies
      WHERE r.status = 'sent' AND r.replied_at IS NULL
        AND r.message_sent_at >= now() - interval '72 hours' AND r.message_sent_at IS NOT NULL
        AND r.conversation_id IS NOT NULL
      ORDER BY r.message_sent_at DESC, r.id LIMIT ${limit}`);
    return rows;
  });
  let attributed = 0;
  let failed = 0;
  for (const { messages } of candidates) {
    for (const message of messages) {
      try {
        if ((await run((tx) => attributeInboundMessage(tx, message))) === 'attributed') {
          attributed += 1;
          break;
        }
      } catch {
        // No message content, ids or SQL errors in logs; retry the next message in a fresh tx.
        failed += 1;
        logger.warn(LOG.requestFailed, { code: 'CAMPAIGN_REPLY_RECONCILE_FAILED', count: 1 });
      }
    }
  }
  return { attributed, failed };
}
