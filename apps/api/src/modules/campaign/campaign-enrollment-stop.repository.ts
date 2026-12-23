// S7-10b; erd.md decisions 42 and 52. Called after campaigns -> customer -> enrollment locks.
// All other reads are lock-free and tenant-scoped by the caller's withTenant transaction.
import {
  buildSegmentWhere,
  decideEnrollmentStop,
  packageStillDue,
  parsePackageSourceKey,
  parseSegmentFilter,
  utcMsToLocal,
  type EnrollmentStopReason,
  type EnrollmentTriggerType,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { isCustomerOptedOut } from '../customer/opt-out.repository.js';
import { COUNTS_AS_SENT } from './campaign-feed.repository.js';
import { whereFragment } from './segment-preview.repository.js';

const milliseconds = (column: string) => sql.raw(`(extract(epoch FROM ${column}) * 1000)::float8`);

/** Stops an active enrollment and its pending steps atomically; queued jobs settle at send time. */
export async function stopEnrollment(
  tx: Tx,
  enrollmentId: string,
  reason: EnrollmentStopReason,
  campaignId: string,
): Promise<void> {
  const { rowCount } = await tx.execute(sql`UPDATE campaign_enrollments
    SET status = 'stopped', stop_reason = ${reason}, ended_at = clock_timestamp(),
        version = version + 1, updated_at = clock_timestamp()
    WHERE id = ${enrollmentId}::uuid AND campaign_id = ${campaignId}::uuid AND status = 'active'`);
  if ((rowCount ?? 0) === 0) return;
  await tx.execute(sql`UPDATE campaign_recipients
    SET status = 'skipped', reason_code = ${reason}, decided_at = clock_timestamp(),
        updated_at = clock_timestamp()
    WHERE campaign_id = ${campaignId}::uuid AND enrollment_id = ${enrollmentId}::uuid
      AND status = 'pending'`);
}

/** Whether another recipient of this exact campaign step may already have reached Zalo through
 * another profile in the recipient's merged lineage within the weekly cap window (decision 42). */
export async function lineageStepAlreadyReached(
  tx: Tx,
  input: {
    campaignId: string;
    customerId: string;
    stepNo: number;
    recipientId: string;
    now: number;
  },
): Promise<boolean> {
  const { rows } = await tx.execute<{ found: boolean }>(sql`WITH RECURSIVE lineage(id) AS (
      SELECT coalesce(c.merged_into_id, c.id) FROM customers c
      WHERE c.id = ${input.customerId}::uuid
      UNION
      SELECT c.id FROM customers c JOIN lineage l ON c.merged_into_id = l.id
    )
    SELECT EXISTS (
      SELECT 1 FROM campaign_recipients r
      WHERE r.campaign_id = ${input.campaignId}::uuid
        AND r.step_no = ${input.stepNo}
        AND r.customer_id IN (SELECT id FROM lineage)
        AND r.customer_id <> ${input.customerId}::uuid
        AND r.message_id IS NOT NULL AND ${COUNTS_AS_SENT('r.')}
        AND r.queued_at >= to_timestamp(${input.now} / 1000.0) - interval '7 days'
        AND r.id <> ${input.recipientId}::uuid
    ) AS found`);
  return rows[0]?.found === true;
}

/** Evaluates one locked active enrollment against current facts, then persists any stop. */
export async function evaluateEnrollmentStop(
  tx: Tx,
  input: { campaignId: string; enrollmentId: string; customerId: string; now: number },
): Promise<EnrollmentStopReason | null> {
  const enrollmentResult = await tx.execute<{
    id: string;
    status: string;
    createdAt: number;
    sourceKey: string;
    triggerType: EnrollmentTriggerType;
    appointmentId: string | null;
    currentStep: number;
  }>(sql`SELECT id::text AS id, status, ${milliseconds('created_at')} AS "createdAt",
      source_key AS "sourceKey", trigger_type AS "triggerType",
      appointment_id::text AS "appointmentId", current_step AS "currentStep"
    FROM campaign_enrollments
    WHERE id = ${input.enrollmentId}::uuid AND campaign_id = ${input.campaignId}::uuid`);
  const enrollment = enrollmentResult.rows[0];
  if (enrollment === undefined || enrollment.status !== 'active') return null;

  const campaignResult = await tx.execute<{
    kind: string;
    endsAt: number | null;
    filterSnapshot: unknown;
    filterVersion: number | null;
    trigger: { type: string; daysBefore?: number } | null;
  }>(sql`SELECT kind, trigger, ${milliseconds('ends_at')} AS "endsAt",
      filter_snapshot AS "filterSnapshot", filter_version AS "filterVersion"
    FROM campaigns WHERE id = ${input.campaignId}::uuid`);
  const campaign = campaignResult.rows[0];
  if (campaign === undefined) return null;

  const recipientResult = await tx.execute<{ dueAt: number | null }>(sql`
    SELECT ${milliseconds('due_at')} AS "dueAt" FROM campaign_recipients
    WHERE campaign_id = ${input.campaignId}::uuid AND enrollment_id = ${input.enrollmentId}::uuid
      AND step_no = ${enrollment.currentStep}
      AND status IN ('pending', 'queued')`);
  const dueAt = recipientResult.rows[0]?.dueAt ?? null;
  const optedOut = await isCustomerOptedOut(tx, input.customerId);

  const lastSentResult = await tx.execute<{ lastSentAt: number | null }>(sql`
    SELECT ${milliseconds('message_sent_at')} AS "lastSentAt" FROM campaign_recipients
    WHERE campaign_id = ${input.campaignId}::uuid AND enrollment_id = ${input.enrollmentId}::uuid
      AND status = 'sent'
      AND message_sent_at IS NOT NULL
    ORDER BY step_no DESC LIMIT 1`);
  const lastSentAt = lastSentResult.rows[0]?.lastSentAt ?? null;
  const inboundResult = await tx.execute<{ at: number }>(sql`
    SELECT ${milliseconds('m.sent_at')} AS at FROM messages m
    WHERE m.direction = 'inbound' AND m.merged_into_id IS NULL AND m.recalled_at IS NULL
      AND m.sent_at >= (
      SELECT s.message_sent_at FROM campaign_recipients s
      WHERE s.campaign_id = ${input.campaignId}::uuid
        AND s.enrollment_id = ${input.enrollmentId}::uuid AND s.status = 'sent'
        AND s.message_sent_at IS NOT NULL
      ORDER BY s.step_no DESC LIMIT 1
    ) AND m.conversation_id = (
      SELECT s.conversation_id FROM campaign_recipients s
      WHERE s.campaign_id = ${input.campaignId}::uuid
        AND s.enrollment_id = ${input.enrollmentId}::uuid AND s.status = 'sent'
        AND s.message_sent_at IS NOT NULL
      ORDER BY s.step_no DESC LIMIT 1
    )
    ORDER BY m.sent_at DESC LIMIT 1`);
  const inboundAts = inboundResult.rows.map((row) => Number(row.at));

  const campaignLinkBookings = await tx.execute<{ at: number }>(sql`
    WITH RECURSIVE lineage(id) AS (
      SELECT coalesce(c.merged_into_id, c.id) FROM customers c WHERE c.id = ${input.customerId}::uuid
      UNION
      SELECT c.id FROM customers c JOIN lineage l ON c.merged_into_id = l.id
    )
    SELECT ${milliseconds('a.created_at')} AS at FROM appointments a
    JOIN booking_links bl ON bl.tenant_id = a.tenant_id AND bl.id = a.booking_link_id
    WHERE bl.campaign_id = ${input.campaignId}::uuid
      AND (a.customer_id IN (SELECT id FROM lineage) OR bl.customer_id IN (SELECT id FROM lineage))
      AND a.created_at >= to_timestamp(${enrollment.createdAt} / 1000.0)
    ORDER BY a.created_at DESC LIMIT 1`);
  const campaignLinkBookingAts = campaignLinkBookings.rows.map((row) => Number(row.at));

  let matchesFilter: boolean | null = null;
  if (campaign.kind === 'drip' && campaign.filterSnapshot !== null) {
    const parsed =
      typeof campaign.filterVersion === 'number'
        ? parseSegmentFilter(campaign.filterVersion, campaign.filterSnapshot)
        : { ok: false as const, code: 'UNSUPPORTED_VERSION' as const };
    if (parsed.ok) {
      const result = await tx.execute<{ matches: boolean }>(sql`
        SELECT EXISTS (SELECT 1 FROM customers c
          WHERE c.id = ${input.customerId}::uuid
            AND ${whereFragment(buildSegmentWhere(parsed.filter))}) AS matches`);
      matchesFilter = result.rows[0]?.matches === true;
    }
  }

  let sourceAppointmentStatus: string | null = null;
  if (enrollment.triggerType === 'appointment_completed' && enrollment.appointmentId !== null) {
    const result = await tx.execute<{ status: string }>(sql`SELECT status FROM appointments
      WHERE id = ${enrollment.appointmentId}::uuid`);
    sourceAppointmentStatus = result.rows[0]?.status ?? null;
  }

  let packageDue: boolean | null = null;
  if (enrollment.triggerType === 'package_expiring') {
    const source = parsePackageSourceKey(enrollment.sourceKey);
    if (source !== null) {
      const result = await tx.execute<{ status: string; expiresOn: string | null }>(sql`
        SELECT status, expires_on::text AS "expiresOn" FROM customer_packages
        WHERE id = ${source.packageId}::uuid`);
      const found = result.rows[0];
      packageDue =
        found !== undefined &&
        packageStillDue({
          ...found,
          vnToday: utcMsToLocal(input.now).date,
          daysBefore: source.daysBefore,
          // An edited and re-approved campaign keeps its enrollments: the old mark's copy is stale.
          currentMark:
            campaign.trigger?.type === 'package_expiring'
              ? (campaign.trigger.daysBefore ?? null)
              : null,
        });
    }
  }

  let newAppointmentAts: number[] = [];
  if (enrollment.triggerType === 'reactivation') {
    const result = await tx.execute<{ at: number }>(sql`
      WITH RECURSIVE lineage(id) AS (
        SELECT coalesce(c.merged_into_id, c.id) FROM customers c WHERE c.id = ${input.customerId}::uuid
        UNION
        SELECT c.id FROM customers c JOIN lineage l ON c.merged_into_id = l.id
      )
      SELECT ${milliseconds('a.created_at')} AS at FROM appointments a
      WHERE a.customer_id IN (SELECT id FROM lineage)
        AND a.created_at >= to_timestamp(${enrollment.createdAt} / 1000.0)
      ORDER BY a.created_at DESC LIMIT 1`);
    newAppointmentAts = result.rows.map((row) => Number(row.at));
  }

  const reason = decideEnrollmentStop({
    now: input.now,
    dueAt,
    campaignStatus: 'running',
    endsAt: campaign.endsAt ?? Number.MAX_SAFE_INTEGER,
    enrollment: {
      id: enrollment.id,
      createdAt: Number(enrollment.createdAt),
      sourceKey: enrollment.sourceKey,
      triggerType: enrollment.triggerType,
    },
    chainEnrollments: [],
    optedOut,
    lastSentAt: lastSentAt === null ? null : Number(lastSentAt),
    inboundAts,
    campaignLinkBookingAts,
    sourceAppointmentStatus,
    newAppointmentAts,
    matchesFilter,
    packageDue,
  });
  if (reason !== null) await stopEnrollment(tx, input.enrollmentId, reason, input.campaignId);
  return reason;
}
