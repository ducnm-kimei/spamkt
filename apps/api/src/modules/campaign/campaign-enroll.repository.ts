// S7-08b/c; erd.md decisions 42, 50, 51. Source events and tick reconciliation share this
// transaction-level enrollment path so customer lineage, running history and uniqueness agree.
import {
  appointmentSourceMatches,
  CAMPAIGN_LIMITS,
  enrollmentSourceKey,
  isNewCustomerEligible,
  NEW_CUSTOMER_SOURCES,
  packageStillDue,
  planEnrollment,
  stepDueAt,
  utcMsToLocal,
  wasRunningAt,
  type CampaignStatus,
  type EnrollmentPlan,
  type PackageExpiringMark,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';

type Trigger = {
  type: string;
  delayMinutes?: number;
  serviceIds?: string[] | null;
  daysBefore?: number;
} | null;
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
    customerId: string;
    appointmentId: string | null;
    anchorAt: number;
    now: number;
  } & (
    | { triggerType: 'appointment_completed' | 'new_customer' }
    | {
        triggerType: 'package_expiring';
        source: { packageId: string; daysBefore: PackageExpiringMark };
      }
  ),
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
    firstStep === undefined ||
    row.endsAt === null
  )
    return 'gone';
  // A package reminder is due at the moment its mark was recorded: it has no delay of its own.
  const delayMinutes = input.triggerType === 'package_expiring' ? 0 : trigger.delayMinutes;
  if (
    delayMinutes === undefined ||
    (input.triggerType === 'package_expiring' && trigger.daysBefore !== input.source.daysBefore)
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
  const sourceKey =
    input.triggerType === 'package_expiring'
      ? enrollmentSourceKey({ trigger: input.triggerType, ...input.source })
      : enrollmentSourceKey({ trigger: input.triggerType });
  const dueAt = stepDueAt(input.anchorAt, {
    delayMinutes,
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

/** Customer eligibility and primary-account conversation reach come from this tenant's DB. */
export async function enrollNewCustomer(
  tx: Tx,
  campaignId: string,
  customerId: string,
  now: number,
): Promise<EnrollmentResult> {
  // Preserve campaign -> customer lock order and check eligibility under the customer lock so a
  // concurrent merge cannot make enrollFromSource follow a now-ineligible profile to its keeper.
  const campaign = await tx.execute<{ account: string }>(sql`
    SELECT channel_account_id::text AS account FROM campaigns WHERE id = ${campaignId}::uuid FOR SHARE`);
  const target = campaign.rows[0];
  if (target === undefined) return 'gone';
  const customer = await tx.execute<{
    source: string;
    merged: boolean;
    provisional: boolean;
    hasCampaignConversation: boolean;
    created: number;
  }>(sql`SELECT source, merged_into_id IS NOT NULL AS merged, provisional,
      EXISTS (SELECT 1 FROM conversations cv
        WHERE cv.channel_account_id = ${target.account}::uuid AND cv.customer_id = ${customerId}::uuid
          AND cv.thread_type = 'user') AS "hasCampaignConversation",
      (extract(epoch FROM created_at) * 1000)::float8 AS created
    FROM customers WHERE id = ${customerId}::uuid FOR NO KEY UPDATE`);
  const source = customer.rows[0];
  if (source === undefined || !isNewCustomerEligible(source)) return 'gone';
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
    account: string;
    trigger: Trigger;
    steps: { delayDays: number }[];
  }>(sql`SELECT channel_account_id::text AS account, trigger, steps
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
    FROM customers c WHERE EXISTS (SELECT 1 FROM conversations cv
        WHERE cv.channel_account_id = ${row.account}::uuid AND cv.tenant_id = c.tenant_id
          AND cv.customer_id = coalesce(c.merged_into_id, c.id) AND cv.thread_type = 'user')
      AND c.merged_into_id IS NULL AND NOT c.provisional AND c.source IN (${sources})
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

// S31-06. A fixed fragment per mark: the column name never comes from a payload or a parameter.
const MARKED_AT: Record<PackageExpiringMark, SQL> = {
  7: sql`p.expiring_7_at`,
  1: sql`p.expiring_1_at`,
};

/** Branch rule of a package reminder: the package's own branch, or, for a package without one, a
 * direct conversation of its owner (the kept profile after a merge) on the campaign's account. */
const packageReach = (branchId: string, account: string) => sql`(p.branch_id = ${branchId}::uuid
  OR (p.branch_id IS NULL AND EXISTS (SELECT 1 FROM conversations cv
    JOIN customers owner ON owner.tenant_id = p.tenant_id AND owner.id = p.customer_id
    WHERE cv.tenant_id = p.tenant_id AND cv.channel_account_id = ${account}::uuid
      AND cv.customer_id = coalesce(owner.merged_into_id, owner.id) AND cv.thread_type = 'user')))`;

/** Re-reads the package in this tenant; the event payload is only a discovery hint. No package lock:
 * feed and send check the package again before anything reaches Zalo. */
export async function enrollPackageExpiring(
  tx: Tx,
  campaignId: string,
  packageId: string,
  now: number,
): Promise<EnrollmentResult> {
  const campaign = await tx.execute<{ branchId: string; account: string; trigger: Trigger }>(sql`
    SELECT branch_id::text AS "branchId", channel_account_id::text AS account, trigger
    FROM campaigns WHERE id = ${campaignId}::uuid FOR SHARE`);
  const target = campaign.rows[0];
  if (target?.trigger?.type !== 'package_expiring') return 'gone';
  const daysBefore = target.trigger.daysBefore;
  if (daysBefore !== 7 && daysBefore !== 1) return 'gone';
  const { rows } = await tx.execute<{
    status: string;
    customerId: string;
    expiresOn: string | null;
    markedAt: number | null;
    reachable: boolean | null;
  }>(sql`SELECT p.status, p.customer_id::text AS "customerId", p.expires_on::text AS "expiresOn",
      (extract(epoch FROM ${MARKED_AT[daysBefore]}) * 1000)::float8 AS "markedAt",
      ${packageReach(target.branchId, target.account)} AS reachable
    FROM customer_packages p WHERE p.id = ${packageId}::uuid`);
  const source = rows[0];
  if (
    source === undefined ||
    source.markedAt === null ||
    source.reachable !== true ||
    !packageStillDue({
      status: source.status,
      expiresOn: source.expiresOn,
      vnToday: utcMsToLocal(now).date,
      daysBefore,
      currentMark: daysBefore,
    })
  )
    return 'gone';
  return enrollFromSource(tx, {
    campaignId,
    triggerType: 'package_expiring',
    source: { packageId, daysBefore },
    customerId: source.customerId,
    appointmentId: null,
    anchorAt: source.markedAt,
    now,
  });
}

export type PackageCandidate = { id: string; markedAt: string };

/** One keyset page of packages marked within the last day, microseconds kept in the cursor. */
export async function packageCandidates(
  tx: Tx,
  campaignId: string,
  now: number,
  limit = 200,
  after?: PackageCandidate,
): Promise<PackageCandidate[]> {
  const campaign = await tx.execute<{ branchId: string; account: string; trigger: Trigger }>(sql`
    SELECT branch_id::text AS "branchId", channel_account_id::text AS account, trigger
    FROM campaigns WHERE id = ${campaignId}::uuid`);
  const row = campaign.rows[0];
  if (row?.trigger?.type !== 'package_expiring') return [];
  const daysBefore = row.trigger.daysBefore;
  if (daysBefore !== 7 && daysBefore !== 1) return [];
  const markedAt = MARKED_AT[daysBefore];
  const cursor =
    after === undefined
      ? sql``
      : sql`AND (${markedAt}, p.id) > (${after.markedAt}::timestamptz, ${after.id}::uuid)`;
  const { rows } = await tx.execute<PackageCandidate>(sql`SELECT p.id::text AS id,
      to_char(${markedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "markedAt"
    FROM customer_packages p
    WHERE p.status = 'active' AND ${markedAt} >= ${iso(now - 86_400_000)}::timestamptz
      AND ${markedAt} <= ${iso(now)}::timestamptz
      AND ${packageReach(row.branchId, row.account)} ${cursor}
      AND NOT EXISTS (SELECT 1 FROM campaign_enrollments e
        WHERE e.campaign_id = ${campaignId}::uuid
          AND e.source_key = 'package:' || p.id::text || ${`:${daysBefore}`}::text)
    ORDER BY ${markedAt}, p.id LIMIT ${limit}`);
  return rows;
}
