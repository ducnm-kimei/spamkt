// S7-07b; CLAUDE.md invariants 1, 6; erd.md decisions 42, 50, 51. Continuous campaign.dispatch
// advances one settled enrollment step and feeds one due step recipient per transaction. The
// campaign.send job remains responsible for creating the message after this repository queues it.
// feedStepOne lock order: pending recipient head -> account advisory lock -> campaign FOR SHARE ->
// customer FOR NO KEY UPDATE -> enrollment FOR UPDATE. advanceEnrollment locks campaign FOR SHARE
// then enrollment FOR UPDATE; no customer lock is needed for that settled subsequence.
import {
  type CampaignRecipientStatus,
  type CampaignRules,
  decideStepSend,
  planNextStep,
  utcMsToLocal,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue, verifyAccount } from '../../platform/queue/index.js';
import { accountBelongsToTenant } from '../channel/channel-account.repository.js';
import { isCustomerOptedOut } from '../customer/opt-out.repository.js';
import {
  COUNTS_AS_SENT,
  MAX_WAITING_PER_ACCOUNT,
  msOf,
  recentSendsMs,
  skipPendingRecipient,
  type FeedResult,
  QUEUED_FRESH,
} from './campaign-feed.repository.js';
import { customerIsFriendSql, isCustomerFriend } from './campaign-friend.js';
import { contactFacts } from './segment-preview.repository.js';
import {
  evaluateEnrollmentStop,
  lineageStepAlreadyReached,
  stopEnrollment,
} from './campaign-enrollment-stop.repository.js';

const iso = (ms: number) => new Date(ms).toISOString();

export async function dueStepRecipientIds(
  tx: Tx,
  campaignId: string,
  limit: number,
  now: number,
  friend: boolean,
): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id
    FROM campaign_recipients
    WHERE campaign_id = ${campaignId}::uuid AND status = 'pending' AND enrollment_id IS NOT NULL
      AND due_at <= ${iso(now)}::timestamptz
      AND ${customerIsFriendSql(sql`campaign_recipients.customer_id`, sql`campaign_recipients.channel_account_id`)} = ${friend}
    ORDER BY due_at, id LIMIT ${limit}`);
  return rows.map((row) => row.id);
}

export async function advanceCandidates(
  tx: Tx,
  campaignId: string,
  limit: number,
): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT e.id::text AS id
    FROM campaign_enrollments e
    WHERE e.campaign_id = ${campaignId}::uuid AND e.status = 'active'
      AND EXISTS (
        SELECT 1 FROM campaign_recipients r
        WHERE r.campaign_id = e.campaign_id AND r.enrollment_id = e.id
          AND r.step_no = e.current_step AND r.status IN ('sent', 'failed', 'skipped'))
    ORDER BY e.id LIMIT ${limit}`);
  return rows.map((row) => row.id);
}

export type AdvanceResult = 'created' | 'completed' | 'gone' | 'stopped';

