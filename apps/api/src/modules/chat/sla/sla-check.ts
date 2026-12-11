// S3-16c; US-INB-14; brainstorm §3.4-3.6; CLAUDE.md invariants 1, 2, 7: the sla.check runner
// (`reminder` queue). The job (S3-16b) carries the conversation id only; its id is the UUID v5 of
// (conversation, mark), so a job of an older mark is ignored. Every read and write runs in
// job.inTenant (the envelope's tenant, spa_app under RLS) and compares instants with the DB clock
// as canonical text. Not due: the job sleeps (at most SLA_RECHECK_MAX_MS a round, so a changed
// threshold applies). Due: ONE transaction computes the recipients (sla-recipients.ts), then
// compare-and-sets sla_notified_since (a second run, or a redelivery, finds it set: one alert per
// wait) and at once writes the `sla` notifications + push.notify, the bell and
// conversation.sla_overdue.
// Ids and the instant only; no audit (brainstorm §7.7).
import { effectiveSlaMinutes } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import type { JobHandlers, JobRunner } from '../../../platform/queue/index.js';
import { accountBranchIdsSql } from '../../channel/channel-health.repository.js';
import {
  CONVERSATION_SLA_OVERDUE_EVENT,
  NOTIFICATIONS_CHANGED_EVENT,
  writeChatEvent,
} from '../chat-events.js';
import { enqueueNotificationPush } from '../notifications/notifications.repository.js';
import { slaJobId } from './sla.repository.js';
import { slaRecipients } from './sla-recipients.js';

/** The longest sleep of one round before the state is read again. */
export const SLA_RECHECK_MAX_MS = 300_000;
/** notifications.changed takes at most this many users per event. */
const BELL_BATCH = 50;

