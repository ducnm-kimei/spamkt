// Per-account send processor (S2-14c; CLAUDE.md invariants 1, 4, 6, 7): the `message.send` runner of
// send-<account>. Each DB step is its own short inTenant transaction; the limiter and the gateway
// wait run between them. Claiming attempt N moves send_attempts to N + 1 and send_error to
// IN_FLIGHT in one UPDATE, before the push; every recorded decision replaces IN_FLIGHT (retry: its
// code; sent / failed / unknown: a final status). So a `queued` row still IN_FLIGHT is an attempt
// whose run died (crash, stalled job, failed write after the push): the next run settles THAT
// attempt again (sendThroughGateway never pushes a claimed attempt twice: claim `gateway` -> its
// stored reply or no_result -> unknown; claim `core` -> not sent) and never claims a new one (#63).
// An attempt with no gateway claim is fenced (claim `core`) before a guard decides it: removed
// account -> failed channel_removed; past the retry window or CLAIM_SAFE_MS -> unknown (a late push
// is worse than an unknown the echo reconciles). Nothing runs past SETTLE_MAX_MS: unknown. A job
// never throws (attempts: 1 would leave its row `queued` for good). No logging.
import {
  MAX_SEND_IMAGE_BYTES,
  SEND_IMAGE_MIME_TYPES,
  sendCommandSchema,
  sendResultSchema,
  type SendPriority,
  ZALO_SEND_MAX_ATTEMPT,
  ZALO_SEND_MEDIA_TTL_S,
  zaloSendMediaKey,
} from '@spamkt/shared';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Tx } from '../../../platform/db/index.js';
import type { JobHandlers, JobRunner } from '../../../platform/queue/index.js';
import { CAMPAIGN_QUEUED_MAX_MS } from '../../campaign/campaign-feed.repository.js';
import { evaluateCampaignOfMessage } from '../../campaign/campaign-outcome.repository.js';
import {
  expireCampaignRecipient,
  peekCampaignRecipient,
  type PeekResult,
  prepareCampaignSend,
  type PrepareResult,
  recheckCampaignRetry,
} from '../../campaign/campaign-send.repository.js';
import type { LockedAccount } from '../../channel/inbound/ingest.js';
import {
  fenceSendAttempt,
  GATEWAY_REDIS_OPTIONS,
  type GatewayTiming,
  sendThroughGateway,
} from './gateway-client.js';
import {
  CORE_SEND_LIMITS,
  type CoreSendLimits,
  releaseCampaignQuota,
  releaseSend,
  reserveCampaignQuota,
  reserveSend,
  type SendWait,
} from './send-rate.js';
import * as result from './send-result.js';

type Text =
  'channelAccountId' | 'origin' | 'text' | 'externalMessageId' | 'threadType' | 'threadId';
type Row = result.SendTarget &
  Omit<Record<Text, string>, 'text'> & {
    text: string | null;
    contentKind: string;
    attachmentStorageKey: string | null;
    attachmentMimeType: string | null;
    attachmentSizeBytes: number | null;
    sendStatus: string | null;
    sendError: string | null;
    sendAttempts: number;
    account: Omit<LockedAccount, 'statusChangedAt' | 'statusOrderAt'> & {
      statusChangedAt: string;
      statusOrderAt: string;
    };
  };
/** Codes the gateway answers only when the command never left: the limiter slot is returned.
 * Keep in sync with CAMPAIGN_NOT_SENT_CODES of campaign/campaign-feed.repository.ts. */
const NOT_SENT = new Set(
  'not_connected temporary rate_limited invalid_command quote_unsupported'.split(' '),
);
const notAccepted = (): result.SendOutcome => ({ kind: 'not_accepted' }); // rejects before the push
/** send_error of a `queued` row whose claimed attempt has no recorded decision yet (the CHECK of
 * messages.send_error allows no new code; `unknown` is what that attempt is until settled). */
const IN_FLIGHT = 'unknown';
/** Options of the limiter connection (deps.connect): bounded like the gateway client's own, so a
 * limiter command fails within seconds instead of hanging the job while Redis is away. */
export const SEND_REDIS_OPTIONS = GATEWAY_REDIS_OPTIONS;
const HOUR_MS = 3_600_000;
/** A job this old gives up instead of being delayed again: a pre-push error marks the row failed
 * `temporary` (retryable by staff), an attempt still being settled becomes unknown. */
