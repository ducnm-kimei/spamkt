// S6-10a (erd.md decision 46): a campaign recipient follows the final send_status of its message in
// the same transaction (sent or unknown -> sent, failed -> failed(send_error)); only a queued row
// changes, whatever the campaign's status (send result, finish and echo merge alike). The feed job
// settles results a raw write left unsettled, skips send_expired a queued recipient whose message is
// still unfinished after CAMPAIGN_QUEUED_MAX_MS, stays alive while a fresh one is unsettled, then
// completes the campaign (history + system audit). A settle and a retry recheck never deadlock.
import { inboundMessageSchema, sendResultSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { LockedAccount } from '../../src/modules/channel/inbound/ingest.js';
import {
  createCampaignDispatchHandlers,
  FEED_FULL_RETRY_MS,
  FEED_TICK_MS,
} from '../../src/modules/campaign/campaign-dispatch.job.js';
import {
  loadForDispatch,
  snapshotRecipients,
} from '../../src/modules/campaign/campaign-dispatch.repository.js';
import {
  completeIfFinished,
  evaluateCampaign,
  evaluateCampaignOfMessage,
  lockCampaign,
  settleCampaignRecipient,
} from '../../src/modules/campaign/campaign-outcome.repository.js';
import {
  prepareCampaignSend,
  recheckCampaignRetry,
} from '../../src/modules/campaign/campaign-send.repository.js';
import {
  closeResends,
  requeueUnreached,
} from '../../src/modules/campaign/campaign-resend.repository.js';
import { pendingRecipientIds } from '../../src/modules/campaign/campaign-feed.repository.js';
import { weeklySendsMs } from '../../src/modules/campaign/campaign-feed.repository.js';
import {
  applyCampaignTransition,
  skipPendingRecipients,
} from '../../src/modules/campaign/campaign-transition.repository.js';
import { handleOwnEcho } from '../../src/modules/chat/inbound/echo-merge.js';
import { queueCampaignMessage } from '../../src/modules/chat/send/outbound.repository.js';
import {
  applySendDecision,
  markSendFailed,
  markSendUnknown,
  type SendTarget,
} from '../../src/modules/chat/send/send-result.js';
import { createSendHandlers } from '../../src/modules/chat/send/send.processor.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { type Campaign, transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});
// Each case starts with no active campaign and nothing waiting on the account.
beforeEach(async () => {
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now(),
      pause_reason = NULL, paused_at = NULL WHERE status IN ('scheduled', 'running')`);
  await w.exec(`UPDATE campaign_recipients SET status = 'skipped', reason_code = 'campaign_cancelled',
      decided_at = now() WHERE status IN ('pending', 'queued') AND message_id IS NULL`);
});

const LOCAL_DAY = new Date(Date.now() + 7 * 3_600_000 + 2 * 86_400_000).toISOString().slice(0, 10);
const at = (hm: string) => Date.parse(`${LOCAL_DAY}T${hm}:00+07:00`);
const NOW = at('10:00');
const NIGHT = at('21:00');

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
/** Runs campaign.dispatch v1 on the clock `now`; returns the delay asked for, else null. */
async function run(campaignId: string, now = NOW): Promise<number | null> {
  const handler = createCampaignDispatchHandlers({ now: () => now })['campaign.dispatch']?.[1];
  try {
    await (handler as JobRunner).run(
      { campaignId },
      {
        tenantId: w.tenant,
        jobId: uuidv7(),
        inTenant: (fn) => withTenant(w.tenant, fn),
        delay: async (ms) => {
          throw new Delayed(ms);
        },
        rateLimit: async () => {
          throw new Error('UNEXPECTED_RATE_LIMIT');
        },
      },
    );
  } catch (error) {
    if (error instanceof Delayed) return error.ms;
    throw error;
  }
  return null;
}

let dayN = 0;
/** A creation day of its own, so each case's filter matches only its own customers. */
const freshDay = () => {
  const d = new Date(Date.UTC(2013, 0, 1 + dayN++)).toISOString().slice(0, 10);
  return { at: `${d}T05:00:00Z`, filter: { createdFrom: d, createdTo: d } };
};
type Day = ReturnType<typeof freshDay>;

/** A customer of `day` with a user thread on account A; returns its conversation. */
async function customer(day: Day): Promise<string> {
  const id = uuidv7();
  const conversation = uuidv7();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, created_at,
        full_name)
      VALUES (${id}, ${w.tenant}, 'manual', ${day.at}::timestamptz, 'Khach ' || ${id})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${conversation}, ${w.tenant}, ${w.A}, ${w.accA}, ${id}, 'user',
        ${`thr-${uuidv7()}`}, 'done', now(), now(), ${uuidv7()})`);
  });
  return conversation;
}

/** A running campaign of `n` new customers, snapshotted at night (recipients pending). */
async function snapshotted(n: number): Promise<Campaign> {
  const day = freshDay();
  for (let i = 0; i < n; i++) await customer(day);
  const c = await w.create('ma');
  await w.exec(
    `UPDATE campaigns SET status = 'scheduled', starts_at = now() - interval '1 minute',
       filter_snapshot = $2::jsonb, filter_version = 1, rules_snapshot = '{}'::jsonb,
       approved_by = $3, approved_at = now()
     WHERE id = $1`,
    [c.id, JSON.stringify(day.filter), w.actors.owner.userId],
  );
  expect(await run(c.id, NIGHT)).toBe(11 * 60 * 60_000);
  return c;
}

