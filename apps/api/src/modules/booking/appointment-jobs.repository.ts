import { effectiveSlaMinutes, PROPOSAL_EXPIRED_REASON_CODE } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue } from '../../platform/queue/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { enqueueAppointmentNotify } from './appointment-notify.js';
import { applyTransition } from './appointment-transition.repository.js';
import { projection, type Row } from './appointment-write.repository.js';
import { releaseBookingHold } from './hold.repository.js';

const audit = new AuditWriter();
const jobId = (id: string, mark: string) => uuidv5(`${id.toLowerCase()}/${mark}`, uuidv5.URL);
const tenantOf = async (tx: Tx) =>
  (await tx.execute<{ id: string }>(sql`SELECT current_setting('app.tenant_id') AS id`)).rows[0]!
    .id;

/** Enqueued in the appointment transaction: no Redis I/O and no job before commit. */
export async function enqueueProposalExpiry(tx: Tx, appointmentId: string, startsAt: string) {
  const proposedStartsAt = new Date(startsAt).toISOString();
  await enqueue(
    tx,
    {
      tenantId: await tenantOf(tx),
      type: 'booking.proposal_expiry',
      version: 1,
      data: { appointmentId, proposedStartsAt },
    },
    undefined,
    { jobId: jobId(appointmentId, proposedStartsAt) },
  );
}

/** Shared by staff creation and S4-09c public request creation. */
export async function enqueuePendingOverdue(tx: Tx, appointmentId: string) {
  await enqueue(
    tx,
    {
      tenantId: await tenantOf(tx),
      type: 'booking.pending_overdue',
      version: 1,
      data: { appointmentId },
    },
    undefined,
    { jobId: jobId(appointmentId, 'pending_overdue') },
  );
}

/** Return the next delay, or null when done. Lock before checking the mark and DB clock. */
export async function expireProposal(tx: Tx, id: string, proposedStartsAt: string) {
  // System expiry must also run for archived branches; staff visibility is not a job scope.
  const row = (
    await tx.execute<Row>(sql`SELECT ${projection},
    branch_id::text AS "branchId",service_id::text AS "serviceId",customer_id::text AS "customerId"
    FROM appointments WHERE id=${id}::uuid FOR UPDATE`)
  ).rows[0];
  if (!row || row.status !== 'proposed') return null;
  const timing = (
    await tx.execute<{ same: boolean; dueInMs: number }>(sql`SELECT
    proposed_starts_at=${proposedStartsAt}::timestamptz AS same,
    greatest(0,ceil(extract(epoch FROM (proposed_starts_at-clock_timestamp()))*1000))::float8 AS "dueInMs"
    FROM appointments WHERE id=${id}::uuid`)
  ).rows[0]!;
  if (!timing.same) return null;
  if (timing.dueInMs > 0) return timing.dueInMs;
  await applyTransition(tx, audit, {
    row,
    to: 'cancelled',
    version: row.version,
    actor: { kind: 'system' },
    reasonCode: PROPOSAL_EXPIRED_REASON_CODE,
  });
  await releaseBookingHold(tx, id, 'proposal');
  return null;
}

/** Re-read tenant SLA every round; serialize the due event with appointment transitions. */
export async function alertPendingOverdue(tx: Tx, id: string) {
  const row = (
    await tx.execute<{ status: string }>(sql`SELECT status FROM appointments
    WHERE id=${id}::uuid FOR UPDATE`)
  ).rows[0];
  if (!row || row.status !== 'pending') return null;
  const tenant = (
    await tx.execute<{ settings: unknown }>(sql`SELECT settings FROM tenants
    WHERE id=current_setting('app.tenant_id')::uuid`)
  ).rows[0]!;
  const minutes = effectiveSlaMinutes(tenant.settings);
  if (minutes === null) return null;
  const eventId = jobId(id, 'pending_overdue/event');
  const timing = (
    await tx.execute<{ pastStart: boolean; notified: boolean; dueInMs: number }>(sql`SELECT
    clock_timestamp()>=starts_at AS "pastStart",
    EXISTS (SELECT 1 FROM outbox_events WHERE id=${eventId}::uuid) AS notified,
    greatest(0,ceil(extract(epoch FROM (created_at+make_interval(mins => ${minutes})-clock_timestamp()))*1000))::float8 AS "dueInMs"
    FROM appointments WHERE id=${id}::uuid`)
  ).rows[0]!;
  if (timing.pastStart || timing.notified) return null;
  if (timing.dueInMs > 0) return timing.dueInMs;
  // Check the start boundary again in the insert, since it can pass within this transaction.
  const inserted =
    await tx.execute(sql`INSERT INTO outbox_events(id,tenant_id,event_type,payload_version,payload)
    SELECT ${eventId}::uuid,tenant_id,'appointment.pending_overdue',1,
      jsonb_build_object('appointmentId',id::text) FROM appointments
    WHERE id=${id}::uuid AND status='pending' AND clock_timestamp()<starts_at
      AND created_at+make_interval(mins => ${minutes})<=clock_timestamp()
    ON CONFLICT DO NOTHING`);
  if (inserted.rowCount === 1)
    await enqueueAppointmentNotify(tx, id, 'appointment_pending_overdue');
  return null;
}
