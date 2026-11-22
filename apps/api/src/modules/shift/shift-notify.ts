// S5-10a; permissions.md §7.4.5. Re-read state and permissions under tenant RLS at run time.
// The job, notifications, bell and push outbox payloads carry ids and codes only.
import { JOB_CATALOGUE, scopeOf, type EffectivePermissions } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue, type JobHandlers, type JobRunner } from '../../platform/queue/index.js';
import { NOTIFICATIONS_CHANGED_EVENT, writeChatEvent } from '../chat/chat-events.js';
import { enqueueNotificationPush } from '../chat/notifications/notifications.repository.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { shiftBranchCovered, timeOffAccess } from './shift-scope.js';

const jobData = JOB_CATALOGUE['shift.notify'].data[1];
type ShiftNotifyInput = ReturnType<typeof jobData.parse>;
const RECIPIENTS_MAX = 200;
const CANDIDATES_MAX = 2000;
const PAGE = 100;
const BELL_BATCH = 50;

export async function enqueueShiftNotify(tx: Tx, input: ShiftNotifyInput) {
  const tenant = (
    await tx.execute<{ id: string }>(sql`SELECT current_setting('app.tenant_id') AS id`)
  ).rows[0]!;
  return enqueue(
    tx,
    { tenantId: tenant.id, type: 'shift.notify', version: 1, data: input },
    undefined,
    { jobId: uuidv5(`${input.opId.toLowerCase()}/${input.kind}`, uuidv5.URL) },
  );
}