type Recipient = {
  id: string;
  status: string;
  reason: string | null;
  decided: boolean;
  message: string | null;
};
const recipients = (campaignId: string) =>
  w.rows<Recipient>(sql`SELECT id::text AS id, status, reason_code AS reason,
      decided_at IS NOT NULL AS decided, message_id::text AS message
    FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid ORDER BY id`);
const recipientOf = async (id: string) =>
  (
    await w.rows<Recipient>(sql`SELECT id::text AS id, status, reason_code AS reason,
      decided_at IS NOT NULL AS decided, message_id::text AS message
    FROM campaign_recipients WHERE id = ${id}::uuid`)
  )[0];
const campaignOf = async (id: string) =>
  (
    await w.rows<{ status: string; completed: boolean }>(sql`SELECT status,
      completed_at IS NOT NULL AS completed FROM campaigns WHERE id = ${id}::uuid`)
  )[0];
const messageStatus = async (id: string) =>
  (
    await w.rows<{ status: string }>(
      sql`SELECT send_status AS status FROM messages WHERE id = ${id}::uuid`,
    )
  )[0]?.status;

/** Every recipient of a new running campaign of `n` customers queued, each with its message;
 * `waiting` more customers are queued without one. */
async function queuedWithMessages(n: number, waiting = 0) {
  const c = await snapshotted(n + waiting);
  expect(await run(c.id)).toBe(FEED_TICK_MS);
  const targets: (SendTarget & { recipientId: string })[] = [];
  for (const [i, r] of (await recipients(c.id)).entries()) {
    expect(r.status).toBe('queued');
    if (i >= n) continue;
    const made = await withTenant(w.tenant, (tx) =>
      prepareCampaignSend(tx, { recipientId: r.id, accountId: w.accA, now: NOW }),
    );
    if (made.kind !== 'send') throw new Error(`EXPECTED_SEND_${made.kind}`);
    const [conv] = await w.rows<{ conversation: string }>(sql`SELECT
        conversation_id::text AS conversation FROM campaign_recipients WHERE id = ${r.id}::uuid`);
    targets.push({
      recipientId: r.id,
      id: made.messageId,
      sentAt: made.sentAt,
      conversationId: conv!.conversation,
    });
  }
  return { c, targets };
}

const lockedAccount = async () =>
  (
    await w.rows<LockedAccount>(sql`SELECT id, tenant_id AS "tenantId",
      branch_id AS "branchId", kind, lifecycle, session_state AS "sessionState",
      status_changed_at AS "statusChangedAt", self_uid AS "selfUid"
    FROM channel_accounts WHERE id = ${w.accA}::uuid`)
  )[0]!;
/** The gateway's sent reply for `target`, applied as the processor does. */
async function applySent(target: SendTarget) {
  const [m] = await w.rows<{ ext: string }>(sql`SELECT external_message_id::text AS ext
    FROM messages WHERE id = ${target.id}::uuid`);
  const result = sendResultSchema.parse({
    status: 'sent',
    tenantId: w.tenant,
    channelAccountId: w.accA,
    externalMessageId: m!.ext,
    externalEventId: `z-${uuidv7()}`,
    cliMsgId: `c-${uuidv7()}`,
    sentAt: new Date().toISOString(),
  });
  if (result.status !== 'sent') throw new Error('EXPECTED_SENT');
  const account = await lockedAccount();
  await withTenant(w.tenant, (tx) =>
    applySendDecision(tx, target, account, { action: 'sent', result }),
  );
}
const completions = (campaignId: string) =>
  w.rows<{ from: string; to: string; reason: string | null; actor: string | null }>(sql`SELECT
      from_status AS "from", to_status AS "to", reason_code AS reason, actor_user_id::text AS actor
    FROM campaign_status_history
    WHERE campaign_id = ${campaignId}::uuid AND to_status = 'completed'`);
const stopAudits = (campaignId: string) =>
  w.rows<{ actor: string; after: unknown }>(sql`SELECT actor_kind AS actor, after FROM audit_logs
    WHERE object_id = ${campaignId}::uuid AND action = 'campaign.stopped'`);

it('a failed campaign message fails its recipient with the send error, in the same commit', async () => {
  const { targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  await expect(
    withTenant(w.tenant, async (tx) => {
      await markSendFailed(tx, t, 'blocked');
      throw new Error('TEST_ROLLBACK');
    }),
  ).rejects.toThrow('TEST_ROLLBACK');
  expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'queued', decided: false });
  expect(await messageStatus(t.id)).toBe('queued');

  await withTenant(w.tenant, (tx) => markSendFailed(tx, t, 'blocked'));
  expect(await messageStatus(t.id)).toBe('failed');
  expect(await recipientOf(t.recipientId)).toMatchObject({
    status: 'failed',
    reason: 'blocked',
    decided: true,
    message: t.id,
  });
});

