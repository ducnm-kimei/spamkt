// S3-16b; US-INB-14/15; brainstorm §3.2-3.3; CLAUDE.md invariants 1, 4, 7: the waiting mark,
// the response event and the sla.check job of one stored message, in the caller's transaction
// (withTenant, spa_app under RLS). Called after the message row is written; any error here rolls
// the whole message back (the ingest retries), it is never swallowed. Timestamps are read and
// compared as the DB's canonical text; the job carries the conversation id only.
import { effectiveSlaMinutes, type MessageDelivery, type MessageOrigin } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import { enqueue } from '../../../platform/queue/index.js';
import { nextSla, type SlaContext, type SlaFacts } from './sla-state.js';

/** Namespace of the sla.check job ids (UUID v5); fixed forever. */
export const SLA_JOB_NAMESPACE = 'c4a7e1d2-8b3f-4e6a-9d15-7f2b0c8e3a61';

/** The job id of the wait of `conversationId` that started at `awaitingIso` (canonical text). */
export function slaJobId(conversationId: string, awaitingIso: string): string {
  return uuidv5(`${conversationId.toLowerCase()}|${awaitingIso}`, SLA_JOB_NAMESPACE);
}

/** Canonical UTC text of a timestamptz, microseconds. */
const isoOf = (value: SQL) =>
  sql`to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export interface SlaMessageInput {
  readonly conversationId: string;
  readonly messageId: string;
  readonly sentAt: string;
  readonly origin: MessageOrigin;
  readonly delivery: MessageDelivery;
  readonly responderUserId: string | null;
}

/** The caller holds the conversation row lock (ingest `lockConversation`, outbound
 * `lockConversationState`), so marks of one conversation are serialized. */
export async function applySlaMessage(tx: Tx, input: SlaMessageInput): Promise<void> {
  const { conversationId } = input;
  const { rows } = await tx.execute<{
    threadType: string;
    status: string;
    awaitingSince: string | null;
    notifiedSince: string | null;
    sentAt: string;
    beforeMark: boolean | null;
  }>(sql`SELECT thread_type AS "threadType", status,
      ${isoOf(sql`awaiting_reply_since`)} AS "awaitingSince",
      ${isoOf(sql`sla_notified_since`)} AS "notifiedSince",
      ${isoOf(sql`${input.sentAt}::timestamptz`)} AS "sentAt",
      ${input.sentAt}::timestamptz < awaiting_reply_since AS "beforeMark"
    FROM conversations WHERE id = ${conversationId}`);
  const row = rows[0];
  if (row === undefined) throw new Error('SLA_CONVERSATION_NOT_FOUND');
  if (row.threadType !== 'user') return;
  // Read after applyConversation: still `done` means this customer message (older than "done")
  // did not reopen the conversation, so it starts no wait.
  if (input.origin === 'customer' && row.status === 'done') return;
  const { awaitingSince, notifiedSince, sentAt: t } = row;
  // Other visible messages of the conversation after this one (messages_conversation_recent_idx).
  const others = sql`conversation_id = ${conversationId} AND merged_into_id IS NULL
    AND id <> ${input.messageId} AND sent_at > ${t}::timestamptz`;
  const facts: SlaFacts = { replyAfter: false, nextCustomerAfter: null };
  const customer = input.origin === 'customer';
  const reply = input.origin === 'staff' || input.origin === 'other_device';
  if (customer && (awaitingSince === null || row.beforeMark === true)) {
    const before =
      awaitingSince === null ? sql`` : sql`AND sent_at < ${awaitingSince}::timestamptz`;
    const found = await tx.execute<{ replyAfter: boolean }>(sql`SELECT EXISTS (SELECT 1
      FROM messages WHERE ${others} AND origin IN ('staff', 'other_device') ${before})
      AS "replyAfter"`);
    facts.replyAfter = found.rows[0]!.replyAfter;
  } else if (reply && awaitingSince !== null && row.beforeMark === false) {
    const found = await tx.execute<{ next: string | null }>(sql`SELECT
        ${isoOf(sql`min(sent_at)`)} AS "next"
      FROM messages WHERE ${others} AND origin = 'customer'`);
    facts.nextCustomerAfter = found.rows[0]!.next;
  }
  let ctx: SlaContext = { slaMinutes: null, now: t };
  if (customer || facts.nextCustomerAfter !== null) {
    const tenant = await tx.execute<{ settings: unknown; now: string }>(sql`SELECT settings,
        ${isoOf(sql`clock_timestamp()`)} AS "now"
      FROM tenants WHERE id = current_setting('app.tenant_id')::uuid`);
    const found = tenant.rows[0];
    if (found === undefined) throw new Error('SLA_TENANT_NOT_FOUND');
    ctx = { slaMinutes: effectiveSlaMinutes(found.settings), now: found.now };
  }
  const state = { awaitingSince, notifiedSince };
  const message = { sentAt: t, origin: input.origin, delivery: input.delivery };
  const decision = nextSla(state, message, facts, ctx);
  const { next, response } = decision;
  let awaitingIso: string | null = null;
  if (next.awaitingSince !== awaitingSince || next.notifiedSince !== notifiedSince) {
    const updated = await tx.execute<{ awaitingIso: string | null }>(sql`UPDATE conversations
      SET awaiting_reply_since = ${next.awaitingSince}::timestamptz,
        sla_notified_since = ${next.notifiedSince}::timestamptz, updated_at = now()
      WHERE id = ${conversationId} RETURNING ${isoOf(sql`awaiting_reply_since`)} AS "awaitingIso"`);
    awaitingIso = updated.rows[0]!.awaitingIso;
  }
  if (response !== null) {
    const responder = input.origin === 'staff' ? input.responderUserId : null;
    const inAt = sql`${response.inboundAt}::timestamptz`;
    const outAt = sql`${response.respondedAt}::timestamptz`;
    await tx.execute(sql`INSERT INTO conversation_response_events (id, tenant_id, conversation_id,
        branch_id, inbound_at, responded_at, responder_user_id, origin, response_seconds)
      SELECT ${uuidv7()}::uuid, c.tenant_id, c.id, c.branch_id, ${inAt}, ${outAt},
        ${responder}::uuid, ${input.origin}::text,
        floor(extract(epoch FROM (${outAt} - ${inAt})))::int
      FROM conversations c WHERE c.id = ${conversationId}
      ON CONFLICT (tenant_id, conversation_id, inbound_at) DO NOTHING`);
  }
  if (decision.schedule && awaitingIso !== null) {
    const tenant = await tx.execute<{ t: string | null }>(
      sql`SELECT current_setting('app.tenant_id', true) AS t`,
    );
    const tenantId = tenant.rows[0]?.t;
    if (!tenantId) throw new Error('SLA_TENANT_REQUIRED');
    // A fixed id conflicts only with the same (conversation, mark), already serialized by the
    // conversation row lock the caller holds: no extra lock (unlike token-cleanup.job.ts).
    const job = { tenantId, type: 'sla.check', version: 1, data: { conversationId } } as const;
    await enqueue(tx, job, undefined, { jobId: slaJobId(conversationId, awaitingIso) });
  }
}
