// S7-10a; erd.md decisions 42, 52. Reporting attribution runs after ingest commits, never inside it.
// Lock exactly one customer, then enrollments by id, then recipients by id. A merge that moved the
// conversation while the customer lock was pending is retried by reconciliation in a fresh tx.
import { attributeReply } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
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
  const result =
    await tx.execute(sql`UPDATE campaign_recipients SET replied_at = ${m.sentAt}::timestamptz
    WHERE id = ${recipientId}::uuid AND status = 'sent'
      AND (replied_at IS NULL OR replied_at > ${m.sentAt}::timestamptz)`);
  return (result.rowCount ?? 0) === 1 ? 'attributed' : 'none';
}

/** Pub/sub has no replay: scan without locks, commit, then isolate each retry's locks and errors. */
export async function reconcileReplies(
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
  limit = 100,
): Promise<{ attributed: number; failed: number }> {
  const candidates = await run(async (tx) => {
    const { rows } = await tx.execute<InboundMessage>(sql`SELECT inbound.id::text AS "messageId",
        to_char(inbound.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "sentAt"
      FROM campaign_recipients r
      CROSS JOIN LATERAL (
        SELECT m.id, m.sent_at FROM messages m
        WHERE m.tenant_id = r.tenant_id AND m.conversation_id = r.conversation_id
          AND m.direction = 'inbound' AND m.origin = 'customer' AND m.recalled_at IS NULL
          AND m.sent_at > r.message_sent_at AND m.sent_at <= r.message_sent_at + interval '72 hours'
        ORDER BY m.sent_at, m.id LIMIT 1
      ) inbound
      WHERE r.status = 'sent' AND r.replied_at IS NULL
        AND r.message_sent_at >= now() - interval '72 hours' AND r.message_sent_at IS NOT NULL
        AND r.conversation_id IS NOT NULL
      ORDER BY r.message_sent_at, r.id LIMIT ${limit}`);
    return rows;
  });
  let attributed = 0;
  let failed = 0;
  for (const candidate of candidates) {
    try {
      if ((await run((tx) => attributeInboundMessage(tx, candidate))) === 'attributed')
        attributed += 1;
    } catch {
      // No message content or SQL errors in logs; a later tick retries this candidate.
      failed += 1;
    }
  }
  return { attributed, failed };
}