it('an unknown campaign message counts its recipient sent (never resent)', async () => {
  const { targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  await withTenant(w.tenant, (tx) => markSendUnknown(tx, t));
  expect(await messageStatus(t.id)).toBe('unknown');
  expect(await recipientOf(t.recipientId)).toMatchObject({
    status: 'sent',
    reason: null,
    decided: true,
  });
});

it('a sent decision marks its recipient sent', async () => {
  const { targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  await applySent(t);
  expect(await messageStatus(t.id)).toBe('sent');
  expect(await recipientOf(t.recipientId)).toMatchObject({
    status: 'sent',
    reason: null,
    decided: true,
  });
});

it('a recipient already skipped by the recheck stays skipped when its message fails', async () => {
  const { targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  await w.exec(
    `UPDATE campaign_recipients SET status = 'skipped', reason_code = 'opted_out',
       decided_at = now() WHERE id = $1`,
    [t.recipientId],
  );
  await withTenant(w.tenant, (tx) => markSendFailed(tx, t, 'blocked'));
  expect(await messageStatus(t.id)).toBe('failed');
  expect(await recipientOf(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'opted_out',
  });
});

it('a message without a recipient fails without touching any recipient', async () => {
  const conversation = await customer(freshDay());
  const { targets } = await queuedWithMessages(1);
  const before = await recipientOf(targets[0]!.recipientId);
  const made = await withTenant(w.tenant, (tx) =>
    queueCampaignMessage(tx, {
      tenantId: w.tenant,
      conversationId: conversation,
      accountId: w.accA,
      externalMessageId: uuidv7(),
      text: 'x',
    }),
  );
  const msg = { id: made.id, sentAt: made.sentAt, conversationId: conversation };
  await withTenant(w.tenant, (tx) => markSendFailed(tx, msg, 'blocked'));
  expect(await messageStatus(made.id)).toBe('failed');
  expect(await withTenant(w.tenant, (tx) => settleCampaignRecipient(tx, made.id))).toBeNull();
  expect(await recipientOf(targets[0]!.recipientId)).toEqual(before);
});

it('a settle run in another tenant changes nothing', async () => {
  const { c, targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  await w.exec(`UPDATE messages SET send_status = 'failed', send_error = 'blocked' WHERE id = $1`, [
    t.id,
  ]);
  expect(await withTenant(w.otherTenant, (tx) => settleCampaignRecipient(tx, t.id))).toBeNull();
  expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'queued', decided: false });
  // Its own tenant settles it.
  expect(await withTenant(w.tenant, (tx) => settleCampaignRecipient(tx, t.id))).toBe(c.id);
  expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'failed', reason: 'blocked' });
});

it('the feed waits on an unsettled message, then settles it and completes the campaign', async () => {
  const { c, targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  // Nothing pending, one queued recipient whose message is still queued: look again.
  expect(await run(c.id)).toBe(FEED_FULL_RETRY_MS);
  expect(await campaignOf(c.id)).toMatchObject({ status: 'running', completed: false });
  // A raw write marks the message sent without touching the recipient (the safety net settles it).
  await w.exec(`UPDATE messages SET send_status = 'sent', send_error = NULL WHERE id = $1`, [t.id]);
  expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'queued' });
  expect(await run(c.id)).toBeNull();
  expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'sent', decided: true });
  expect(await campaignOf(c.id)).toEqual({ status: 'completed', completed: true });
  expect(await completions(c.id)).toEqual([
    { from: 'running', to: 'completed', reason: 'completed', actor: null },
  ]);
  expect(await stopAudits(c.id)).toEqual([{ actor: 'system', after: { reason: 'completed' } }]);
});

it('completeIfFinished completes once', async () => {
  const { c, targets } = await queuedWithMessages(1);
  await withTenant(w.tenant, (tx) => markSendUnknown(tx, targets[0]!));
  expect(await withTenant(w.tenant, (tx) => completeIfFinished(tx, c.id))).toBe(true);
  expect(await withTenant(w.tenant, (tx) => completeIfFinished(tx, c.id))).toBe(false);
  expect(await completions(c.id)).toHaveLength(1);
  expect(await stopAudits(c.id)).toHaveLength(1);
});

it('completeIfFinished leaves a campaign with a pending recipient running', async () => {
  const c = await snapshotted(1);
  expect((await recipients(c.id)).map((r) => r.status)).toEqual(['pending']);
  expect(await withTenant(w.tenant, (tx) => completeIfFinished(tx, c.id))).toBe(false);
  expect(await campaignOf(c.id)).toMatchObject({ status: 'running' });
  expect(await completions(c.id)).toEqual([]);
});

it('a failed blocked recipient stays failed through a re-snapshot', async () => {
  const { c, targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  await withTenant(w.tenant, (tx) => markSendFailed(tx, t, 'blocked'));
  await withTenant(w.tenant, async (tx) => {
    const row = await loadForDispatch(tx, c.id);
    await snapshotRecipients(tx, row!);
  });
  expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'failed', reason: 'blocked' });
});

