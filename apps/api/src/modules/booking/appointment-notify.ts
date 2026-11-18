// S4-11a; US-BKG-13; permissions.md §7.2.6; CLAUDE.md invariants 1, 2, 7: the durable
// `appointment.notify` job (queue `reminder`). Enqueued in the appointment's own transaction (no
// Redis I/O before commit). The runner re-reads the appointment in job.inTenant, checks the state
// the kind is about NOW, computes the recipients with each user's CURRENT permissions and the
// API's own scope query (appointmentScopeWhere, never by hand), then writes `notifications`
// (conversation_id NULL, ref_id = the appointment) and rings the bell. Ids and the kind only: no
// customer name, service or note is read, logged or queued; no audit. Proposal time is read only
// for the notification dedupe key, never placed in job data.
import { scopeOf } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue, type JobHandlers, type JobRunner } from '../../platform/queue/index.js';
import { NOTIFICATIONS_CHANGED_EVENT, writeChatEvent } from '../chat/chat-events.js';
import { enqueueNotificationPush } from '../chat/notifications/notifications.repository.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { appointmentScopeWhere } from './appointment-scope.js';

export type AppointmentNotifyKind =
  | 'appointment_pending'
  | 'appointment_pending_overdue'
  | 'appointment_assigned'
  | 'appointment_proposal_failed';

export const APPOINTMENT_NOTIFY_RECIPIENTS_MAX = 200;
/** Hard bound on the candidates one job examines (each costs a permission read). */
export const APPOINTMENT_NOTIFY_CANDIDATES_MAX = 2000;
const PAGE = 100;
/** notifications.changed takes at most this many users per event. */
const BELL_BATCH = 50;

export type NotifyAppointment = {
  readonly id: string;
  readonly branchId: string;
  readonly customerId: string;
};

/** `mark` only keeps the job idempotent per event; it defaults to the kind. */
export async function enqueueAppointmentNotify(
  tx: Tx,
  appointmentId: string,
  kind: AppointmentNotifyKind,
  mark: string = kind,
) {
  const tenant = (
    await tx.execute<{ id: string }>(sql`SELECT current_setting('app.tenant_id') AS id`)
  ).rows[0]!;
  await enqueue(
    tx,
    {
      tenantId: tenant.id,
      type: 'appointment.notify',
      version: 1,
      data: { appointmentId, kind },
    },
    undefined,
    { jobId: uuidv5(`${appointmentId.toLowerCase()}/notify/${kind}/${mark}`, uuidv5.URL) },
  );
}

