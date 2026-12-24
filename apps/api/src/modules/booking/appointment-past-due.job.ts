// S28-06; owner decision 22/12/2026 (Q-97): per tenant, close the appointments whose day
// (Asia/Ho_Chi_Minh) has ended, as `system` and without telling the customer. Archived branches and
// suspended tenants are included: this is bookkeeping, not a staff or customer action.
import { pastDueCutoffMs, SYSTEM_PAST_DUE_TRANSITIONS, type PastDueStatus } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import { withTenant } from '../../platform/db/index.js';
import { enqueue, type JobHandlers } from '../../platform/queue/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { pastDueWhere } from './appointment-past-due.js';
import { applyTransition } from './appointment-transition.repository.js';
import { projection, type Row } from './appointment-write.repository.js';
import { releaseBookingHold } from './hold.repository.js';

export const APPOINTMENT_PAST_DUE_JOB = 'booking.appointment_past_due';
export const APPOINTMENT_PAST_DUE_BATCH = 500;
const NAMESPACE = '9c3f2a51-7d84-4b6e-a1c9-5e0f8b2d6a34';
export const appointmentPastDueJobId = (tenantId: string, bucket: number) =>
  uuidv5(`${tenantId.toLowerCase()}/past-due/${bucket}`, NAMESPACE);
const request = (tenantId: string) =>
  ({ tenantId, type: APPOINTMENT_PAST_DUE_JOB, version: 1, data: {} }) as const;
const audit = new AuditWriter();

/** At most one job per tenant and 900 s of the database clock; false when it already exists. */
export async function enqueueAppointmentPastDue(tenantId: string): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const { bucket } = (
      await tx.execute<{ bucket: number }>(
        sql`SELECT floor(extract(epoch FROM clock_timestamp())/900)::bigint::float8 AS bucket`,
      )
    ).rows[0]!;
    const jobId = appointmentPastDueJobId(tenantId, bucket);
    return (await enqueue(tx, request(tenantId), undefined, { jobId })).enqueued;
  });
}

export function appointmentPastDueHandlers(batch = APPOINTMENT_PAST_DUE_BATCH): JobHandlers {
  return {
    [APPOINTMENT_PAST_DUE_JOB]: {
      1: {
        async handle(tx, _data, job) {
          const { now } = (
            await tx.execute<{ now: number }>(
              sql`SELECT (extract(epoch FROM clock_timestamp())*1000)::float8 AS now`,
            )
          ).rows[0]!;
          const cutoff = new Date(pastDueCutoffMs(now));
          // Not loadForTransition: no branch filter or staff scope, and locked rows wait a round.
          const rows = (
            await tx.execute<Row>(sql`SELECT ${projection},
              branch_id::text AS "branchId",service_id::text AS "serviceId",customer_id::text AS "customerId"
              FROM appointments a WHERE ${pastDueWhere(cutoff)}
              ORDER BY a.starts_at, a.id LIMIT ${batch} FOR UPDATE SKIP LOCKED`)
          ).rows;
          for (const row of rows) {
            const edge = SYSTEM_PAST_DUE_TRANSITIONS[row.status as PastDueStatus];
            await applyTransition(tx, audit, {
              row,
              to: edge.to,
              version: row.version,
              actor: { kind: 'system' },
              reasonCode: edge.reasonCode,
              notifyCustomer: false,
            });
            if (row.status === 'proposed') await releaseBookingHold(tx, row.id, 'proposal');
          }
          if (rows.length === batch)
            await enqueue(tx, request(job.tenantId), undefined, {
              jobId: uuidv5(`${job.jobId.toLowerCase()}/next`, NAMESPACE),
            });
        },
      },
    },
  };
}
export const APPOINTMENT_PAST_DUE_HANDLERS = appointmentPastDueHandlers();