it('recipient counts match the messages: sent+unknown, failed, skipped, pending', async () => {
  const { c, targets } = await queuedWithMessages(5);
  const [sent, unknown, failed, skipped, pending] = targets as [
    (typeof targets)[number],
    (typeof targets)[number],
    (typeof targets)[number],
    (typeof targets)[number],
    (typeof targets)[number],
  ];
  await applySent(sent);
  await withTenant(w.tenant, (tx) => markSendUnknown(tx, unknown));
  await withTenant(w.tenant, (tx) => markSendFailed(tx, failed, 'blocked'));
  await w.exec(
    `UPDATE campaign_recipients SET status = 'skipped', reason_code = 'opted_out',
       decided_at = now() WHERE id = $1`,
    [skipped.recipientId],
  );
  await withTenant(w.tenant, (tx) => markSendFailed(tx, skipped, 'temporary'));
  await w.exec(
    `UPDATE campaign_recipients SET status = 'pending', queued_at = NULL, message_id = NULL,
       message_sent_at = NULL WHERE id = $1`,
    [pending.recipientId],
  );
  const byStatus = await w.rows<{ status: string; n: number }>(sql`SELECT status, count(*)::int AS n
    FROM campaign_recipients WHERE campaign_id = ${c.id}::uuid GROUP BY status ORDER BY status`);
  const n = (s: string) => byStatus.find((r) => r.status === s)?.n ?? 0;
  const msgs = await w.rows<{ status: string; n: number }>(sql`SELECT m.send_status AS status,
      count(*)::int AS n
    FROM campaign_recipients r JOIN messages m ON m.id = r.message_id
      AND m.sent_at = r.message_sent_at
    WHERE r.campaign_id = ${c.id}::uuid AND r.status <> 'skipped' GROUP BY 1`);
  const m = (s: string) => msgs.find((r) => r.status === s)?.n ?? 0;
  expect(n('sent')).toBe(m('sent') + m('unknown'));
  expect(n('sent')).toBe(2);
  expect(n('failed')).toBe(m('failed'));
  expect(n('failed')).toBe(1);
  expect(n('skipped')).toBe(1);
  expect(n('pending') + n('queued')).toBe(1);
  expect(await withTenant(w.tenant, (tx) => completeIfFinished(tx, c.id))).toBe(false);
});

/** The gateway's own echo of `target` (origin campaign), merged as ingest does. */
async function applyEcho(target: SendTarget) {
  const [m] = await w.rows<{ ext: string; thread: string }>(sql`SELECT
      m.external_message_id::text AS ext, c.thread_id AS thread
    FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE m.id = ${target.id}::uuid`);
  const event = inboundMessageSchema.parse({
    type: 'message',
    tenantId: w.tenant,
    channelAccountId: w.accA,
    externalEventId: `z-${uuidv7()}`,
    cliMsgId: `c-${uuidv7()}`,
    threadType: 'user',
    threadId: m!.thread,
    senderUid: null,
    senderName: null,
    msgType: 'webchat',
    ts: new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    quoteMsgId: null,
    text: 'x',
    attachment: null,
    delivery: 'live',
    direction: 'outbound',
    origin: 'campaign',
    externalMessageId: m!.ext,
  });
  const account = await lockedAccount();
  return withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`SELECT 1 FROM channel_accounts WHERE id = ${w.accA}::uuid
      FOR NO KEY UPDATE`);
    return handleOwnEcho(tx, account, event);
  });
}

it('a stale queued recipient whose message never finished is skipped send_expired and the job ends', async () => {
  const { c, targets } = await queuedWithMessages(3);
  const [stale, fresh, finalStale] = targets as [
    (typeof targets)[number],
    (typeof targets)[number],
    (typeof targets)[number],
  ];
  // Two queued past the bound: one message still queued (its message.send job lost), one already
  // failed by a path that did not settle it.
  await w.exec(
    `UPDATE campaign_recipients SET queued_at = now() - interval '25 hours' WHERE id = ANY($1::uuid[])`,
    [[stale.recipientId, finalStale.recipientId]],
  );
  await w.exec(`UPDATE messages SET send_status = 'failed', send_error = 'blocked' WHERE id = $1`, [
    finalStale.id,
  ]);
  // The fresh one (inside the bound, message unfinished) keeps the job alive.
  expect(await run(c.id)).toBe(FEED_FULL_RETRY_MS);
  expect(await recipientOf(stale.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'send_expired',
    decided: true,
    message: stale.id,
  });
  expect(await recipientOf(finalStale.recipientId)).toMatchObject({
    status: 'failed',
    reason: 'blocked',
  });
  expect(await recipientOf(fresh.recipientId)).toMatchObject({ status: 'queued', decided: false });
  expect(await campaignOf(c.id)).toMatchObject({ status: 'running' });

  await applySent(fresh);
  expect(await run(c.id)).toBeNull();
  expect(await campaignOf(c.id)).toEqual({ status: 'completed', completed: true });
  // A late result for the expired one does not overwrite it.
  await applySent(stale);
  expect(await messageStatus(stale.id)).toBe('sent');
  expect(await recipientOf(stale.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'send_expired',
  });
});

