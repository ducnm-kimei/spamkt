// Per-account send processor (S2-14c; CLAUDE.md invariants 1, 4, 6, 7): the `message.send` runner of
// send-<account>. Each DB step is its own short inTenant transaction; the limiter and the gateway
// wait run between them. send_attempts moves before the push (one push per attempt, the claim fence
// decides the rest); `unknown` is final (reconciled from the echo, #63). No logging at all.
import { sendCommandSchema, type SendPriority, ZALO_SEND_MAX_ATTEMPT } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Tx } from '../../../platform/db/index.js';
import type { JobHandlers, JobRunner } from '../../../platform/queue/index.js';
import type { LockedAccount } from '../../channel/inbound/ingest.js';
import { type GatewayTiming, sendThroughGateway } from './gateway-client.js';
import { CORE_SEND_LIMITS, type CoreSendLimits, releaseSend, reserveSend } from './send-rate.js';
import * as result from './send-result.js';

type Text =
  'channelAccountId' | 'origin' | 'text' | 'externalMessageId' | 'threadType' | 'threadId';
type Row = result.SendTarget &
  Record<Text, string> & { sendStatus: string | null } & {
    sendError: string | null;
    sendAttempts: number;
    account: Omit<LockedAccount, 'statusChangedAt'> & { statusChangedAt: string };
  };
/** Codes the gateway answers only when the command never left: the limiter slot is returned. */
const NOT_SENT = new Set(
  'not_connected temporary rate_limited invalid_command quote_unsupported'.split(' '),
);
const notAccepted = (): result.SendOutcome => ({ kind: 'not_accepted' }); // rejects before the push

async function load(tx: Tx, messageId: string): Promise<Row | undefined> {
  const { rows } = await tx.execute<Row>(sql`SELECT m.id::text AS "id", m.sent_at::text AS "sentAt",
      m.conversation_id::text AS "conversationId", m.channel_account_id::text AS "channelAccountId",
      m.origin, m.text, m.external_message_id::text AS "externalMessageId",
      m.send_status AS "sendStatus", m.send_error AS "sendError", m.send_attempts AS "sendAttempts",
      c.thread_type AS "threadType", c.thread_id AS "threadId", json_build_object('id', a.id,
        'tenantId', a.tenant_id, 'branchId', a.branch_id, 'kind', a.kind, 'lifecycle', a.lifecycle,
        'sessionState', a.session_state, 'statusChangedAt', a.status_changed_at,
        'selfUid', a.self_uid) AS "account"
    FROM messages m
    JOIN conversations c ON c.tenant_id = m.tenant_id AND c.id = m.conversation_id
    JOIN channel_accounts a ON a.tenant_id = m.tenant_id AND a.id = m.channel_account_id
    WHERE m.id = ${messageId}::uuid`);
  return rows[0] && { ...rows[0], sendAttempts: Number(rows[0].sendAttempts) };
}

/** The `message.send` v1 runner of the send queues; close() ends its Redis connection. */
export function createSendHandlers(deps: {
  connect: () => Redis;
  limits?: CoreSendLimits;
  timing?: GatewayTiming;
  random?: () => number;
  now?: () => number;
}): { handlers: JobHandlers; close(): Promise<void> } {
  const { limits = CORE_SEND_LIMITS, now = Date.now } = deps;
  let redis: Redis | undefined;
  const conn = () => (redis ??= deps.connect().on('error', () => undefined)); // awaited commands fail

  const runner: JobRunner = {
    async run(data, ctx): Promise<void> {
      const { channelAccountId: account, addedAt = now() } = ctx;
      const priority = data.priority as SendPriority;
      if (account === undefined) return;
      let ready: { row: Row; attempt: number; member: string } | { waitMs: number };
      try {
        const row = await ctx.inTenant((tx) => load(tx, String(data.messageId)));
        if (!row || row.channelAccountId !== account || row.sendStatus !== 'queued') return;
        if (row.origin !== 'staff' && row.origin !== 'campaign') return;
        const attempt = row.sendAttempts;
        if (row.account.lifecycle === 'removed')
          return await ctx.inTenant((tx) => result.markSendFailed(tx, row, 'channel_removed'));
        if (now() > addedAt + result.SEND_RETRY_WINDOW_MS || attempt > ZALO_SEND_MAX_ATTEMPT)
          return await ctx.inTenant((tx) =>
            result.markSendFailed(tx, row, row.sendError ?? 'temporary'),
          );
        const member = `${row.externalMessageId}:${attempt}`;
        const kind = priority === 'manual' ? 'send' : 'bulk';
        const reserved = await reserveSend(conn(), account, member, kind, limits, deps.random);
        if (reserved.ok) {
          const claimed = await ctx.inTenant((tx) =>
            tx.execute(sql`UPDATE messages SET send_attempts = send_attempts + 1, updated_at = now()
              WHERE id = ${row.id}::uuid AND sent_at = ${row.sentAt}::timestamptz
                AND send_status = 'queued' AND send_attempts = ${attempt} RETURNING id`),
          );
          if (claimed.rows.length === 0) return await releaseSend(conn(), account, member);
        }
        ready = reserved.ok ? { row, attempt, member } : { waitMs: reserved.waitMs };
      } catch (error) {
        // Nothing was pushed: a not-sent attempt, retried while the window lasts.
        const retry = now() + result.SEND_RETRY_BASE_MS < addedAt + result.SEND_RETRY_WINDOW_MS;
        if (retry) return ctx.delay(result.SEND_RETRY_BASE_MS);
        throw error;
      }
      if ('waitMs' in ready) return ctx.rateLimit(ready.waitMs);

      const { row, attempt, member } = ready;
      const command = sendCommandSchema.safeParse({
        tenantId: ctx.tenantId,
        channelAccountId: account,
        externalMessageId: row.externalMessageId,
        origin: row.origin,
        priority,
        threadType: row.threadType,
        threadId: row.threadId,
        content: { type: 'text', text: row.text },
        quoteMsgId: null,
      });
      const decision: result.SendDecision = command.success
        ? result.decideSendOutcome(
            await sendThroughGateway(conn(), command.data, attempt, deps.timing).catch(notAccepted),
            { attemptsMade: attempt + 1, addedAt, now: now() },
          )
        : { action: 'failed', code: 'invalid_command' };
      const locked = { ...row.account, statusChangedAt: new Date(row.account.statusChangedAt) };
      await ctx.inTenant((tx) => result.applySendDecision(tx, row, locked, decision));
      const free =
        decision.action === 'retry' ||
        (decision.action === 'failed' && NOT_SENT.has(decision.code));
      if (free) await releaseSend(conn(), account, member).catch(() => undefined); // best effort
      if (decision.action === 'retry') return ctx.delay(decision.delayMs);
    },
  };
  return {
    handlers: { 'message.send': { 1: runner } },
    async close() {
      const current = redis;
      redis = undefined;
      await current?.quit().catch(() => current.disconnect());
    },
  };
}