/** Lower-case ids of the users who may see AND approve the appointment now, no duplicate. */
export async function appointmentNotifyRecipients(
  tx: Tx,
  appointment: NotifyAppointment,
): Promise<string[]> {
  const assigned = sql`EXISTS (SELECT 1 FROM customer_assignees a
    WHERE a.tenant_id = u.tenant_id AND a.user_id = u.id AND a.customer_id = COALESCE(
      (SELECT c.merged_into_id FROM customers c
        WHERE c.tenant_id = u.tenant_id AND c.id = ${appointment.customerId}::uuid),
      ${appointment.customerId}::uuid))`;
  const found = new Set<string>();
  let after: string | undefined;
  let examined = 0;
  while (
    found.size < APPOINTMENT_NOTIFY_RECIPIENTS_MAX &&
    examined < APPOINTMENT_NOTIFY_CANDIDATES_MAX
  ) {
    const next = after === undefined ? sql`true` : sql`u.id > ${after}::uuid`;
    const limit = Math.min(PAGE, APPOINTMENT_NOTIFY_CANDIDATES_MAX - examined);
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT u.id::text AS id FROM users u
      WHERE u.status = 'active' AND ${next}
        AND (${assigned} OR EXISTS (SELECT 1 FROM user_branch_roles r
          WHERE r.tenant_id = u.tenant_id AND r.user_id = u.id))
      ORDER BY u.id LIMIT ${limit}`);
    for (const row of rows) {
      examined += 1;
      after = row.id;
      if (found.size === APPOINTMENT_NOTIFY_RECIPIENTS_MAX) break;
      const userId = row.id.toLowerCase();
      if (found.has(userId)) continue;
      const loaded = await loadEffectivePermissions(tx, userId);
      if (loaded === undefined) continue;
      const view = scopeOf(loaded.effective, 'appointment.view');
      const approve = scopeOf(loaded.effective, 'appointment.approve');
      if (view === undefined || approve === undefined) continue;
      const seen = await tx.execute(sql`SELECT 1 FROM appointments a
        WHERE a.id = ${appointment.id}::uuid
          AND ${appointmentScopeWhere({ userId, scope: view })}
          AND ${appointmentScopeWhere({ userId, scope: approve })}`);
      if (seen.rows.length === 1) found.add(userId);
    }
    if (rows.length < limit) break;
  }
  return [...found];
}

type CurrentAppointment = NotifyAppointment & {
  performerUserId: string | null;
  proposedStartsAt: string | null;
};

async function performerRecipient(tx: Tx, appointment: CurrentAppointment): Promise<string[]> {
  const userId = appointment.performerUserId;
  if (userId === null) return [];
  const active = await tx.execute(
    sql`SELECT 1 FROM users WHERE id=${userId}::uuid AND status='active'`,
  );
  if (!active.rows.length) return [];
  const loaded = await loadEffectivePermissions(tx, userId);
  const view = loaded && scopeOf(loaded.effective, 'appointment.view');
  if (!view) return [];
  const seen = await tx.execute(sql`SELECT 1 FROM appointments a WHERE a.id=${appointment.id}::uuid
    AND ${appointmentScopeWhere({ userId, scope: view })}`);
  return seen.rows.length === 1 ? [userId] : [];
}

/** The appointment when its state still matches what the kind announces, else null. */
async function readCurrent(
  tx: Tx,
  id: string,
  kind: AppointmentNotifyKind,
): Promise<CurrentAppointment | null> {
  const overdue =
    kind === 'appointment_pending_overdue' ? sql`AND clock_timestamp() < starts_at` : sql``;
  const state =
    kind === 'appointment_assigned'
      ? sql`status IN ('confirmed','checked_in','in_progress') AND performer_user_id IS NOT NULL`
      : kind === 'appointment_proposal_failed'
        ? sql`status = 'proposed' AND proposed_starts_at IS NOT NULL`
        : sql`status = 'pending'`;
  const { rows } = await tx.execute<CurrentAppointment>(sql`SELECT id::text AS id,
      branch_id::text AS "branchId", customer_id::text AS "customerId",
      performer_user_id::text AS "performerUserId", proposed_starts_at AS "proposedStartsAt"
    FROM appointments WHERE id = ${id}::uuid AND ${state} ${overdue}`);
  return rows[0] ?? null;
}

async function notifyAppointment(tx: Tx, id: string, kind: AppointmentNotifyKind) {
  const appointment = await readCurrent(tx, id, kind);
  if (appointment === null) return;
  const recipients =
    kind === 'appointment_assigned'
      ? await performerRecipient(tx, appointment)
      : await appointmentNotifyRecipients(tx, appointment);
  const suffix =
    kind === 'appointment_assigned'
      ? `:${appointment.performerUserId}`
      : kind === 'appointment_proposal_failed'
        ? `:${new Date(appointment.proposedStartsAt!).toISOString()}`
        : '';
  const notified: string[] = [];
  for (const userId of recipients) {
    const inserted = await tx.execute<{
      id: string;
    }>(sql`INSERT INTO notifications (id, tenant_id, user_id, kind,
        conversation_id, ref_id, dedupe_key)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${userId}::uuid, ${kind},
        NULL, ${id}::uuid, ${`${kind}:${id}${suffix}`})
      ON CONFLICT (tenant_id, user_id, dedupe_key) DO NOTHING RETURNING id::text AS id`);
    if (inserted.rowCount === 1) {
      await enqueueNotificationPush(tx, inserted.rows[0]!.id);
      notified.push(userId);
    }
  }
  for (let i = 0; i < notified.length; i += BELL_BATCH) {
    await writeChatEvent(tx, NOTIFICATIONS_CHANGED_EVENT, {
      userIds: notified.slice(i, i + BELL_BATCH),
    });
  }
}

const runner: JobRunner = {
  async run(data, job) {
    const id = String(data.appointmentId).toLowerCase();
    const kind = data.kind as AppointmentNotifyKind;
    if (
      ![
        'appointment_pending',
        'appointment_pending_overdue',
        'appointment_assigned',
        'appointment_proposal_failed',
      ].includes(kind)
    )
      return;
    await job.inTenant((tx) => notifyAppointment(tx, id, kind));
  },
};

/** The handlers of the `reminder` queue (worker.module.ts WORKER_REGISTRATIONS). */
export function createAppointmentNotifyHandlers(): JobHandlers {
  return { 'appointment.notify': { 1: runner } };
}
