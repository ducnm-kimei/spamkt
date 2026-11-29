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
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue, verifyAccount } from '../../platform/queue/index.js';
import { accountBelongsToTenant } from '../channel/channel-account.repository.js';
import { isCustomerOptedOut } from '../customer/opt-out.repository.js';
import { stopIfRebooked } from './campaign-daily.repository.js';
import {
  COUNTS_AS_SENT,
  lineageStepReached,
  MAX_WAITING_PER_ACCOUNT,
  msOf,
  skipPendingRecipient,
  type FeedResult,
  QUEUED_FRESH,
} from './campaign-feed.repository.js';
import { contactFacts } from './segment-preview.repository.js';
import { stopAppointmentEnrollment } from './campaign-enroll.repository.js';

const iso = (ms: number) => new Date(ms).toISOString();

export async function dueStepRecipientIds(
  tx: Tx,
  campaignId: string,
  limit: number,
  now: number,
): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id
    FROM campaign_recipients
    WHERE campaign_id = ${campaignId}::uuid AND status = 'pending' AND enrollment_id IS NOT NULL
      AND due_at <= ${iso(now)}::timestamptz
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
    endsAt: number | null;
  }>(sql`SELECT status, trigger,
      (extract(epoch FROM ends_at) * 1000)::float8 AS "endsAt"
    FROM campaigns WHERE id = ${campaignId}::uuid FOR SHARE`);
  const c = campaign.rows[0];
  if (c?.status !== 'running') return 'stopped';

  const account = await tx.execute<{ lifecycle: string }>(
    sql`SELECT lifecycle FROM channel_accounts WHERE id = ${r.account}::uuid`,
  );
  if (account.rows[0]?.lifecycle !== 'active')
    return skipPendingRecipient(tx, recipientId, 'channel_removed');

  const kept = await tx.execute<{
    kept: string;
  }>(sql`SELECT coalesce(merged_into_id, id)::text AS kept
    FROM customers WHERE id = ${r.customer}::uuid FOR NO KEY UPDATE`);
  if (kept.rows[0]?.kept !== r.customer) return skipPendingRecipient(tx, recipientId, 'merged');

  const enrollment = await tx.execute<{
    status: string;
    stopReason: string | null;
    sourceKey: string;
    triggerType: string;
    appointmentId: string | null;
    createdAt: number;
  }>(sql`SELECT status, stop_reason AS "stopReason", source_key AS "sourceKey",
      trigger_type AS "triggerType", appointment_id::text AS "appointmentId",
      (extract(epoch FROM created_at) * 1000)::float8 AS "createdAt"
    FROM campaign_enrollments
    WHERE id = ${r.enrollment}::uuid AND campaign_id = ${campaignId}::uuid FOR UPDATE`);
  const e = enrollment.rows[0];
  if (e === undefined) return 'gone';
  if (e.status !== 'active')
    return e.stopReason === null ? 'gone' : skipPendingRecipient(tx, recipientId, e.stopReason);
  if (
    e.triggerType === 'reactivation' &&
    (await stopIfRebooked(tx, {
      enrollmentId: r.enrollment,
      customerId: r.customer,
      createdAtMs: e.createdAt,
      recipientId,
    }))
  )
    return skipPendingRecipient(tx, recipientId, 'rebooked');
  if (c.endsAt !== null && now >= c.endsAt)
    return skipPendingRecipient(tx, recipientId, 'campaign_ended');
  if (await lineageStepReached(tx, campaignId, r.customer, e.sourceKey, r.stepNo))
    return skipPendingRecipient(tx, recipientId, 'merged');

  const optedOut = await isCustomerOptedOut(tx, r.customer);
  const stopReason = await stopAppointmentEnrollment(tx, {
    id: r.enrollment,
    triggerType: e.triggerType,
    appointmentId: e.appointmentId,
    optedOut,
  });
  if (stopReason !== null) return skipPendingRecipient(tx, recipientId, stopReason);

  const waiting = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n
    FROM campaign_recipients WHERE channel_account_id = ${r.account}::uuid
      AND status = 'queued' AND message_id IS NULL AND ${QUEUED_FRESH}`);
  if ((waiting.rows[0]?.n ?? 0) >= MAX_WAITING_PER_ACCOUNT) return 'full';

  const thread = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM conversations
    WHERE customer_id = ${r.customer}::uuid AND channel_account_id = ${r.account}::uuid
      AND thread_type = 'user'
    ORDER BY last_inbound_at DESC NULLS LAST, id LIMIT 1`);
  const [facts] = await contactFacts(tx, [r.customer], r.account);
  const lastContact = facts?.lastContactAt ?? null;
  const week = await tx.execute<{ t: number }>(sql`SELECT
      (extract(epoch FROM q.queued_at) * 1000)::float8 AS t
    FROM campaign_recipients q JOIN customers c ON c.tenant_id = q.tenant_id AND c.id = q.customer_id
    WHERE coalesce(c.merged_into_id, c.id) = ${r.customer}::uuid
      AND ${COUNTS_AS_SENT('q.')}
      AND q.queued_at >= now() - interval '7 days'`);
  const day = await tx.execute<{ t: number }>(sql`SELECT
      (extract(epoch FROM queued_at) * 1000)::float8 AS t
    FROM campaign_recipients WHERE channel_account_id = ${r.account}::uuid
      AND ${COUNTS_AS_SENT('')}
      AND queued_at >= now() - interval '24 hours'`);

  const decision = decideStepSend({
    now,
    rules,
    merged: false,
    hasThread: thread.rows[0] !== undefined,
    optedOut,
    conversationStatuses: facts?.statuses ?? [],
    lastContactAt: lastContact === null ? null : Number(lastContact),
    queuedAtTimes: msOf(week.rows),
    unfriended: { recentSendsMs: msOf(day.rows) },
    dueAt: r.dueAt,
    sameLocalDayOnly: c.trigger?.type === 'birthday' && r.stepNo === 1,
  });
  if (decision.action === 'skip') return skipPendingRecipient(tx, recipientId, decision.reason);
  if (decision.action === 'defer') return { defer: decision.until };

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