it('an echo marking a message sent settles its recipient even after the campaign was cancelled', async () => {
  const { c, targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  await w.exec(`UPDATE campaigns SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [
    c.id,
  ]);
  expect(await applyEcho(t)).toBe(true);
  expect(await messageStatus(t.id)).toBe('sent');
  expect(await recipientOf(t.recipientId)).toMatchObject({
    status: 'sent',
    reason: null,
    decided: true,
  });
});

it('an echo after the unknown result keeps the recipient sent (settled once)', async () => {
  const { targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  await w.exec(
    `UPDATE campaigns SET status = 'paused', pause_reason = 'manual', paused_at = now()
     WHERE id = (SELECT campaign_id FROM campaign_recipients WHERE id = $1)`,
    [t.recipientId],
  );
  await withTenant(w.tenant, (tx) => markSendUnknown(tx, t));
  expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'sent' });
  expect(await applyEcho(t)).toBe(true);
  expect(await messageStatus(t.id)).toBe('sent');
  expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'sent', reason: null });
});

it('a settle from a send result and a concurrent retry recheck of the same recipient both complete', async () => {
  const { targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  let locked!: () => void;
  const held = new Promise<void>((resolve) => {
    locked = resolve;
  });
  // The recheck holds the recipient (prepare's lock order), then reaches for the message row
  // while the settle is already waiting: the settle must wait on the recipient, not hold the
  // message row (else a deadlock).
  const recheck = withTenant(w.tenant, async (tx) => {
    const out = await recheckCampaignRetry(tx, { messageId: t.id, accountId: w.accA, now: NOW });
    locked();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await tx.execute(sql`SELECT 1 FROM messages WHERE id = ${t.id}::uuid
      AND sent_at = ${t.sentAt}::timestamptz FOR UPDATE`);
    return out;
  });
  await held;
  const settle = applySent(t);
  const [out] = await Promise.all([recheck, settle]);
  expect(await messageStatus(t.id)).toBe('sent');
  // A recheck that dropped it first keeps its skip; otherwise the settle marks it sent.
  expect(await recipientOf(t.recipientId)).toMatchObject({
    status: out.kind === 'dropped' ? 'skipped' : 'sent',
    decided: true,
  });
});

// S6-11c: one `campaign.progress` outbox row per message result (payload: the campaign id only).
const progressRows = (campaignId: string) =>
  w.rows<{ payload: Record<string, unknown> }>(sql`SELECT payload FROM outbox_events
    WHERE event_type = 'campaign.progress' AND payload->>'campaignId' = ${campaignId}`);

it('a final result writes one campaign.progress row, a repeat for the same message none', async () => {
  const { c, targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  await applySent(t);
  expect(await progressRows(c.id)).toHaveLength(0); // the send processor evaluates afterwards
  await withTenant(w.tenant, (tx) => evaluateCampaignOfMessage(tx, t.id));
  expect((await progressRows(c.id)).map((r) => r.payload)).toEqual([{ campaignId: c.id }]);
  await withTenant(w.tenant, (tx) => evaluateCampaignOfMessage(tx, t.id));
  expect(await progressRows(c.id)).toHaveLength(1);
});

it('a staff message (no recipient row) writes no campaign.progress row', async () => {
  const before = await w.rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM outbox_events
    WHERE event_type = 'campaign.progress'`);
  await withTenant(w.tenant, (tx) => evaluateCampaignOfMessage(tx, uuidv7()));
  const after = await w.rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM outbox_events
    WHERE event_type = 'campaign.progress'`);
  expect(after[0]!.n).toBe(before[0]!.n);
});

// S35-02: an unknown result counts against the auto-pause threshold like a failed one. The
// recipient stays `sent` (never resent); the outcome is read from its message.
type Target = Awaited<ReturnType<typeof queuedWithMessages>>['targets'][number];
/** The first `sent` targets get a sent result, the next `unknown` ones an unknown result. */
async function settleResults(targets: Target[], sent: number, unknown: number) {
  for (const t of targets.slice(0, sent)) await applySent(t);
  for (const t of targets.slice(sent, sent + unknown))
    await withTenant(w.tenant, (tx) => markSendUnknown(tx, t));
}
const evaluate = (campaignId: string, tenant = w.tenant) =>
  withTenant(tenant, (tx) => evaluateCampaign(tx, campaignId));
const messageCount = async (campaignId: string) =>
  (
    await w.rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM messages m
      JOIN campaign_recipients r ON r.conversation_id = m.conversation_id
      WHERE r.campaign_id = ${campaignId}::uuid AND m.direction = 'outbound'`)
  )[0]!.n;
/** Runs one send job. Any delay or rate limit throws, and so does any gateway or limiter access
 * (no Redis connection is ever opened): the job must end without sending. */
async function sendJob(job: 'campaign.send' | 'message.send', data: Record<string, string>) {
  const handlers = createSendHandlers({
    connect: () => {
      throw new Error('UNEXPECTED_SEND');
    },
    campaignNow: () => NOW,
  });
  try {
    await (handlers.handlers[job]?.[1] as JobRunner).run(data, {
      tenantId: w.tenant,
      jobId: uuidv7(),
      channelAccountId: w.accA,
      addedAt: Date.now(),
      inTenant: (fn) => withTenant(w.tenant, fn),
      delay: async (ms) => {
        throw new Delayed(ms);
      },
      rateLimit: async () => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    });
  } finally {
    await handlers.close();
  }
}

it('2 unknown of 10 results auto-pause once; nothing more is sent and unknown is never resent', async () => {
  const { c, targets } = await queuedWithMessages(12, 2);
  await settleResults(targets, 8, 2);
  const unknown = targets.slice(8, 10);
  const before = await recipients(c.id);
  const waiting = before.filter((r) => r.message === null).map((r) => r.id);
  expect(waiting).toHaveLength(2);
  expect(await messageCount(c.id)).toBe(12);

  expect(await evaluate(c.id)).toBe('paused');
  expect(await campaignOf(c.id)).toMatchObject({ status: 'auto_paused', completed: false });
  expect(await stopAudits(c.id)).toEqual([{ actor: 'system', after: { reason: 'error_rate' } }]);
  for (const id of waiting)
    expect(await recipientOf(id)).toMatchObject({ status: 'pending', message: null });

  expect(await run(c.id)).toBeNull();
  for (const id of waiting) await sendJob('campaign.send', { recipientId: id });
  for (const t of unknown) {
    await sendJob('campaign.send', { recipientId: t.recipientId });
    await sendJob('message.send', { messageId: t.id, priority: 'campaign' });
  }
  expect(await messageCount(c.id)).toBe(12);
  for (const t of unknown) {
    expect(await messageStatus(t.id)).toBe('unknown');
    expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'sent', message: t.id });
  }
  expect(await evaluate(c.id)).toBe('none');
  expect(await stopAudits(c.id)).toHaveLength(1);
});