const isoOf = (value: SQL) =>
  sql`to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

interface Waiting {
  readonly awaitingIso: string;
  readonly slaMinutes: number;
  readonly dueInMs: number;
}

/** The current wait of the conversation, or null when there is nothing to alert. */
async function readWaiting(tx: Tx, conversationId: string): Promise<Waiting | null> {
  const { rows } = await tx.execute<{
    awaitingIso: string | null;
    notified: boolean;
    settings: unknown;
  }>(sql`SELECT ${isoOf(sql`c.awaiting_reply_since`)} AS "awaitingIso",
      c.sla_notified_since IS NOT DISTINCT FROM c.awaiting_reply_since AS notified,
      t.settings
    FROM conversations c JOIN tenants t ON t.id = c.tenant_id
    WHERE c.id = ${conversationId}::uuid`);
  const row = rows[0];
  if (row === undefined || row.awaitingIso === null || row.notified) return null;
  const slaMinutes = effectiveSlaMinutes(row.settings);
  if (slaMinutes === null) return null;
  const due = await tx.execute<{ dueInMs: number }>(sql`SELECT greatest(0, ceil(extract(epoch FROM
      (${row.awaitingIso}::timestamptz + make_interval(mins => ${slaMinutes}::int)
        - clock_timestamp())) * 1000))::float8 AS "dueInMs"`);
  return { awaitingIso: row.awaitingIso, slaMinutes, dueInMs: due.rows[0]!.dueInMs };
}

/** The alert of one wait, in one transaction; `not_due` when the DB clock disagrees yet. The
 * recipients (up to thousands of permission reads) are computed BEFORE the compare-and-set takes
 * the conversation row lock (ingest and replies wait on it), and the inserts follow it at once
 * (review #696). A wait that changed meanwhile fails the guarded UPDATE: recipients discarded. */
async function alertOverdue(
  tx: Tx,
  conversationId: string,
  waiting: Waiting,
): Promise<'alerted' | 'not_due' | 'gone'> {
  const { awaitingIso, slaMinutes } = waiting;
  const pending = sql`awaiting_reply_since = ${awaitingIso}::timestamptz
    AND sla_notified_since IS DISTINCT FROM awaiting_reply_since`;
  const due = sql`awaiting_reply_since
    <= clock_timestamp() - make_interval(mins => ${slaMinutes}::int)`;
  // S15-04b (ADR 0003 M5): the recipients follow the account's branch list, read here.
  const read = await tx.execute<{
    accountId: string;
    branchIds: string[];
    customerId: string | null;
    same: boolean;
    due: boolean;
  }>(sql`SELECT channel_account_id::text AS "accountId",
      ${accountBranchIdsSql(sql`conversations.channel_account_id`)} AS "branchIds",
      customer_id::text AS "customerId",
      coalesce(${pending}, false) AS same, coalesce(${due}, false) AS due
    FROM conversations WHERE id = ${conversationId}::uuid`);
  const conv = read.rows[0];
  if (conv === undefined || !conv.same) return 'gone';
  if (!conv.due) return 'not_due';
  const { accountId, branchIds, customerId } = conv;
  const recipients = await slaRecipients(tx, {
    id: conversationId,
    channelAccountId: accountId,
    branchIds,
    customerId,
  });
  // The same guards, and the account/customer the recipients were computed for. A branch list
  // changed between the two statements is not guarded here: opening the notification checks the
  // reader's permissions again (permissions.md §7.1 item 2g).
  const marked = await tx.execute(sql`UPDATE conversations
      SET sla_notified_since = awaiting_reply_since, updated_at = now()
    WHERE id = ${conversationId}::uuid AND ${pending} AND ${due}
      AND channel_account_id = ${accountId}::uuid
      AND customer_id IS NOT DISTINCT FROM ${customerId}::uuid`);
  if (marked.rowCount !== 1) {
    const { rows } = await tx.execute<{ same: boolean }>(sql`SELECT coalesce(${pending}, false)
        AS same FROM conversations WHERE id = ${conversationId}::uuid`);
    return rows[0]?.same === true ? 'not_due' : 'gone';
  }
  const notified: string[] = [];
  for (const userId of recipients) {
    const id = uuidv7();
    const inserted = await tx.execute(sql`INSERT INTO notifications (id, tenant_id, user_id, kind,
        conversation_id, ref_id, dedupe_key)
      VALUES (${id}, current_setting('app.tenant_id')::uuid, ${userId}::uuid, 'sla',
        ${conversationId}::uuid, NULL, ${`sla:${conversationId}:${awaitingIso}`})
      ON CONFLICT (tenant_id, user_id, dedupe_key) DO NOTHING`);
    if (inserted.rowCount === 1) {
      await enqueueNotificationPush(tx, id);
      notified.push(userId);
    }
  }
  for (let i = 0; i < notified.length; i += BELL_BATCH) {
    const userIds = notified.slice(i, i + BELL_BATCH);
    await writeChatEvent(tx, NOTIFICATIONS_CHANGED_EVENT, { userIds });
  }
  await writeChatEvent(tx, CONVERSATION_SLA_OVERDUE_EVENT, {
    conversationId,
    awaitingReplySince: awaitingIso,
  });
  return 'alerted';
}

const runner: JobRunner = {
  async run(data, job) {
    const conversationId = String(data.conversationId).toLowerCase();
    const waiting = await job.inTenant((tx) => readWaiting(tx, conversationId));
    if (waiting === null) return;
    // A job of an older mark of this conversation: the current mark has its own job.
    if (slaJobId(conversationId, waiting.awaitingIso) !== job.jobId.toLowerCase()) return;
    if (waiting.dueInMs > 0) {
      await job.delay(Math.min(waiting.dueInMs + 250, SLA_RECHECK_MAX_MS));
    }
    const outcome = await job.inTenant((tx) => alertOverdue(tx, conversationId, waiting));
    if (outcome === 'not_due') await job.delay(1000);
  },
};

/** The handlers of the `reminder` queue (worker.module.ts WORKER_REGISTRATIONS). */
export function createSlaCheckHandlers(): JobHandlers {
  return { 'sla.check': { 1: runner } };
}
