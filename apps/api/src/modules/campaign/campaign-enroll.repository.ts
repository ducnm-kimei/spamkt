// S7-08b/c; erd.md decisions 42, 50, 51. Source events and tick reconciliation share this
// transaction-level enrollment path so customer lineage, running history and uniqueness agree.
import {
  appointmentSourceMatches,
  CAMPAIGN_LIMITS,
  enrollmentSourceKey,
  isNewCustomerEligible,
  NEW_CUSTOMER_SOURCES,
  planEnrollment,
  stepDueAt,
  wasRunningAt,
  type CampaignStatus,
  type EnrollmentPlan,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';

type Trigger = { type: string; delayMinutes?: number; serviceIds?: string[] | null } | null;
type EnrollmentResult =
  | 'enrolled'
  | 'cap'
  | 'gone'
  | 'not_running'
  | Extract<EnrollmentPlan, { enroll: false }>['reason'];

const iso = (ms: number) => new Date(ms).toISOString();
const serviceIdsOf = (value: unknown): readonly string[] | null => {
  if (value === null || value === undefined) return null;
  return Array.isArray(value) && value.every((item): item is string => typeof item === 'string')
    ? value.map((id) => id.toLowerCase())
    : [];
};

/** Enrolls one source inside the caller's tenant transaction. Lock order: campaigns, kept customer,
 * then enrollment/recipient inserts. The unique source/customer key handles retried and racing work. */
export async function enrollFromSource(
  tx: Tx,
  input: {
    campaignId: string;
    triggerType: 'appointment_completed' | 'new_customer';
    customerId: string;
    appointmentId: string | null;
    anchorAt: number;
    now: number;
  },
): Promise<EnrollmentResult> {
  const campaign = await tx.execute<{
    status: CampaignStatus;
    kind: string;
    account: string;
    trigger: Trigger;
    steps: { delayDays: number }[];
    endsAt: number | null;
  }>(sql`SELECT status, kind, channel_account_id::text AS account, trigger, steps,
      (extract(epoch FROM ends_at) * 1000)::float8 AS "endsAt"
    FROM campaigns WHERE id = ${input.campaignId}::uuid FOR SHARE`);
  const row = campaign.rows[0];
  const trigger = row?.trigger;
  const firstStep = row?.steps[0];
  if (
    row === undefined ||
    !['event', 'drip'].includes(row.kind) ||
    trigger?.type !== input.triggerType ||
    trigger.delayMinutes === undefined ||
    firstStep === undefined ||
    row.endsAt === null
  )
    return 'gone';

  const history = await tx.execute<{ toStatus: CampaignStatus; at: number }>(sql`
    SELECT to_status AS "toStatus", (extract(epoch FROM created_at) * 1000)::float8 AS at
    FROM campaign_status_history WHERE campaign_id = ${input.campaignId}::uuid`);
  if (!wasRunningAt(history.rows, input.anchorAt)) return 'not_running';

  // Lock the original row; if it already points at a merged customer, follow and lock that row once
  // more so a merge racing this enrollment cannot leave it on an obsolete survivor.
  const original = await tx.execute<{ survivor: string }>(sql`SELECT
      coalesce(merged_into_id, id)::text AS survivor
    FROM customers WHERE id = ${input.customerId}::uuid FOR NO KEY UPDATE`);
  if (original.rows[0] === undefined) return 'gone';
  let survivor = original.rows[0].survivor;
  if (survivor !== input.customerId) {
    const followed = await tx.execute<{ survivor: string }>(sql`SELECT
        coalesce(merged_into_id, id)::text AS survivor
      FROM customers WHERE id = ${survivor}::uuid FOR NO KEY UPDATE`);
    if (followed.rows[0] === undefined) return 'gone';
    survivor = followed.rows[0].survivor;
  }
  const chain = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM customers
    WHERE id = ${survivor}::uuid OR merged_into_id = ${survivor}::uuid`);
  const chainCustomerIds = chain.rows.map(({ id }) => id);
  if (!chainCustomerIds.includes(survivor)) chainCustomerIds.push(survivor);

  const existing = await tx.execute<{
    campaignId: string;
    customerId: string;
    sourceKey: string;
  }>(sql`SELECT campaign_id::text AS "campaignId", customer_id::text AS "customerId", source_key AS "sourceKey"
    FROM campaign_enrollments WHERE campaign_id = ${input.campaignId}::uuid
      AND customer_id = ANY(${sql.param(chainCustomerIds)}::uuid[])`);
  const sourceKey = enrollmentSourceKey({ trigger: input.triggerType });
  const dueAt = stepDueAt(input.anchorAt, {
    delayMinutes: trigger.delayMinutes,
    delayDays: firstStep.delayDays,
  });
  const plan = planEnrollment({
    now: input.now,
    dueAt,
    endsAt: row.endsAt,
    campaignId: input.campaignId,
    campaignStatus: row.status,
    sourceKey,
    survivorCustomerId: survivor,
    chainCustomerIds,
    existing: existing.rows,
  });
  if (!plan.enroll) return plan.reason;

  const count = await tx.execute<{ count: number }>(sql`SELECT count(*)::int AS count
    FROM campaign_enrollments WHERE campaign_id = ${input.campaignId}::uuid
      AND created_at >= date_trunc('day', ${iso(input.now)}::timestamptz
        AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'`);
  if ((count.rows[0]?.count ?? 0) >= CAMPAIGN_LIMITS.recipientsPerCampaign) return 'cap';

  const inserted = await tx.execute<{ id: string }>(sql`INSERT INTO campaign_enrollments
      (id, tenant_id, campaign_id, customer_id, source_key, trigger_type, appointment_id, anchor_at,
       status, current_step)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${input.campaignId}::uuid,
      ${plan.customerId}::uuid, ${plan.sourceKey}, ${input.triggerType}, ${input.appointmentId}::uuid,
      ${iso(input.anchorAt)}::timestamptz, 'active', 1)
    ON CONFLICT (tenant_id, campaign_id, source_key, customer_id) DO NOTHING
    RETURNING id::text AS id`);
  const enrollmentId = inserted.rows[0]?.id;
  if (enrollmentId === undefined) return 'already_enrolled';

  await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
      customer_id, enrollment_id, step_no, due_at, status, conversation_id)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${input.campaignId}::uuid,
      ${row.account}::uuid, ${plan.customerId}::uuid, ${enrollmentId}::uuid, 1,
      ${iso(plan.dueAt)}::timestamptz, 'pending', NULL)`);
  return 'enrolled';
}

/** Re-reads all appointment facts in this tenant; event payload ids are only discovery hints. */
export async function enrollAppointment(
  tx: Tx,
  campaignId: string,
  appointmentId: string,
  now: number,
): Promise<EnrollmentResult> {
  const appointment = await tx.execute<{
    status: string;
    branchId: string;
    serviceId: string;
    customerId: string;
    completedAt: number | null;
  }>(sql`SELECT a.status, a.branch_id::text AS "branchId", a.service_id::text AS "serviceId",
      a.customer_id::text AS "customerId",
      (SELECT (extract(epoch FROM max(h.created_at)) * 1000)::float8
        FROM appointment_status_history h
        WHERE h.appointment_id = a.id AND h.to_status = 'completed') AS "completedAt"
    FROM appointments a WHERE a.id = ${appointmentId}::uuid`);
  const source = appointment.rows[0];
  if (source === undefined) return 'gone';
  const campaign = await tx.execute<{ branchId: string; serviceIds: unknown }>(sql`
    SELECT branch_id::text AS "branchId", trigger->'serviceIds' AS "serviceIds"
    FROM campaigns WHERE id = ${campaignId}::uuid FOR SHARE`);
  const target = campaign.rows[0];
  if (target === undefined) return 'gone';
  if (
    !appointmentSourceMatches(
      { ...source, serviceId: source.serviceId.toLowerCase() },
      { branchId: target.branchId, serviceIds: serviceIdsOf(target.serviceIds) },
    ) ||
    source.completedAt === null
  )
    return 'gone';
  return enrollFromSource(tx, {
    campaignId,
    triggerType: 'appointment_completed',
    customerId: source.customerId,
    appointmentId,
    anchorAt: source.completedAt!,
    now,
  });
}

/** Customer facts come from this tenant's DB, never the event's claimed source or branch. */
export async function enrollNewCustomer(
  tx: Tx,
  campaignId: string,
  customerId: string,
  now: number,
): Promise<EnrollmentResult> {
  // Preserve campaign -> customer lock order and check eligibility under the customer lock so a
  // concurrent merge cannot make enrollFromSource follow a now-ineligible profile to its keeper.
  const campaign = await tx.execute<{ branchId: string }>(sql`
    SELECT branch_id::text AS "branchId" FROM campaigns WHERE id = ${campaignId}::uuid FOR SHARE`);
  const target = campaign.rows[0];
  if (target === undefined) return 'gone';
  const customer = await tx.execute<{
    source: string;
    merged: boolean;
    primaryBranchId: string | null;
    created: number;
  }>(sql`SELECT source, merged_into_id IS NOT NULL AS merged,
      primary_branch_id::text AS "primaryBranchId",
      (extract(epoch FROM created_at) * 1000)::float8 AS created
    FROM customers WHERE id = ${customerId}::uuid FOR NO KEY UPDATE`);
  const source = customer.rows[0];
  if (
    source === undefined ||
    !isNewCustomerEligible({ ...source, campaignBranchId: target.branchId })
  )
    return 'gone';
  return enrollFromSource(tx, {
    campaignId,
    triggerType: 'new_customer',
    customerId,
    appointmentId: null,
    anchorAt: source.created,
    now,
  });
}

export type NewCustomerCandidate = { id: string; createdAt: string };

/** Keyset paging preserves PostgreSQL microseconds when many customers share a creation time. */
export async function newCustomerCandidates(
  tx: Tx,
  campaignId: string,
  now: number,
  limit = 200,
  after?: NewCustomerCandidate,
): Promise<NewCustomerCandidate[]> {
  const campaign = await tx.execute<{
    branchId: string;
    trigger: Trigger;
    steps: { delayDays: number }[];
  }>(sql`SELECT branch_id::text AS "branchId", trigger, steps
    FROM campaigns WHERE id = ${campaignId}::uuid`);
  const row = campaign.rows[0];
  if (row?.trigger?.type !== 'new_customer' || row.trigger.delayMinutes === undefined) return [];
  const delay = stepDueAt(0, {
    delayMinutes: row.trigger.delayMinutes,
    delayDays: row.steps[0]?.delayDays ?? 0,
  });
  const windowStart = now - delay - 86_400_000;
  const sources = sql.join(
    NEW_CUSTOMER_SOURCES.map((source) => sql`${source}`),
    sql`, `,
  );
  const cursor =
    after === undefined
      ? sql``
      : sql`AND (c.created_at, c.id) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`;
  // Match wasRunningAt: use history strictly before creation, require every row tied at the latest
  // timestamp to be running, and reject a missing predecessor before it can consume the page budget.
  const { rows } = await tx.execute<NewCustomerCandidate>(sql`SELECT c.id::text AS id,
      to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
    FROM customers c WHERE c.primary_branch_id = ${row.branchId}::uuid
      AND c.merged_into_id IS NULL AND c.source IN (${sources})
      AND c.created_at >= ${iso(windowStart)}::timestamptz AND c.created_at <= ${iso(now)}::timestamptz
      ${cursor}
      AND (SELECT bool_and(h.to_status = 'running') FROM campaign_status_history h
        WHERE h.campaign_id = ${campaignId}::uuid
          AND h.created_at = (SELECT max(latest.created_at) FROM campaign_status_history latest
            WHERE latest.campaign_id = h.campaign_id AND latest.created_at < c.created_at))
      AND NOT EXISTS (SELECT 1 FROM campaign_enrollments e
        JOIN customers enrolled ON enrolled.tenant_id = e.tenant_id AND enrolled.id = e.customer_id
        WHERE e.campaign_id = ${campaignId}::uuid
          AND coalesce(enrolled.merged_into_id, enrolled.id) = coalesce(c.merged_into_id, c.id))
    ORDER BY c.created_at, c.id LIMIT ${limit}`);
  return rows;
}

// Keep the timestamp's PostgreSQL microseconds in the cursor: converting it to JS milliseconds can
// revisit or skip candidates whose completion timestamps fall within the same millisecond.
export type AppointmentCandidate = { id: string; completedAt: string };

/** One keyset page of the completion-history window. A start date never bounds late completions. */
export async function appointmentCandidates(
  tx: Tx,
  campaignId: string,
  now: number,
  limit = 200,
  after?: AppointmentCandidate,
): Promise<AppointmentCandidate[]> {
  const campaign = await tx.execute<{
    branchId: string;
    trigger: Trigger;
    steps: { delayDays: number }[];
  }>(sql`SELECT branch_id::text AS "branchId", trigger, steps
    FROM campaigns WHERE id = ${campaignId}::uuid`);
  const row = campaign.rows[0];
  if (row?.trigger?.type !== 'appointment_completed' || row.trigger.delayMinutes === undefined)
    return [];
  const delay = stepDueAt(0, {
    delayMinutes: row.trigger.delayMinutes,
    delayDays: row.steps[0]?.delayDays ?? 0,
  });
  const windowStart = now - delay - 86_400_000;
  const serviceFilter =
    row.trigger.serviceIds === null || row.trigger.serviceIds === undefined
      ? sql``
      : sql`AND a.service_id = ANY(${sql.param(row.trigger.serviceIds)}::uuid[])`;
  const cursor =
    after === undefined
      ? sql``
      : sql`AND (history.completed_at, a.id) > (${after.completedAt}::timestamptz, ${after.id}::uuid)`;
  const { rows } = await tx.execute<AppointmentCandidate>(sql`SELECT a.id::text AS id,
      to_char(history.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "completedAt"
    FROM appointments a
    JOIN customers customer ON customer.tenant_id = a.tenant_id AND customer.id = a.customer_id
    JOIN LATERAL (SELECT max(h.created_at) AS completed_at
      FROM appointment_status_history h
      WHERE h.appointment_id = a.id AND h.to_status = 'completed') history ON true
    WHERE a.branch_id = ${row.branchId}::uuid AND a.status = 'completed'
      AND history.completed_at >= ${iso(windowStart)}::timestamptz
      AND history.completed_at <= ${iso(now)}::timestamptz
      ${serviceFilter} ${cursor}
      AND NOT EXISTS (SELECT 1 FROM campaign_enrollments e
        WHERE e.campaign_id = ${campaignId}::uuid AND e.appointment_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM campaign_enrollments e
        JOIN customers enrolled ON enrolled.tenant_id = e.tenant_id AND enrolled.id = e.customer_id
        WHERE e.campaign_id = ${campaignId}::uuid
          AND coalesce(enrolled.merged_into_id, enrolled.id) = coalesce(customer.merged_into_id, customer.id))
    ORDER BY history.completed_at, a.id LIMIT ${limit}`);
  return rows;
}

/** Shared feed/send guard, under campaign -> customer -> enrollment locks. Callers check campaign
 * end and merge first; opt-out and a reply take priority over the source appointment reverting. */
export async function stopAppointmentEnrollment(
  tx: Tx,
  enrollment: { id: string; triggerType: string; appointmentId: string | null; optedOut: boolean },
): Promise<'opted_out' | 'replied' | 'appointment_reverted' | null> {
  if (enrollment.triggerType !== 'appointment_completed') return null;
  let reason: 'opted_out' | 'replied' | 'appointment_reverted' | null = null;
  if (enrollment.optedOut) reason = 'opted_out';
  else {
    const reply = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM (
        SELECT conversation_id, message_sent_at FROM campaign_recipients
        WHERE enrollment_id = ${enrollment.id}::uuid AND status = 'sent' AND message_sent_at IS NOT NULL
        ORDER BY step_no DESC LIMIT 1) last_sent
      JOIN messages m ON m.conversation_id = last_sent.conversation_id
        AND m.direction = 'inbound' AND m.sent_at >= last_sent.message_sent_at) AS found`);
    if (reply.rows[0]?.found) reason = 'replied';
    else {
      const source = await tx.execute<{ status: string }>(sql`SELECT status FROM appointments
        WHERE id = ${enrollment.appointmentId}::uuid`);
      if (source.rows[0]?.status !== 'completed') reason = 'appointment_reverted';
    }
  }
  if (reason !== null)
    await tx.execute(sql`UPDATE campaign_enrollments SET status = 'stopped', stop_reason = ${reason},
        ended_at = clock_timestamp(), version = version + 1, updated_at = clock_timestamp()
      WHERE id = ${enrollment.id}::uuid AND status = 'active'`);
  return reason;
}