it('1 unknown of 10 results keeps the campaign running', async () => {
  const { c, targets } = await queuedWithMessages(10, 1);
  await settleResults(targets, 9, 1);
  expect(await evaluate(c.id)).toBe('none');
  expect(await campaignOf(c.id)).toMatchObject({ status: 'running' });
});

it('an unknown message turned sent before the evaluation counts as sent', async () => {
  const { c, targets } = await queuedWithMessages(10, 1);
  await settleResults(targets, 8, 2);
  // The late echo of one of them: 1 unknown of 10 is left.
  expect(await applyEcho(targets[9]!)).toBe(true);
  expect(await messageStatus(targets[9]!.id)).toBe('sent');
  expect(await evaluate(c.id)).toBe('none');
  expect(await campaignOf(c.id)).toMatchObject({ status: 'running' });
});

it('unknown results decided before the last resume do not pause again', async () => {
  const { c, targets } = await queuedWithMessages(10, 1);
  await settleResults(targets, 8, 2);
  expect(await evaluate(c.id)).toBe('paused');
  // The owner's resume (CampaignTransitionService.resume): auto_paused -> running.
  await withTenant(w.tenant, async (tx) => {
    const row = await lockCampaign(tx, c.id);
    if (row === undefined) throw new Error('campaign missing');
    await applyCampaignTransition(tx, null, {
      row,
      to: 'running',
      version: row.version,
      actorUserId: null,
      reasonCode: null,
      set: [sql`pause_reason = NULL, paused_at = NULL, paused_by = NULL`],
      audit: null,
    });
  });
  expect(await evaluate(c.id)).toBe('none');
  expect(await campaignOf(c.id)).toMatchObject({ status: 'running' });
  expect(await stopAudits(c.id)).toHaveLength(1);
});

/** Ages the messages past the settle time of a late echo, optionally with the SDK's code. */
const ageMessages = (ids: string[], code: number | null = null) =>
  w.exec(
    `UPDATE messages SET updated_at = now() - interval '10 minutes', send_sdk_code = $2
     WHERE id = ANY($1::uuid[])`,
    [ids, code],
  );
const requeue = (campaignId: string, tenant = w.tenant) =>
  withTenant(tenant, (tx) => requeueUnreached(tx, campaignId));

it('a resume sends unconfirmed recipients again first, once each, with a message of its own', async () => {
  const { c, targets } = await queuedWithMessages(4, 2);
  await settleResults(targets, 2, 2);
  const lost = targets.slice(2);
  await ageMessages(
    lost.map((t) => t.id),
    127,
  );
  await w.exec(
    `UPDATE campaign_recipients SET status = 'pending', queued_at = NULL
     WHERE campaign_id = $1 AND message_id IS NULL`,
    [c.id],
  );
  // Another tenant touches nothing.
  expect(await requeue(c.id, w.otherTenant)).toBe(0);
  expect(await requeue(c.id)).toBe(2);
  for (const t of lost) {
    expect(await recipientOf(t.recipientId)).toMatchObject({
      status: 'pending',
      reason: null,
      decided: false,
      message: null,
    });
    expect(await messageStatus(t.id)).toBe('unknown'); // the old message stays as history
  }
  for (const t of targets.slice(0, 2))
    expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'sent', message: t.id });
  const order = await withTenant(w.tenant, (tx) => pendingRecipientIds(tx, c.id, 50, false));
  expect(order).toHaveLength(4);
  expect(order.slice(0, 2).sort()).toEqual(lost.map((t) => t.recipientId).sort());

  // The resend is a new message; unconfirmed again, it is not sent a third time.
  const again = lost[0]!;
  await w.exec(
    `UPDATE campaign_recipients SET status = 'queued', queued_at = now() WHERE id = $1`,
    [again.recipientId],
  );
  const made = await withTenant(w.tenant, (tx) =>
    prepareCampaignSend(tx, { recipientId: again.recipientId, accountId: w.accA, now: NOW }),
  );
  if (made.kind !== 'send') throw new Error(`EXPECTED_SEND_${made.kind}`);
  expect(made.messageId).not.toBe(again.id);
  await withTenant(w.tenant, (tx) =>
    markSendUnknown(tx, { ...again, id: made.messageId, sentAt: made.sentAt }),
  );
  await ageMessages([made.messageId]);
  expect(await requeue(c.id)).toBe(0);
  expect(await recipientOf(again.recipientId)).toMatchObject({ status: 'sent' });
});

