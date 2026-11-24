// S6-06b (Q-51 1a; invariants 1, 4, 7): the durable half of keyword opt-out. Ingest only enqueues
// ids when the text matches; this job re-reads the message under the envelope tenant's RLS,
// re-checks every condition (never trusts the producer) and records the opt-out through the one
// writer. A missing, recalled or non-matching message ends quietly. Text is never logged or put
// into an error; any failure is thrown as is and retried by the queue, the message stays stored.
import { sql } from 'drizzle-orm';
import { matchesOptOutKeyword } from '@spamkt/shared';
import type { JobHandler, JobHandlers } from '../../platform/queue/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { applyOptOutChange } from './opt-out-write.repository.js';

const audit = new AuditWriter();

const handler: JobHandler = {
  async handle(tx, data) {
    const messageId = String(data.messageId);
    const sentAt = String(data.sentAt);
    const { rows } = await tx.execute<{
      text: string | null;
      origin: string;
      direction: string;
      recalledAt: string | null;
      contentKind: string;
      threadType: string;
      customerId: string | null;
    }>(sql`
      SELECT m.text, m.origin, m.direction, m.recalled_at AS "recalledAt",
             m.content_kind AS "contentKind", c.thread_type AS "threadType",
             c.customer_id AS "customerId"
        FROM messages m
        JOIN conversations c ON c.tenant_id = m.tenant_id AND c.id = m.conversation_id
       WHERE m.tenant_id = current_setting('app.tenant_id')::uuid
         AND m.id = ${messageId}::uuid AND m.sent_at = ${sentAt}::timestamptz
         AND m.conversation_id = ${String(data.conversationId)}::uuid`);
    const m = rows[0];
    if (
      m === undefined ||
      m.origin !== 'customer' ||
      m.direction !== 'inbound' ||
      m.contentKind !== 'text' ||
      m.recalledAt !== null ||
      m.threadType !== 'user' ||
      m.customerId === null ||
      m.text === null ||
      !matchesOptOutKeyword(m.text)
    )
      return;
    await applyOptOutChange(tx, audit, m.customerId, {
      action: 'opted_out',
      source: 'customer_keyword',
      message: { id: messageId, sentAt },
    });
  },
};

export const OPT_OUT_DETECT_HANDLERS: JobHandlers = {
  'customer.opt_out_detect': { 1: handler },
};