const SETTLE_MAX_MS = 24 * HOUR_MS;
/** Past this age a missing claim key may have expired (ZALO_SEND_CLAIM_TTL_S is 48 h; kept well
 * below it), so a missing claim no longer proves that the attempt was never taken. */
const CLAIM_SAFE_MS = 12 * HOUR_MS;
/** Thrown inside campaignSettleRules' transaction to roll its writes back: the gateway took it. */
class AttemptTaken extends Error {}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Ctx = Parameters<JobRunner['run']>[1];

async function load(tx: Tx, messageId: string): Promise<Row | undefined> {
  const { rows } = await tx.execute<Row>(sql`SELECT m.id::text AS "id", m.sent_at::text AS "sentAt",
      m.conversation_id::text AS "conversationId", m.channel_account_id::text AS "channelAccountId",
      m.origin, m.text, m.external_message_id::text AS "externalMessageId",
      m.content_kind AS "contentKind",
      att.storage_key AS "attachmentStorageKey", att.mime_type AS "attachmentMimeType",
      att.size_bytes::int AS "attachmentSizeBytes",
      m.send_status AS "sendStatus", m.send_error AS "sendError", m.send_attempts AS "sendAttempts",
      c.thread_type AS "threadType", c.thread_id AS "threadId", json_build_object('id', a.id,
        'tenantId', a.tenant_id, 'branchId', a.branch_id, 'kind', a.kind, 'lifecycle', a.lifecycle,
        'sessionState', a.session_state, 'statusReason', a.status_reason,
        'statusChangedAt', a.status_changed_at,
        'statusOrderAt', COALESCE(a.last_status_at, a.status_changed_at),
        'selfUid', a.self_uid) AS "account"
    FROM messages m
    JOIN conversations c ON c.tenant_id = m.tenant_id AND c.id = m.conversation_id
    JOIN channel_accounts a ON a.tenant_id = m.tenant_id AND a.id = m.channel_account_id
    LEFT JOIN attachments att ON att.tenant_id = m.tenant_id AND att.message_id = m.id
      AND att.message_sent_at = m.sent_at AND att.position = 0 AND att.status = 'stored'
    WHERE m.id = ${messageId}::uuid`);
  return rows[0] && { ...rows[0], sendAttempts: Number(rows[0].sendAttempts) };
}

/** The `message.send` v1 and `campaign.send` v1 runners of the send queues; close() ends their
 * Redis connection. */