it('a resume leaves out blocked, answered and replied recipients and final failures', async () => {
  const { c, targets } = await queuedWithMessages(7);
  const [blocked, fresh, written, replied, invalid, offline, delivered] = targets as [
    Target,
    Target,
    Target,
    Target,
    Target,
    Target,
    Target,
  ];
  for (const t of [blocked, fresh, written, replied, delivered])
    await withTenant(w.tenant, (tx) => markSendUnknown(tx, t));
  await withTenant(w.tenant, (tx) => markSendFailed(tx, invalid, 'blocked'));
  await withTenant(w.tenant, (tx) => markSendFailed(tx, offline, 'not_connected'));
  await ageMessages([written.id, replied.id, invalid.id, offline.id, delivered.id]);
  await ageMessages([blocked.id], 122);
  // Staff wrote in the thread after the campaign message.
  await withTenant(w.tenant, (tx) =>
    queueCampaignMessage(tx, {
      tenantId: w.tenant,
      conversationId: written.conversationId,
      accountId: w.accA,
      externalMessageId: uuidv7(),
      text: 'x',
    }),
  );
  await w.exec(`UPDATE campaign_recipients SET replied_at = now() WHERE id = $1`, [
    replied.recipientId,
  ]);
  expect(await applyEcho(delivered)).toBe(true);
  // The fresh one goes back too, but is fed only once a late echo can no longer confirm it.
  expect(await requeue(c.id)).toBe(2);
  expect(await recipientOf(offline.recipientId)).toMatchObject({ status: 'pending' });
  expect(await recipientOf(fresh.recipientId)).toMatchObject({ status: 'pending' });
  const fed = () => withTenant(w.tenant, (tx) => pendingRecipientIds(tx, c.id, 50, false));
  expect(await fed()).toEqual([offline.recipientId]);
  await ageMessages([fresh.id]);
  expect((await fed()).sort()).toEqual([offline.recipientId, fresh.recipientId].sort());
  expect(await recipientOf(invalid.recipientId)).toMatchObject({ status: 'failed' });
  for (const t of [blocked, written, replied, delivered])
    expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'sent', message: t.id });
});

/** One unconfirmed recipient put back by a resume, then queued for its resend. */
async function resendQueued() {
  const { c, targets } = await queuedWithMessages(1);
  const t = targets[0]!;
  await withTenant(w.tenant, (tx) => markSendUnknown(tx, t));
  await ageMessages([t.id]);
  expect(await requeue(c.id)).toBe(1);
  await w.exec(
    `UPDATE campaign_recipients SET status = 'queued', queued_at = now() WHERE id = $1`,
    [t.recipientId],
  );
  return { c, t };
}
const prepareResend = (t: Target) =>
  withTenant(w.tenant, (tx) =>
    prepareCampaignSend(tx, { recipientId: t.recipientId, accountId: w.accA, now: NOW }),
  );

it('a resend is dropped when a late echo confirms the first message meanwhile', async () => {
  const { c, t } = await resendQueued();
  expect(await applyEcho(t)).toBe(true);
  expect(await prepareResend(t)).toEqual({ kind: 'dropped' });
  expect(await messageCount(c.id)).toBe(1);
  expect(await recipientOf(t.recipientId)).toMatchObject({
    status: 'sent',
    reason: null,
    message: t.id,
  });
});

it('a retry of a resend rechecks the first message, and gives it back when confirmed', async () => {
  const { t } = await resendQueued();
  const made = await withTenant(w.tenant, async (tx) => {
    const m = await queueCampaignMessage(tx, {
      tenantId: w.tenant,
      conversationId: t.conversationId,
      accountId: w.accA,
      externalMessageId: uuidv7(),
      text: 'x',
    });
    await tx.execute(sql`UPDATE campaign_recipients SET message_id = ${m.id}::uuid,
        message_sent_at = ${m.sentAt}::timestamptz WHERE id = ${t.recipientId}::uuid`);
    return m;
  });
  const recheck = () =>
    withTenant(w.tenant, (tx) =>
      recheckCampaignRetry(tx, { messageId: made.id, accountId: w.accA, now: NOW }),
    );
  // Its own message is no answer to the first one.
  expect((await recheck()).kind).toBe('ready');
  expect(await applyEcho(t)).toBe(true);
  expect(await recheck()).toEqual({ kind: 'dropped' });
  expect(await recipientOf(t.recipientId)).toMatchObject({
    status: 'sent',
    reason: null,
    message: t.id,
  });
});

it('a resend is dropped when someone wrote in the thread meanwhile', async () => {
  const { c, t } = await resendQueued();
  await withTenant(w.tenant, (tx) =>
    queueCampaignMessage(tx, {
      tenantId: w.tenant,
      conversationId: t.conversationId,
      accountId: w.accA,
      externalMessageId: uuidv7(),
      text: 'x',
    }),
  );
  expect(await prepareResend(t)).toEqual({ kind: 'dropped' });
  expect(await messageCount(c.id)).toBe(2);
  expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'sent', message: t.id });
});