export async function advanceEnrollment(
  tx: Tx,
  input: { campaignId: string; enrollmentId: string; now: number },
): Promise<AdvanceResult> {
  const campaign = await tx.execute<{
    status: string;
    account: string;
    endsAt: number | null;
    steps: { delayDays: number }[];
  }>(sql`SELECT status, channel_account_id::text AS account,
      (extract(epoch FROM ends_at) * 1000)::float8 AS "endsAt", steps
    FROM campaigns WHERE id = ${input.campaignId}::uuid FOR SHARE`);
  const c = campaign.rows[0];
  if (c?.status !== 'running') return 'stopped';

  const enrollment = await tx.execute<{
    status: string;
    customer: string;
    currentStep: number;
  }>(sql`SELECT status, customer_id::text AS customer, current_step AS "currentStep"
    FROM campaign_enrollments
    WHERE id = ${input.enrollmentId}::uuid AND campaign_id = ${input.campaignId}::uuid FOR UPDATE`);
  const e = enrollment.rows[0];
  if (e?.status !== 'active') return 'gone';

  const previous = await tx.execute<{
    stepNo: number;
    status: CampaignRecipientStatus;
    dueAt: number;
  }>(sql`SELECT step_no AS "stepNo", status,
      (extract(epoch FROM due_at) * 1000)::float8 AS "dueAt"
    FROM campaign_recipients
    WHERE campaign_id = ${input.campaignId}::uuid AND enrollment_id = ${input.enrollmentId}::uuid
      AND step_no = ${e.currentStep}`);
  const p = previous.rows[0];
  if (p === undefined) return 'gone';

  const plan = planNextStep({
    previous: p,
    steps: c.steps,
  });
  if (plan.action === 'wait') return 'gone';
  if (plan.action === 'complete') {
    const result = await tx.execute(sql`UPDATE campaign_enrollments SET status = 'completed',
        ended_at = clock_timestamp(), version = version + 1, updated_at = clock_timestamp()
      WHERE id = ${input.enrollmentId}::uuid AND status = 'active'`);
    return (result.rowCount ?? 0) === 1 ? 'completed' : 'gone';
  }
  if (c.endsAt !== null && input.now >= c.endsAt) return 'gone';

  await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
      channel_account_id, customer_id, enrollment_id, step_no, due_at, status)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${input.campaignId}::uuid,
      ${c.account}::uuid, ${e.customer}::uuid, ${input.enrollmentId}::uuid, ${plan.stepNo},
      ${iso(plan.dueAt)}::timestamptz, 'pending')
    ON CONFLICT (tenant_id, campaign_id, enrollment_id, step_no) WHERE enrollment_id IS NOT NULL
    DO NOTHING`);
  const result = await tx.execute(sql`UPDATE campaign_enrollments SET current_step = ${plan.stepNo},
      version = version + 1, updated_at = clock_timestamp()
    WHERE id = ${input.enrollmentId}::uuid AND current_step = ${p.stepNo}`);
  return (result.rowCount ?? 0) === 1 ? 'created' : 'gone';
}

/** Decision 100: one package reminder per customer per campaign per Vietnam day, for the package
 * expiring first. True when today's reminder is already taken, or another due recipient of this
 * campaign has a nearer package. Callers hold the account feed lock. */
async function packageReminderSuppressed(
  tx: Tx,
  input: { campaignId: string; customerId: string; recipientId: string; now: number },
): Promise<boolean> {
  const { campaignId, customerId, recipientId, now } = input;
  const today = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (
      SELECT 1 FROM campaign_recipients q
      JOIN customers c ON c.tenant_id = q.tenant_id AND c.id = q.customer_id
      WHERE q.campaign_id = ${campaignId}::uuid
        AND coalesce(c.merged_into_id, c.id) = ${customerId}::uuid
        AND q.id <> ${recipientId}::uuid AND ${COUNTS_AS_SENT('q.')}
        AND ((q.status = 'queued' AND q.message_id IS NULL)
          OR (coalesce(q.message_sent_at, q.queued_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
    ) AS found`);
  if (today.rows[0]?.found === true) return true;

  // A nearer package counts only while its own recipient can still send: same mark, not expired.
  const nearer = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (
      SELECT 1 FROM campaign_recipients mine
      JOIN campaign_enrollments me ON me.id = mine.enrollment_id
      JOIN customer_packages mp ON mp.id = CASE WHEN me.source_key LIKE 'package:%'
        THEN split_part(me.source_key, ':', 2)::uuid END
      JOIN campaign_recipients q ON q.campaign_id = mine.campaign_id
        AND q.customer_id = mine.customer_id AND q.id <> mine.id AND q.status = 'pending'
        AND q.due_at <= ${iso(now)}::timestamptz
        AND q.due_at >= ${iso(now)}::timestamptz - interval '24 hours'
      JOIN campaign_enrollments e ON e.id = q.enrollment_id AND e.status = 'active'
        AND split_part(e.source_key, ':', 3) = split_part(me.source_key, ':', 3)
      JOIN customer_packages p ON p.id = CASE WHEN e.source_key LIKE 'package:%'
        THEN split_part(e.source_key, ':', 2)::uuid END
      WHERE mine.id = ${recipientId}::uuid AND mine.campaign_id = ${campaignId}::uuid
        AND p.status = 'active' AND p.expires_on >= ${utcMsToLocal(now).date}::date
        AND (p.expires_on, p.id) < (mp.expires_on, mp.id)
    ) AS found`);
  return nearer.rows[0]?.found === true;
}

export async function feedStepOne(
  tx: Tx,
  input: { campaignId: string; recipientId: string; rules: CampaignRules; now: number },
): Promise<FeedResult> {
  const { campaignId, recipientId, rules, now } = input;
  const head = await tx.execute<{
    tenant: string;
    account: string;
    customer: string;
    enrollment: string;
    stepNo: number;
    dueAt: number;
  }>(sql`SELECT current_setting('app.tenant_id') AS tenant,
      channel_account_id::text AS account, customer_id::text AS customer,
      enrollment_id::text AS enrollment, step_no AS "stepNo",
      (extract(epoch FROM due_at) * 1000)::float8 AS "dueAt"
    FROM campaign_recipients
    WHERE id = ${recipientId}::uuid AND campaign_id = ${campaignId}::uuid AND status = 'pending'`);
  const r = head.rows[0];
  if (r === undefined) return 'gone';

  const key = `campaign_feed:${r.tenant.toLowerCase()}:${r.account.toLowerCase()}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);

  const campaign = await tx.execute<{
    status: string;
    trigger: { type: string } | null;
  }>(sql`SELECT status, trigger
    FROM campaigns WHERE id = ${campaignId}::uuid FOR SHARE`);
  const c = campaign.rows[0];
  if (c?.status !== 'running') return 'stopped';

  const owner = await tx.execute<{ customer: string; merged: boolean }>(sql`SELECT
      coalesce(merged_into_id, id)::text AS customer,
      merged_into_id IS NOT NULL AS merged FROM customers
    WHERE id = ${r.customer}::uuid FOR NO KEY UPDATE`);
  const customerId = owner.rows[0]?.customer;
  if (customerId === undefined) return 'gone';

  const enrollment = await tx.execute<{
    status: string;
    stopReason: string | null;
  }>(sql`SELECT status, stop_reason AS "stopReason"
    FROM campaign_enrollments
    WHERE id = ${r.enrollment}::uuid AND campaign_id = ${campaignId}::uuid FOR UPDATE`);
  const e = enrollment.rows[0];
  if (e === undefined) return 'gone';
  if (e.status !== 'active')
    return e.stopReason === null ? 'gone' : skipPendingRecipient(tx, recipientId, e.stopReason);
  if (owner.rows[0]?.merged === true) {
    await stopEnrollment(tx, r.enrollment, 'merged', campaignId);
    return 'skipped';
  }
  const account = await tx.execute<{ lifecycle: string }>(
    sql`SELECT lifecycle FROM channel_accounts WHERE id = ${r.account}::uuid`,
  );
  if (account.rows[0]?.lifecycle !== 'active')
    return skipPendingRecipient(tx, recipientId, 'channel_removed');
  const stopReason = await evaluateEnrollmentStop(tx, {
    campaignId,
    enrollmentId: r.enrollment,
    customerId,
    now,
  });
  if (stopReason !== null) {
    const skipped = await skipPendingRecipient(tx, recipientId, stopReason);
    return skipped === 'gone' ? 'skipped' : skipped;
  }
  if (
    await lineageStepAlreadyReached(tx, {
      campaignId,
      customerId,
      stepNo: r.stepNo,
      recipientId,
      now,
    })
  )
    return skipPendingRecipient(tx, recipientId, 'merged');
  const optedOut = await isCustomerOptedOut(tx, customerId);

  const waiting = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n
    FROM campaign_recipients WHERE channel_account_id = ${r.account}::uuid
      AND status = 'queued' AND message_id IS NULL AND ${QUEUED_FRESH}`);
  if ((waiting.rows[0]?.n ?? 0) >= MAX_WAITING_PER_ACCOUNT) return 'full';

  const thread = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM conversations
    WHERE customer_id = ${customerId}::uuid AND channel_account_id = ${r.account}::uuid
      AND thread_type = 'user'
    ORDER BY last_inbound_at DESC NULLS LAST, id LIMIT 1`);
  const [facts] = await contactFacts(tx, [customerId], r.account);
  const lastContact = facts?.lastContactAt ?? null;
  const week = await tx.execute<{ t: number }>(sql`SELECT
      (extract(epoch FROM q.queued_at) * 1000)::float8 AS t
    FROM campaign_recipients q JOIN customers c ON c.tenant_id = q.tenant_id AND c.id = q.customer_id
    WHERE coalesce(c.merged_into_id, c.id) = ${customerId}::uuid
      AND ${COUNTS_AS_SENT('q.')}
      AND q.queued_at >= now() - interval '7 days'`);
  const friend = await isCustomerFriend(tx, customerId, r.account);

  const decision = decideStepSend({
    now,
    rules,
    merged: false,
    hasThread: thread.rows[0] !== undefined,
    optedOut,
    conversationStatuses: facts?.statuses ?? [],
    lastContactAt: lastContact === null ? null : Number(lastContact),
    queuedAtTimes: msOf(week.rows),
    quota: { friend, recentSendsMs: await recentSendsMs(tx, r.account, friend) },
    dueAt: r.dueAt,
    sameLocalDayOnly: c.trigger?.type === 'birthday' && r.stepNo === 1,
  });
  if (decision.action === 'skip') return skipPendingRecipient(tx, recipientId, decision.reason);
  if (decision.action === 'defer') return { defer: decision.until };
  // Checked only once a message would really go out: a deferred day suppresses nothing.
  if (
    c.trigger?.type === 'package_expiring' &&
    (await packageReminderSuppressed(tx, { campaignId, customerId, recipientId, now }))
  )
    return skipPendingRecipient(tx, recipientId, 'frequency_cap');

  const conversation = thread.rows[0]?.id;
  const queued = await tx.execute<{
    at: string;
  }>(sql`UPDATE campaign_recipients SET status = 'queued',
      conversation_id = ${conversation}::uuid, queued_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE id = ${recipientId}::uuid AND status = 'pending'
    RETURNING to_char(queued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`);
  const at = queued.rows[0]?.at;
  if (at === undefined) return 'gone';
  const ref = await verifyAccount(tx, r.account, accountBelongsToTenant);
  await enqueue(
    tx,
    { tenantId: r.tenant, type: 'campaign.send', version: 1, data: { recipientId } },
    ref,
    { jobId: uuidv5(`${recipientId}/send/${at}`, uuidv5.URL) },
  );
  return 'queued';
}