export async function announceShiftChange(
  tx: Tx,
  input: {
    branchId: string;
    userIds: readonly string[];
    fromDate: string;
    toDate: string;
    actorId: string | null;
    affectedAppointmentIds: readonly string[];
  },
) {
  const branchId = input.branchId.toLowerCase();
  const unique = (ids: readonly string[]) => [...new Set(ids.map((id) => id.toLowerCase()))].sort();
  const userIds = unique(input.userIds);
  const appointmentIds = unique(input.affectedAppointmentIds);
  const { fromDate, toDate, actorId } = input;
  const opId = uuidv7();
  const payload = JSON.stringify({ branchId, userIds, fromDate, toDate });
  await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
    VALUES (${opId}::uuid, current_setting('app.tenant_id')::uuid, 'shift.changed', 1, ${payload}::jsonb)`);

  // One job carries at most RECIPIENTS_MAX ids; longer lists are split with stable batch op ids.
  const target = { branchId, refId: branchId, actorId };
  const batches = (ids: string[]) =>
    Array.from({ length: Math.ceil(ids.length / RECIPIENTS_MAX) }, (_, i) =>
      ids.slice(i * RECIPIENTS_MAX, (i + 1) * RECIPIENTS_MAX),
    );
  for (const [i, batch] of batches(userIds).entries()) {
    await enqueueShiftNotify(tx, {
      ...target,
      kind: 'shift_changed',
      opId: i === 0 ? opId : uuidv5(`${opId}/shift_changed/${i}`, uuidv5.URL),
      userIds: batch,
      appointmentIds: [],
    });
  }
  const affectedOp = uuidv5(`${opId}/appointments_affected`, uuidv5.URL);
  for (const [i, batch] of batches(appointmentIds).entries()) {
    await enqueueShiftNotify(tx, {
      ...target,
      kind: 'appointments_affected',
      opId: i === 0 ? affectedOp : uuidv5(`${opId}/appointments_affected/${i}`, uuidv5.URL),
      groupId: affectedOp,
      userIds: [],
      appointmentIds: batch,
    });
  }
}

type Audience = {
  exclude: string | null;
  only?: string[];
  allows(userId: string, permissions: EffectivePermissions): boolean | Promise<boolean>;
};

async function recipients(tx: Tx, { exclude, only, allows }: Audience) {
  if (only?.length === 0) return [];
  const found: string[] = [];
  let after: string | null = null;
  for (let examined = 0; examined < CANDIDATES_MAX;) {
    const limit = Math.min(PAGE, CANDIDATES_MAX - examined);
    const { rows }: { rows: { id: string }[] } = await tx.execute<{ id: string }>(sql`
      SELECT u.id::text AS id FROM users u
      WHERE u.status = 'active'
        AND u.id IS DISTINCT FROM ${exclude}::uuid
        AND ${after === null ? sql`true` : sql`u.id > ${after}::uuid`}
        AND ${only === undefined ? sql`true` : sql`u.id = ANY(${sql.param(only)}::uuid[])`}
        AND EXISTS (SELECT 1 FROM user_branch_roles r WHERE r.tenant_id = u.tenant_id AND r.user_id = u.id)
      ORDER BY u.id LIMIT ${limit}`);
    for (const { id } of rows) {
      const loaded = await loadEffectivePermissions(tx, id);
      if (loaded && (await allows(id, loaded.effective))) found.push(id);
      if (found.length === RECIPIENTS_MAX) return found;
    }
    if (rows.length < limit) break;
    examined += rows.length;
    after = rows[rows.length - 1]!.id;
  }
  return found;
}

type TimeOff = {
  status: string;
  userId: string;
  requestedBy: string;
  decidedBy: string | null;
  branchId: string;
};

type NotificationTarget = { refId: string; dedupeKey: string; audience: Audience };

async function notificationTarget(
  tx: Tx,
  input: ShiftNotifyInput,
): Promise<NotificationTarget | undefined> {
  const { kind, refId, branchId, opId, groupId, actorId, userIds, appointmentIds } = input;
  if (kind === 'time_off_requested' || kind === 'time_off_decided') {
    const { rows } = await tx.execute<TimeOff>(sql`
      SELECT status, user_id AS "userId", requested_by AS "requestedBy",
        decided_by AS "decidedBy", branch_id AS "branchId"
      FROM time_off_requests WHERE id = ${refId}::uuid AND branch_id = ${branchId}::uuid`);
    const request = rows[0];
    if (!request) return;
    if (kind === 'time_off_requested') {
      if (request.status !== 'pending') return;
      return {
        refId,
        dedupeKey: `${kind}:${refId}`,
        audience: {
          exclude: request.requestedBy,
          allows: (id, p) => shiftBranchCovered(tx, id, p, request.branchId, 'shift.manage'),
        },
      };
    }
    if (request.status !== 'approved' && request.status !== 'rejected') return;
    return {
      refId,
      dedupeKey: `${kind}:${refId}:${request.status}`,
      audience: {
        exclude: request.decidedBy,
        only: [request.userId],
        async allows(id, p) {
          const access = await timeOffAccess(tx, id, p, request.branchId);
          return access.manage || access.register;
        },
      },
    };
  }

  if (kind === 'shift_changed') {
    return {
      refId: branchId,
      dedupeKey: `${kind}:${groupId ?? opId}`,
      audience: {
        exclude: actorId,
        only: userIds,
        allows: (id, p) => shiftBranchCovered(tx, id, p, branchId, 'shift.view'),
      },
    };
  }

  if (appointmentIds.length === 0) return;
  const { rows } = await tx.execute(sql`SELECT 1 FROM appointments
    WHERE branch_id = ${branchId}::uuid AND id = ANY(${sql.param(appointmentIds)}::uuid[])
      AND status IN ('pending','confirmed','checked_in','in_progress') LIMIT 1`);
  if (!rows.length) return;
  return {
    refId: branchId,
    dedupeKey: `${kind}:${groupId ?? opId}`,
    audience: {
      exclude: actorId,
      allows(_id, permissions) {
        return (['appointment.view', 'appointment.approve'] as const).every((key) => {
          const scope = scopeOf(permissions, key);
          return scope?.all || scope?.branchIds.includes(branchId);
        });
      },
    },
  };
}

async function notifyShift(tx: Tx, input: ShiftNotifyInput) {
  const target = await notificationTarget(tx, input);
  if (!target) return;
  const notified: string[] = [];
  for (const userId of await recipients(tx, target.audience)) {
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO notifications (id, tenant_id, user_id, kind, conversation_id, ref_id, dedupe_key)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${userId}::uuid, ${input.kind},
        NULL, ${target.refId}::uuid, ${target.dedupeKey})
      ON CONFLICT (tenant_id, user_id, dedupe_key) DO NOTHING RETURNING id::text AS id`);
    if (rows[0]) {
      await enqueueNotificationPush(tx, rows[0].id);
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
    const input = jobData.parse(data);
    await job.inTenant((tx) => notifyShift(tx, input));
  },
};

export function createShiftNotifyHandlers(): JobHandlers {
  return { 'shift.notify': { 1: runner } };
}