it('a resend is dropped, or never queued, once the customer booked through the campaign link', async () => {
  const book = async (c: Campaign, t: Target) => {
    const service = uuidv7();
    const link = uuidv7();
    const actor = w.actors.owner.userId;
    await w.exec(
      `INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES ($1, $2, $1::uuid::text, 60)`,
      [service, w.tenant],
    );
    await w.exec(
      `INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)`,
      [w.tenant, w.A, service],
    );
    await w.exec(
      `INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [w.tenant, w.A, actor],
    );
    await w.exec(
      `INSERT INTO booking_links (id, tenant_id, customer_id, branch_id, conversation_id, purpose,
         token_digest, expires_at, created_by, campaign_id)
       SELECT $1, tenant_id, customer_id, branch_id, id, 'booking',
         sha256(convert_to(random()::text, 'UTF8')), now() + interval '6 days', $3, $4
       FROM conversations WHERE id = $2`,
      [link, t.conversationId, actor, c.id],
    );
    await w.exec(
      `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
         performer_user_id, starts_at, ends_at, blocked_until, status, source, booking_link_id,
         consent_text_version, consented_at)
       SELECT $1, tenant_id, customer_id, branch_id, $3, $4, now() + interval '1 day',
         now() + interval '1 day 1 hour', now() + interval '1 day 1 hour', 'cancelled',
         'booking_link', $5, 'v1', now()
       FROM conversations WHERE id = $2`,
      [uuidv7(), t.conversationId, service, actor, link],
    );
  };
  const waiting = await resendQueued();
  await book(waiting.c, waiting.t);
  expect(await prepareResend(waiting.t)).toEqual({ kind: 'dropped' });
  expect(await messageCount(waiting.c.id)).toBe(1);
  const { c, targets } = await queuedWithMessages(1);
  await settleResults(targets, 0, 1);
  await ageMessages([targets[0]!.id]);
  await book(c, targets[0]!);
  expect(await requeue(c.id)).toBe(0);
});

it('a resend cancelled before it goes out gives the first message back to the report', async () => {
  const { c, t } = await resendQueued();
  const { targets } = await queuedWithMessages(1);
  const failed = targets[0]!;
  await withTenant(w.tenant, (tx) => markSendFailed(tx, failed, 'not_connected'));
  await ageMessages([failed.id]);
  const other = (
    await w.rows<{ id: string }>(sql`SELECT campaign_id::text AS id FROM campaign_recipients
      WHERE id = ${failed.recipientId}::uuid`)
  )[0]!.id;
  expect(await requeue(other)).toBe(1);
  for (const id of [c.id, other])
    await withTenant(w.tenant, (tx) => skipPendingRecipients(tx, id, 'campaign_cancelled'));
  expect(await recipientOf(t.recipientId)).toMatchObject({
    status: 'sent',
    reason: null,
    message: t.id,
  });
  expect(await recipientOf(failed.recipientId)).toMatchObject({
    status: 'failed',
    reason: 'not_connected',
    message: failed.id,
  });
  // Its decision is as old as the message: auto-pause does not read it as a new result.
  const [row] = await w.rows<{ old: boolean; prior: string | null }>(sql`SELECT
      decided_at < now() - interval '9 minutes' AS old, prior_message_id::text AS prior
    FROM campaign_recipients WHERE id = ${t.recipientId}::uuid`);
  expect(row).toEqual({ old: true, prior: null });
});

it('an unconfirmed message still counts toward the weekly cap while its resend waits', async () => {
  const { t } = await resendQueued();
  const [r] = await w.rows<{ customer: string }>(sql`SELECT customer_id::text AS customer
    FROM campaign_recipients WHERE id = ${t.recipientId}::uuid`);
  const times = async () =>
    (await withTenant(w.tenant, (tx) => weeklySendsMs(tx, r!.customer))).length;
  expect(await times()).toBe(2); // the first message and the queued resend
  await w.exec(
    `UPDATE campaign_recipients SET status = 'pending', queued_at = NULL WHERE id = $1`,
    [t.recipientId],
  );
  expect(await times()).toBe(1);
});

it('a changed audience closes the resends of the old one', async () => {
  const { c, targets } = await queuedWithMessages(2);
  await settleResults(targets, 0, 2);
  await ageMessages(targets.map((t) => t.id));
  await withTenant(w.tenant, (tx) => closeResends(tx, c.id));
  expect(await requeue(c.id)).toBe(0);
  for (const t of targets)
    expect(await recipientOf(t.recipientId)).toMatchObject({ status: 'sent', message: t.id });
});

it("another tenant's evaluation of unknown results changes nothing", async () => {
  const { c, targets } = await queuedWithMessages(10, 1);
  await settleResults(targets, 8, 2);
  expect(await evaluate(c.id, w.otherTenant)).toBe('none');
  expect(await campaignOf(c.id)).toMatchObject({ status: 'running' });
  expect(await stopAudits(c.id)).toEqual([]);
  // Its own tenant pauses it.
  expect(await evaluate(c.id)).toBe('paused');
});
