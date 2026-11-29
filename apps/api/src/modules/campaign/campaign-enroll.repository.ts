// S7-08b; erd.md decisions 42, 50, 51. Appointment event and tick reconciliation share this
// transaction-level enrollment path so customer lineage, running history and uniqueness agree.
import {
  appointmentSourceMatches,
  CAMPAIGN_LIMITS,
  enrollmentSourceKey,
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
    ? value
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
    !appointmentSourceMatches(source, {
      branchId: target.branchId,
      serviceIds: serviceIdsOf(target.serviceIds),
    }) ||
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

/** Returns a bounded, oldest-completion-first reconciliation window for one running campaign tick. */
export async function appointmentCandidates(
  tx: Tx,
  campaignId: string,
  now: number,
  limit = 200,
): Promise<string[]> {
  const campaign = await tx.execute<{ branchId: string; trigger: Trigger }>(sql`SELECT
      branch_id::text AS "branchId", trigger FROM campaigns WHERE id = ${campaignId}::uuid`);
  const row = campaign.rows[0];
  if (row?.trigger?.type !== 'appointment_completed' || row.trigger.delayMinutes === undefined)
    return [];
  const windowStart = now - row.trigger.delayMinutes * 60_000 - 86_400_000;
  const serviceFilter =
    row.trigger.serviceIds === null || row.trigger.serviceIds === undefined
      ? sql``
      : sql`AND a.service_id = ANY(${sql.param(row.trigger.serviceIds)}::uuid[])`;
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT a.id::text AS id
    FROM appointments a
    JOIN LATERAL (SELECT max(h.created_at) AS completed_at
      FROM appointment_status_history h
      WHERE h.appointment_id = a.id AND h.to_status = 'completed') history ON true
    WHERE a.branch_id = ${row.branchId}::uuid AND a.status = 'completed'
      AND a.starts_at >= ${iso(windowStart)}::timestamptz - interval '1 day'
      AND history.completed_at >= ${iso(windowStart)}::timestamptz
      AND history.completed_at <= ${iso(now)}::timestamptz
      ${serviceFilter}
      AND NOT EXISTS (SELECT 1 FROM campaign_enrollments e
        WHERE e.campaign_id = ${campaignId}::uuid AND e.appointment_id = a.id)
    ORDER BY history.completed_at, a.id LIMIT ${limit}`);
  return rows.map(({ id }) => id);
}
