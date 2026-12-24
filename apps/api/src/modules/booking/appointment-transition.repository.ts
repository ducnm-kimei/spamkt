import { sql, type SQL } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuid } from 'uuid';
import {
  APPOINTMENT_AUTO_NO_SHOW_REASON_CODE,
  APPOINTMENT_EXPIRED_REASON_CODE,
  canTransition,
  isSystemPastDueTransition,
  type AppointmentStatus,
} from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { projection, fail, type Row } from './appointment-write.repository.js';
import type { TRANSITION_REASON_CODES } from './appointment-transition-dto.js';
import { queueAppointmentNotice, rejectNoticeReason } from './appointment-notice.js';
import { enqueueAppointmentNotify } from './appointment-notify.js';
import { enqueueAppointmentReminder } from './appointment-reminder.job.js';
import { enqueueCustomerPushForStatus } from '../portal/push/customer-push.job.js';
import { skipPendingReminders } from './appointment-reminder.repository.js';
export async function loadForTransition(tx: Tx, id: string, scope: SQL) {
  return (
    await tx.execute<Row>(sql`SELECT ${projection},branch_id::text AS "branchId",service_id::text AS "serviceId",customer_id::text AS "customerId"
    FROM appointments a WHERE id=${id}::uuid AND ${scope}
    AND EXISTS (SELECT 1 FROM branches b WHERE b.id=a.branch_id AND b.status='active') FOR UPDATE`)
  ).rows[0];
}
type Input = {
  row: Row;
  to: AppointmentStatus;
  version: number;
  actor:
    | { kind: 'user'; id: string }
    | { kind: 'system' }
    | { kind: 'anonymous' }
    | { kind: 'customer'; id: string };
  reasonCode?: (typeof TRANSITION_REASON_CODES)[number];
  reason?: string;
  allocation?: {
    performerUserId: string | null;
    resourceId: string | null;
    blockedUntil: string | number;
  };
  /** False cancels/changes the state without notifying the customer. Defaults to true. */
  notifyCustomer?: boolean;
  context?: AuditContext;
};
/** The only transition write: CAS, history, event and audit share the caller's transaction. */
export async function applyTransition(tx: Tx, audit: AuditWriter, input: Input) {
  const {
    row,
    to,
    version,
    actor,
    reasonCode,
    reason,
    allocation,
    notifyCustomer = true,
    context,
  } = input;
  if (row.version !== version) throw fail(409, 'VERSION_CONFLICT');
  // S28-06: the past-due edges and their two reason codes belong to the system alone.
  const systemPastDue =
    actor.kind === 'system' && isSystemPastDueTransition(row.status, to, reasonCode);
  const systemOnlyCode =
    reasonCode === APPOINTMENT_EXPIRED_REASON_CODE ||
    reasonCode === APPOINTMENT_AUTO_NO_SHOW_REASON_CODE;
  if ((!canTransition(row.status, to) && !systemPastDue) || (systemOnlyCode && !systemPastDue))
    throw fail(409, 'INVALID_TRANSITION');
  // Use row.endsAt, not row.blockedUntil: current configuration decides the cleanup time.
  const blockedUntil = new Date(
    Math.max(
      new Date(row.endsAt).getTime(),
      new Date(allocation ? allocation.blockedUntil : row.blockedUntil).getTime(),
    ),
  );
  const fieldCodes: ('performer' | 'resource')[] = [];
  if (allocation && allocation.performerUserId !== row.performerUserId)
    fieldCodes.push('performer');
  if (allocation && allocation.resourceId !== row.resourceId) fieldCodes.push('resource');
  const saved = (
    await tx.execute<Row>(sql`UPDATE appointments SET status=${to},version=version+1,updated_at=clock_timestamp(),
    performer_user_id=${allocation ? allocation.performerUserId : row.performerUserId},
    resource_id=${allocation ? allocation.resourceId : row.resourceId},
    blocked_until=${blockedUntil}
    WHERE id=${row.id} AND version=${version} AND status=${row.status} RETURNING ${projection}`)
  ).rows[0];
  if (!saved) throw fail(409, 'VERSION_CONFLICT');
  if (row.status === 'confirmed' && to !== 'confirmed')
    await skipPendingReminders(tx, row.id, 'not_confirmed');
  await tx.execute(sql`INSERT INTO appointment_status_history(id,tenant_id,appointment_id,from_status,to_status,actor_kind,actor_user_id,reason_code,reason)
    VALUES (${uuid()},current_setting('app.tenant_id')::uuid,${row.id},${row.status},${to},${actor.kind === 'anonymous' ? 'customer' : actor.kind},${actor.kind === 'user' ? actor.id : null},${reasonCode ?? null},${reason ?? null})`);
  await tx.execute(sql`INSERT INTO outbox_events(id,tenant_id,event_type,payload_version,payload)
    VALUES (${uuidv5(`${row.id.toLowerCase()}/${to}`, uuidv5.URL)},current_setting('app.tenant_id')::uuid,${'appointment.' + to},1,${JSON.stringify(
      to === 'completed'
        ? {
            appointmentId: row.id,
            customerId: row.customerId,
            serviceId: row.serviceId,
            branchId: row.branchId,
          }
        : { appointmentId: row.id },
    )}::jsonb) ON CONFLICT DO NOTHING`);
  const performerId = allocation ? allocation.performerUserId : row.performerUserId;
  if (to === 'confirmed' && performerId !== null)
    await enqueueAppointmentNotify(
      tx,
      row.id,
      'appointment_assigned',
      `${performerId}:${saved.version}`,
    );
  // Q-41: the customer notice shares this transaction (proposals: transition service, it alone
  // holds the one-time link token).
  if (notifyCustomer && (to === 'confirmed' || to === 'rejected'))
    await queueAppointmentNotice(tx, {
      appointmentId: row.id,
      kind: to,
      ...(to === 'rejected' ? { reason: rejectNoticeReason(reasonCode) } : {}),
    });
  if (notifyCustomer) await enqueueCustomerPushForStatus(tx, row.id, to, saved.version);
  if (to === 'confirmed')
    await enqueueAppointmentReminder(tx, row.id, saved.startsAt, saved.version);
  await audit.record(tx, {
    action: 'appointment.status_changed',
    actor,
    objectId: row.id,
    after: {
      from: row.status as AppointmentStatus,
      to,
      ...(reasonCode ? { reasonCode } : {}),
      ...(fieldCodes.length ? { fieldCodes } : {}),
    },
    ...(context ? { context } : {}),
  });
  return saved;
}
