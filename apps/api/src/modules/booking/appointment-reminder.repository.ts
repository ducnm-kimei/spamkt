import {
  decideReminderSend,
  effectiveBookingSettings,
  planReminder,
  REMINDER_KINDS,
  REMINDER_LEAD_MS,
  type AppointmentStatus,
  type ReminderKind,
  type ReminderSkipReason,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { isCustomerOptedOut } from '../customer/opt-out.repository.js';
import { enqueueCustomerPush } from '../portal/push/customer-push.job.js';
import { queueReminderNotice } from './appointment-notice.js';

const audit = new AuditWriter();
type Reminder = { id: string; kind: ReminderKind; dueAt: Date | string };
type SkipReason =
  ReminderSkipReason | 'rescheduled' | 'no_conversation' | 'channel_removed' | 'opted_out';
type ReminderResultStatus = 'scheduled' | 'queued' | 'sent' | 'failed' | 'skipped';
const record = (tx: Tx, id: string, row: Pick<Reminder, 'id' | 'kind'>, reasonCode?: SkipReason) =>
  audit.record(tx, {
    action: reasonCode ? 'appointment_reminder.skipped' : 'appointment_reminder.queued',
    actor: { kind: 'system' },
    objectId: id,
    after: { kind: row.kind, reminderId: row.id, ...(reasonCode ? { reasonCode } : {}) },
  });

export async function skipPendingReminders(
  tx: Tx,
  appointmentId: string,
  reason: 'rescheduled' | 'not_confirmed',
  keepStartsAt?: string,
): Promise<void> {
  const keepStart =
    keepStartsAt === undefined
      ? sql``
      : sql`AND starts_at <> ${new Date(keepStartsAt)}::timestamptz`;
  const skipped = (
    await tx.execute<Reminder & { reason: SkipReason }>(sql`
      UPDATE appointment_reminders SET status='skipped',reason_code=${reason},
        updated_at=clock_timestamp()
      WHERE appointment_id=${appointmentId}::uuid AND status='queued' AND outbound_message_id IS NULL
        ${keepStart}
      RETURNING id::text,kind,reason_code AS reason`)
  ).rows;
  for (const row of skipped) await record(tx, appointmentId, row, row.reason);
}

export async function listReminders(
  tx: Tx,
  appointmentId: string,
  startsAt: string | Date,
): Promise<
  {
    kind: ReminderKind;
    status: ReminderResultStatus;
    reasonCode: string | null;
    dueAt: string;
    sentAt: string | null;
  }[]
> {
  const rows = (
    await tx.execute<{
      kind: ReminderKind;
      status: string;
      reasonCode: string | null;
      dueAt: Date | string;
      outboundMessageId: string | null;
      sendStatus: string | null;
      sentAt: Date | string | null;
    }>(sql`
      SELECT r.kind,r.status,r.reason_code AS "reasonCode",r.due_at AS "dueAt",
        r.outbound_message_id::text AS "outboundMessageId",m.send_status AS "sendStatus",
        m.sent_at AS "sentAt"
      FROM appointment_reminders r
      LEFT JOIN messages m ON m.tenant_id=r.tenant_id AND m.id=r.outbound_message_id
      WHERE r.appointment_id=${appointmentId}::uuid AND r.starts_at=${startsAt}::timestamptz
      ORDER BY r.due_at,r.kind`)
  ).rows;
  return rows.map((row) => {
    const status: ReminderResultStatus =
      row.status === 'skipped'
        ? 'skipped'
        : row.status === 'queued' && row.outboundMessageId === null
          ? 'scheduled'
          : row.sendStatus === 'sent'
            ? 'sent'
            : row.sendStatus === 'failed'
              ? 'failed'
              : 'queued';
    return {
      kind: row.kind,
      status,
      reasonCode: status === 'skipped' ? row.reasonCode : null,
      dueAt: new Date(row.dueAt).toISOString(),
      sentAt: status === 'sent' && row.sentAt !== null ? new Date(row.sentAt).toISOString() : null,
    };
  });
}

/** Appointment lock serializes planning, transitions and concurrent scans under tenant RLS. */
export async function processAppointmentReminders(
  tx: Tx,
  id: string,
  startsAt: string,
  nowMs?: number,
): Promise<number | null> {
  const row = (
    await tx.execute<{
      status: AppointmentStatus;
      startsAt: Date | string;
      customerId: string;
      branchId: string;
      settings: unknown;
      now: number;
    }>(sql`SELECT status,starts_at AS "startsAt",customer_id::text AS "customerId",
      branch_id::text AS "branchId",(SELECT settings FROM tenants
        WHERE id=current_setting('app.tenant_id')::uuid) AS settings,
      (extract(epoch FROM clock_timestamp())*1000)::float8 AS now
    FROM appointments WHERE id=${id}::uuid FOR UPDATE`)
  ).rows[0];
  if (!row) return null;
  const now = nowMs ?? row.now;
  const appointmentStartsAt = new Date(row.startsAt).getTime();
  const start = new Date(appointmentStartsAt).toISOString();
  await skipPendingReminders(tx, id, 'rescheduled', start);
  if (row.status !== 'confirmed') await skipPendingReminders(tx, id, 'not_confirmed');
  if (row.status !== 'confirmed' || appointmentStartsAt !== Date.parse(startsAt)) return null;
  const settings = effectiveBookingSettings(row.settings);
  for (const kind of REMINDER_KINDS) {
    const plan = planReminder({
      kind,
      enabled: settings.reminders[kind],
      status: row.status,
      appointmentStartsAt,
      now,
    });
    const reason = plan.action === 'skip' ? plan.reasonCode : null;
    const dueAt =
      plan.action === 'send' ? plan.dueAt : appointmentStartsAt - REMINDER_LEAD_MS[kind];
    // due_at is immutable to spa_app. A prior queued plan for this same start has the
    // same deterministic due time; only revive it when the current plan still permits sending.
    const changed = (
      await tx.execute<
        Reminder & { reason: SkipReason | null }
      >(sql`INSERT INTO appointment_reminders
      (id,tenant_id,branch_id,appointment_id,kind,starts_at,due_at,status,reason_code)
      VALUES (${uuid()},current_setting('app.tenant_id')::uuid,${row.branchId}::uuid,${id}::uuid,
        ${kind},${start}::timestamptz,${new Date(dueAt)},${reason ? 'skipped' : 'queued'},${reason})
      ON CONFLICT ON CONSTRAINT appointment_reminders_dedupe_key DO UPDATE
        SET status='queued',reason_code=NULL,updated_at=clock_timestamp()
        WHERE appointment_reminders.status='skipped'
          AND appointment_reminders.reason_code IN ('rescheduled','not_confirmed')
          AND appointment_reminders.outbound_message_id IS NULL
          AND EXCLUDED.status='queued' AND appointment_reminders.due_at=EXCLUDED.due_at
      RETURNING id::text,kind,reason_code AS reason`)
    ).rows[0];
    if (changed?.reason) await record(tx, id, changed, changed.reason);
  }
  const due = (
    await tx.execute<Reminder>(sql`SELECT id::text,kind,due_at AS "dueAt"
    FROM appointment_reminders WHERE appointment_id=${id}::uuid AND starts_at=${start}::timestamptz
      AND status='queued' AND outbound_message_id IS NULL AND due_at<=to_timestamp(${now}/1000.0)
    ORDER BY due_at FOR UPDATE SKIP LOCKED`)
  ).rows;
  for (const r of due) {
    let reason: SkipReason | undefined;
    const decision = decideReminderSend({
      appointmentStartsAt,
      now,
      dueAt: new Date(r.dueAt).getTime(),
    });
    if (!settings.reminders[r.kind]) reason = 'kind_disabled';
    else if (typeof decision === 'object') reason = decision.skip;
    else if (decision === 'wait') continue;
    else if (await isCustomerOptedOut(tx, row.customerId)) reason = 'opted_out';
    else {
      await enqueueCustomerPush(tx, id, 'appointment_reminder', r.id);
      const notice = await queueReminderNotice(tx, {
        appointmentId: id,
        kind: r.kind,
        reminderId: r.id,
      });
      if (notice.queued) {
        await tx.execute(sql`UPDATE appointment_reminders SET outbound_message_id=${notice.messageId}::uuid,
          updated_at=clock_timestamp() WHERE id=${r.id}::uuid`);
        await record(tx, id, r);
        continue;
      }
      if (notice.reason === 'replayed' || notice.reason === 'pending_lookup') continue;
      reason = notice.reason === 'channel_removed' ? 'channel_removed' : 'no_conversation';
    }
    await tx.execute(sql`UPDATE appointment_reminders SET status='skipped',reason_code=${reason},
      updated_at=clock_timestamp() WHERE id=${r.id}::uuid`);
    await record(tx, id, r, reason);
  }
  const next = (
    await tx.execute<{ delay: number | null }>(sql`SELECT
    (extract(epoch FROM min(due_at))*1000-${now})::float8 AS delay FROM appointment_reminders
    WHERE appointment_id=${id}::uuid AND starts_at=${start}::timestamptz
      AND status='queued' AND outbound_message_id IS NULL`)
  ).rows[0]!;
  return next.delay;
}