export function createSendHandlers(deps: {
  connect: () => Redis;
  limits?: CoreSendLimits;
  timing?: GatewayTiming;
  random?: () => number;
  now?: () => number;
  /** The clock of the campaign rules (send window), apart from the send timing clock `now`. */
  campaignNow?: () => number;
  /** Reads one stored media object for an outbound image (absent: images fail invalid_command). */
  loadMedia?: (tenantId: string, storageKey: string) => Promise<Uint8Array>;
}): { handlers: JobHandlers; close(): Promise<void> } {
  const { limits = CORE_SEND_LIMITS, now = Date.now } = deps;
  const campaignNow = deps.campaignNow ?? now;
  let redis: Redis | undefined;
  const conn = () => (redis ??= deps.connect().on('error', () => undefined)); // awaited commands fail
  /** Contexts of settle runs whose caller claimed attempt 0 in the transaction that checked its
   * rules (campaignRunner right after prepareCampaignSend): that settle needs no second check. */
  const claimedNow = new WeakSet<Ctx>();

  /** The decision write after a push: retried briefly; if it still fails, the job is delayed and
   * the next run settles the same attempt (IN_FLIGHT) from its stored reply, never a new push. */
  async function record(
    ctx: Ctx,
    row: Row,
    addedAt: number,
    apply: (tx: Tx) => Promise<void>,
  ): Promise<'recorded' | 'stop'> {
    for (let i = 0; ; i += 1) {
      try {
        await ctx.inTenant(apply);
        return 'recorded';
      } catch {
        if (i < 2) {
          await pause(200 * 2 ** i);
          continue;
        }
        // A throw would end the job for good (SEND_JOB_OPTIONS attempts: 1): delay instead, but
        // not forever: past SETTLE_MAX_MS, one last try to mark it unknown. If even that write
        // fails the job is delayed again (its next run marks the attempt in flight unknown), so
        // the row is never left `queued` and IN_FLIGHT with no job (#462 review round 3).
        if (now() <= addedAt + SETTLE_MAX_MS) return ctx.delay(result.SEND_RETRY_BASE_MS);
        const marked = await ctx
          .inTenant((tx) => result.markSendUnknown(tx, row))
          .then(
            () => true,
            () => false,
          );
        if (!marked) return ctx.delay(result.SEND_RETRY_BASE_MS);
        return 'stop';
      }
    }
  }

  /** S6-09c: a campaign message that certainly never left gives its not-yet-friend quota slot back
   * (the campaign.send runner reserved it under attempt 0's member). Best effort. */
  async function freeCampaignQuota(row: Row) {
    if (row.origin !== 'campaign') return;
    const account = row.channelAccountId.toLowerCase();
    const member = `${row.externalMessageId}:0`;
    await releaseCampaignQuota(conn(), account, member).catch(() => undefined);
  }

  /** S6-09c (invariant 6): before a retry attempt of a campaign message, the campaign rules again
   * (send window, campaign status, opt-out, care first). A failing rule fails the message with its
   * last not-sent code and skips the recipient, in one transaction; a paused campaign waits.
   * Passing rules name the pace the retry goes at. */
  async function campaignRetryRules(
    tx: Tx,
    row: Row,
    account: string,
  ): Promise<'friend' | 'stranger' | 'wait' | 'dropped'> {
    const rules = await recheckCampaignRetry(tx, {
      messageId: row.id,
      accountId: account,
      now: campaignNow(),
    });
    if (rules.kind === 'ready') return rules.friend ? 'friend' : 'stranger';
    if (rules.kind === 'wait') return 'wait';
    await result.markSendFailed(tx, row, row.sendError ?? 'temporary');
    return 'dropped';
  }

  /** S6-09c (#1156 review round 8, invariant 6): a run settling a claimed campaign attempt that it
   * did not claim itself (the claiming run died before the push, or was delayed after it) checks
   * the rules again, attempt 0 included. Failing rules fail the message and skip the recipient
   * (as for a retry), but only once the attempt is fenced, in the same transaction: an attempt the
   * gateway already took rolls that back and is settled as before. A paused campaign fences the
   * attempt (never pushed while paused): its settle answers not_accepted, and the retry waits. */
  async function campaignSettleRules(ctx: Ctx, row: Row, attempt: number, account: string) {
    const fence = () => fenceSendAttempt(conn(), account, row.externalMessageId, attempt);
    const decided = await ctx
      .inTenant(async (tx) => {
        const rules = await recheckCampaignRetry(tx, {
          messageId: row.id,
          accountId: account,
          now: campaignNow(),
        });
        if (rules.kind === 'ready' || rules.kind === 'wait') return rules.kind;
        if (!(await fence())) throw new AttemptTaken();
        await result.markSendFailed(tx, row, 'temporary'); // never left: retryable by staff
        return 'dropped' as const;
      })
      .catch((error: unknown) => {
        if (error instanceof AttemptTaken) return 'taken' as const;
        throw error;
      });
    if (decided === 'wait') await fence();
    return decided === 'dropped' ? 'dropped' : 'settle';
  }

  /** The guards of a fresh run, for a claimed attempt being settled. Only an attempt the gateway
   * never took is decided here: it is fenced first (claim `core`, so it can never go out), then a
   * removed account fails it and a stale one becomes unknown. True when the row was decided. */
  async function closeStale(ctx: Ctx, row: Row, attempt: number, addedAt: number) {
    const age = now() - addedAt;
    const removed = row.account.lifecycle === 'removed';
    const stale = age > result.retryWindowMs(row.origin); // CLAIM_SAFE_MS is longer
    if (!removed && !stale) return false;
    const account = row.channelAccountId.toLowerCase();
    if (!(await fenceSendAttempt(conn(), account, row.externalMessageId, attempt))) return false;
    if (removed && age <= CLAIM_SAFE_MS) {
      await ctx.inTenant((tx) => result.markSendFailed(tx, row, 'channel_removed'));
      const member = `${row.externalMessageId}:${attempt}`;
      await releaseSend(conn(), account, member).catch(() => undefined); // it was never sent
      await freeCampaignQuota(row);
    } else await ctx.inTenant((tx) => result.markSendUnknown(tx, row));
    return true;
  }

  /** Past SETTLE_MAX_MS, a run that cannot decide gives up without throwing: an attempt in flight
   * becomes unknown, any other `queued` row fails `temporary` (staff can retry it); that one never
   * left, so a campaign message gives its quota slot back. */
  async function giveUp(ctx: Ctx, messageId: string, account: string) {
    const failed = await ctx.inTenant(async (tx) => {
      const row = await load(tx, messageId);
      if (!row || row.channelAccountId !== account || row.sendStatus !== 'queued') return null;
      if (row.origin !== 'staff' && row.origin !== 'campaign' && row.origin !== 'system')
        return null;
      if (row.sendAttempts > 0 && row.sendError === IN_FLIGHT) {
        await result.markSendUnknown(tx, row);
        return null;
      }
      await result.markSendFailed(tx, row, 'temporary');
      return row;
    });
    if (failed !== null) await freeCampaignQuota(failed);
  }

  type PreparedContent =
    | { readonly ok: true; readonly content: unknown }
    | { readonly ok: false; readonly code: 'temporary' | 'invalid_command' };

  /** Builds the send content of one row. An image's stored bytes are staged in Redis for the
   * gateway under zaloSendMediaKey (the command carries only mime/size/sha256). A staging failure
   * is a pre-push failure; the runner decides what that proves about a claimed attempt. */
  async function contentFor(row: Row, tenantId: string): Promise<PreparedContent> {
    if (row.contentKind !== 'photo') {
      return { ok: true, content: { type: 'text', text: row.text } };
    }
    const mime = SEND_IMAGE_MIME_TYPES.find((m) => m === row.attachmentMimeType);
    const size = row.attachmentSizeBytes;
    const key = row.attachmentStorageKey;
    if (
      mime === undefined ||
      key === null ||
      size === null ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > MAX_SEND_IMAGE_BYTES ||
      deps.loadMedia === undefined
    )
      return { ok: false, code: 'invalid_command' };
    let bytes: Uint8Array;
    try {
      bytes = await deps.loadMedia(tenantId, key);
    } catch {
      return { ok: false, code: 'temporary' };
    }
    if (bytes.byteLength !== size || bytes.byteLength > MAX_SEND_IMAGE_BYTES)
      return { ok: false, code: 'invalid_command' };
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    try {
      await conn().set(
        zaloSendMediaKey(tenantId, row.channelAccountId, row.externalMessageId),
        Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        'EX',
        ZALO_SEND_MEDIA_TTL_S,
      );
    } catch {
      return { ok: false, code: 'temporary' };
    }
    return {
      ok: true,
      content: {
        type: 'image',
        mimeType: mime,
        sizeBytes: size,
        sha256,
        // A campaign photo carries its text as the caption (one message); a staff image has none.
        ...(row.text === null || row.text.trim() === '' ? {} : { caption: row.text }),
      },
    };
  }

  const runner: JobRunner = {
    async run(data, ctx): Promise<void> {
      const { channelAccountId: account, addedAt = now() } = ctx;
      const priority = data.priority as SendPriority;
      if (account === undefined) return;
      let ready: { row: Row; attempt: number; member: string; settle: boolean } | SendWait;
      try {
        const row = await ctx.inTenant((tx) => load(tx, String(data.messageId)));
        if (!row || row.channelAccountId !== account || row.sendStatus !== 'queued') return;
        if (row.origin !== 'staff' && row.origin !== 'campaign' && row.origin !== 'system') return;
        const pending = row.sendAttempts - 1; // the last claimed attempt, if any
        if (pending >= 0 && row.sendError === IN_FLIGHT) {
          // Bounded: an attempt still unsettled after a day is unknown, whatever its claim.
          if (now() > addedAt + SETTLE_MAX_MS)
            return await ctx.inTenant((tx) => result.markSendUnknown(tx, row));
          if (await closeStale(ctx, row, pending, addedAt)) return;
          const member = `${row.externalMessageId}:${pending}`;
          const recheck = row.origin === 'campaign' && !claimedNow.has(ctx);
          if (recheck && (await campaignSettleRules(ctx, row, pending, account)) === 'dropped') {
            await releaseSend(conn(), account, member).catch(() => undefined); // never sent
            return await freeCampaignQuota(row);
          }
          ready = { row, attempt: pending, member, settle: true };
        } else {
          const attempt = row.sendAttempts;
          if (row.account.lifecycle === 'removed') {
            await ctx.inTenant((tx) => result.markSendFailed(tx, row, 'channel_removed'));
            return await freeCampaignQuota(row);
          }
          // Owner decision (review of #462): time spent waiting on the limiter before the first
          // attempt never expires a message; the window runs only once an attempt was made. No
          // first-attempt time is stored, so it is measured from the job's addedAt.
          const expired = attempt > 0 && now() > addedAt + result.retryWindowMs(row.origin);
          if (expired || attempt > ZALO_SEND_MAX_ATTEMPT) {
            await ctx.inTenant((tx) =>
              result.markSendFailed(tx, row, row.sendError ?? 'temporary'),
            );
            return await freeCampaignQuota(row); // its last attempt was a retry: never sent
          }
          // A campaign retry, like attempt 0 (campaignRunner): the rules are checked before the
          // limiter (a dropped retry never takes the account's gap), then again in the claim's
          // own transaction (prepareCampaignSend's lock order, messages last), so an opt-out,
          // cancel or staff reply committed after the first check is seen before any push. A
          // check that throws is delayed by the catch below, like any other pre-push error.
          const campaignRetry = attempt > 0 && row.origin === 'campaign';
          const rules = campaignRetry
            ? await ctx.inTenant((tx) => campaignRetryRules(tx, row, account))
            : null;
          if (rules === 'dropped') return await freeCampaignQuota(row); // nothing was reserved
          const member = `${row.externalMessageId}:${attempt}`;
          let reserved: { ok: true } | SendWait =
            rules === 'wait'
              ? { ok: false, waitMs: result.SEND_RETRY_BASE_MS, scope: 'bulk' }
              : { ok: true };
          // A retry takes its turn like any campaign send (strangers 5 minutes apart), under attempt
          // 0's member; only this job waits for it.
          if (reserved.ok && rules !== null) {
            const quota = await reserveCampaignQuota(
              conn(),
              account,
              `${row.externalMessageId}:0`,
              rules === 'friend',
            );
            if (!quota.ok) reserved = { ...quota, scope: 'bulk' };
          }
          if (reserved.ok)
            reserved = await reserveSend(conn(), account, member, limits, deps.random);
          if (reserved.ok) {
            const claim = await ctx.inTenant(async (tx) => {
              if (campaignRetry) {
                const again = await campaignRetryRules(tx, row, account);
                if (again === 'wait' || again === 'dropped') return again;
              }
              const claimed = await tx.execute(sql`UPDATE messages
                SET send_attempts = send_attempts + 1, send_error = ${IN_FLIGHT},
                  send_sdk_code = NULL, updated_at = now()
                WHERE id = ${row.id}::uuid AND sent_at = ${row.sentAt}::timestamptz
                  AND send_status = 'queued' AND send_attempts = ${attempt} RETURNING id`);
              return claimed.rows.length === 0 ? 'lost' : 'claimed';
            });
            if (claim === 'lost') return await releaseSend(conn(), account, member);
            if (claim !== 'claimed') {
              // Dropped (failed and skipped in that transaction) or paused: never pushed.
              await releaseSend(conn(), account, member).catch(() => undefined);
              // Paused gives the stranger turn back too; `lost` keeps it, the other run sends.
              await freeCampaignQuota(row);
              if (claim === 'dropped') return;
              reserved = { ok: false, waitMs: result.SEND_RETRY_BASE_MS, scope: 'bulk' };
            }
          }
          ready = reserved.ok ? { row, attempt, member, settle: false } : reserved;
        }
      } catch {
        // Nothing new was pushed (a claim that committed unseen is settled by the next run), so a
        // later run is safe; that run applies the window. A throw would leave the row `queued`
        // with no job (attempts: 1): past a day (the limiter's longest wait) the run gives up
        // instead, and if even that write fails, the job is delayed again.
        if (now() >= addedAt + SETTLE_MAX_MS) {
          const done = await giveUp(ctx, String(data.messageId), account).then(
            () => true,
            () => false,
          );
          if (done) return;
        }
        return ctx.delay(result.SEND_RETRY_BASE_MS);
      }
      // `bulk` scope (campaign retry rules): this job alone waits; staff sends keep the
      // queue (inv. 6).
      if ('waitMs' in ready)
        return ready.scope === 'bulk' ? ctx.delay(ready.waitMs) : ctx.rateLimit(ready.waitMs);

      const { row, attempt, member, settle } = ready;
      // A rejection comes before this run's push: not sent, unless an earlier run pushed this
      // attempt (settle), where it proves nothing: settle again later, never a new attempt.
      const fallback = settle ? undefined : notAccepted();
      let prepared: PreparedContent;
      try {
        prepared = await contentFor(row, ctx.tenantId);
      } catch {
        prepared = { ok: false, code: 'temporary' };
      }
      let outcome: result.SendOutcome | undefined;
      if (!prepared.ok) {
        // Settling: an earlier run may have pushed this attempt. Winning the fence proves the
        // gateway never took it (attempt 0 of a campaign is always settled here), so it did not
        // leave: retried or failed, never `unknown` (which a campaign records as sent).
        let neverPushed = !settle;
        if (settle) {
          const fenced = await fenceSendAttempt(
            conn(),
            account,
            row.externalMessageId,
            attempt,
          ).catch(() => undefined);
          if (fenced === undefined) return ctx.delay(result.SEND_RETRY_BASE_MS);
          neverPushed = fenced;
        }
        outcome = !neverPushed
          ? { kind: 'no_result' }
          : {
              kind: 'result',
              result: sendResultSchema.parse({
                status: 'failed',
                tenantId: ctx.tenantId,
                channelAccountId: account,
                externalMessageId: row.externalMessageId,
                error: prepared.code,
                retryable: prepared.code === 'temporary',
              }),
            };
      } else {
        const command = sendCommandSchema.safeParse({
          tenantId: ctx.tenantId,
          channelAccountId: account,
          externalMessageId: row.externalMessageId,
          // Gateway only knows staff/campaign; the send lane follows priority.
          origin: row.origin === 'system' ? 'staff' : row.origin,
          priority,
          threadType: row.threadType,
          threadId: row.threadId,
          content: prepared.content,
          quoteMsgId: null,
        });
        if (command.success) {
          outcome = await sendThroughGateway(conn(), command.data, attempt, deps.timing).catch(
            () => fallback,
          );
          if (outcome === undefined) return ctx.delay(result.SEND_RETRY_BASE_MS);
        }
      }
      const decision: result.SendDecision = outcome
        ? result.decideSendOutcome(outcome, {
            attemptsMade: attempt + 1,
            addedAt,
            now: now(),
            windowMs: result.retryWindowMs(row.origin),
          })
        : { action: 'failed', code: 'invalid_command' };
      const locked = {
        ...row.account,
        statusChangedAt: new Date(row.account.statusChangedAt),
        statusOrderAt: new Date(row.account.statusOrderAt),
      };
      const apply = (tx: Tx) => result.applySendDecision(tx, row, locked, decision);
      if ((await record(ctx, row, addedAt, apply)) === 'stop') return;
      // S6-10b: a final campaign result re-evaluates its campaign (auto-pause, completion) in its own
      // transaction; the result is already committed, so a failure here changes nothing sent (the
      // feed tick evaluates again).
      if (row.origin === 'campaign' && decision.action !== 'retry')
        await ctx.inTenant((tx) => evaluateCampaignOfMessage(tx, row.id)).catch(() => undefined);
      const free =
        decision.action === 'retry' ||
        (decision.action === 'failed' && NOT_SENT.has(decision.code));
      if (free) await releaseSend(conn(), account, member).catch(() => undefined); // best effort
      if (decision.action === 'failed' && NOT_SENT.has(decision.code)) await freeCampaignQuota(row);
      if (decision.action === 'retry') return ctx.delay(decision.delayMs);
    },
  };
  // S6-09c (erd.md decision 43): one campaign recipient. The rules are rechecked first, holding no
  // reservation (a dropped recipient never takes the account's gap, so staff sends keep their
  // place); then the not-yet-friend quota and the send limiter are reserved and ONE
  // transaction rechecks the rules again and creates the message with attempt 0 claimed; the push
  // and its result are the message.send runner's settle path. A recipient dropped after the
  // reservation (a race) has no messages row and frees both reservations. A re-run whose message
  // exists settles it, never a second message. A failing run is delayed, but not past
  // CAMPAIGN_QUEUED_MAX_MS: then the recipient is skipped send_expired. A job never throws; no
  // logging.
  const campaignRunner: JobRunner = {
    async run(data, ctx): Promise<void> {
      const { channelAccountId: account, addedAt = now() } = ctx;
      if (account === undefined) return;
      const recipientId = String(data.recipientId);
      const settle = (messageId: string, sentAt: string, checked = false) => {
        const settling = { ...ctx, addedAt: Date.parse(sentAt) };
        if (checked) claimedNow.add(settling);
        return runner.run({ messageId, priority: 'campaign' }, settling);
      };
      // For the catch branches (ctx.delay throws: never inside a try).
      const later = async () => {
        if (now() > addedAt + CAMPAIGN_QUEUED_MAX_MS) {
          // Not done while it still has a message: the delayed run settles it.
          const done = await ctx
            .inTenant((tx) => expireCampaignRecipient(tx, recipientId, account))
            .catch(() => false);
          if (done) return;
        }
        return ctx.delay(result.SEND_RETRY_BASE_MS);
      };
      const prepare = (checkOnly: boolean) =>
        ctx.inTenant((tx) =>
          prepareCampaignSend(tx, {
            recipientId,
            accountId: account,
            now: campaignNow(),
            checkOnly,
          }),
        );
      let peek: PeekResult;
      try {
        peek = await ctx.inTenant((tx) => peekCampaignRecipient(tx, recipientId, account));
      } catch {
        return later();
      }
      if (peek.kind === 'gone') return;
      if (peek.kind === 'settle') return settle(peek.messageId, peek.messageSentAt);

      let checked: PrepareResult;
      try {
        checked = await prepare(true);
      } catch {
        return later(); // rolled back, nothing reserved
      }
      if (checked.kind === 'settle') return settle(checked.messageId, checked.messageSentAt);
      if (checked.kind === 'send') return settle(checked.messageId, checked.sentAt);
      if (checked.kind !== 'ready') return; // dropped or gone: the limiter was never touched

      const member = `${peek.externalMessageId}:0`;
      const release = async () => {
        await releaseSend(conn(), account, member).catch(() => undefined);
        await releaseCampaignQuota(conn(), account, member).catch(() => undefined);
      };
      // ctx.delay / ctx.rateLimit throw (they never return): called outside every try below.
      let quota: { ok: true } | { ok: false; waitMs: number };
      let reserved: { ok: true } | SendWait = { ok: true };
      try {
        quota = await reserveCampaignQuota(conn(), account, member, checked.friend);
        if (quota.ok) reserved = await reserveSend(conn(), account, member, limits, deps.random);
      } catch {
        await release(); // nothing was sent
        return later();
      }
      if (!quota.ok) return ctx.delay(quota.waitMs);
      if (!reserved.ok) {
        await releaseCampaignQuota(conn(), account, member).catch(() => undefined);
        // `bulk` scope (campaign retry rules): this job alone waits; staff sends keep the
        // queue (inv. 6).
        return reserved.scope === 'bulk'
          ? ctx.delay(reserved.waitMs)
          : ctx.rateLimit(reserved.waitMs);
      }
      let prepared: PrepareResult;
      try {
        prepared = await prepare(false);
      } catch {
        // Rolled back: no message, nothing pushed. The next run decides again.
        await release();
        return later();
      }
      // A concurrent run created it meanwhile: same member, its reservation is that run's too.
      if (prepared.kind === 'settle') return settle(prepared.messageId, prepared.messageSentAt);
      if (prepared.kind !== 'send') return release();
      // Attempt 0 is claimed: the settle path pushes it under the reservation held here. addedAt
      // is the claim time, so a long wait on the limiter before it never makes the attempt stale.
      // Its rules were just checked in that claim's transaction: no second check (claimedNow).
      return settle(prepared.messageId, prepared.sentAt, true);
    },
  };
  return {
    handlers: { 'message.send': { 1: runner }, 'campaign.send': { 1: campaignRunner } },
    async close() {
      const current = redis;
      redis = undefined;
      await current?.quit().catch(() => current.disconnect());
    },
  };
}
