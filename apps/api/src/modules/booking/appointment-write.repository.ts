import { enqueuePendingOverdue } from './appointment-jobs.repository.js';
import { enqueueAppointmentNotify } from './appointment-notify.js';
import { queueAppointmentNotice } from './appointment-notice.js';
import { enqueueAppointmentReminder } from './appointment-reminder.job.js';
import { enqueueCustomerPush } from '../portal/push/customer-push.job.js';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import {
  evaluateSlot,
  isPerformerOnShift,
  overlapConflictIds,
  SHIFT_ERROR_CODES,
} from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { loadAvailabilityInput } from './availability.repository.js';
import { lockFrame } from './hold.repository.js';
import { assertStartAllowed } from './start-mode.js';
import type { OverlapRequest } from './appointment-overlap.js';
import type { CreateAppointment } from './appointment-write-dto.js';
import { promoteZaloSyncSource } from '../customer/customer-source.js';
export const fail = (status: number, code: string) => new AppException(status, code);
export const projection = sql`id::text,status,version,performer_user_id::text AS "performerUserId",
  resource_id::text AS "resourceId",starts_at AS "startsAt",ends_at AS "endsAt",blocked_until AS "blockedUntil"`;
export type Row = Record<string, unknown> & {
  id: string;
  status: string;
  version: number;
  performerUserId: string | null;
  resourceId: string | null;
  startsAt: Date | string;
  endsAt: Date | string;
  blockedUntil: Date | string;
  branchId: string;
  serviceId: string;
  internalNote: string | null;
};
export const resultOf = (row: Row) => ({
  id: row.id,
  status: row.status,
  version: row.version,
  performerUserId: row.performerUserId,
  resourceId: row.resourceId,
  startsAt: new Date(row.startsAt).toISOString(),
  endsAt: new Date(row.endsAt).toISOString(),
  blockedUntil: new Date(row.blockedUntil).toISOString(),
});
export async function frameFor(
  tx: Tx,
  b: Pick<
    CreateAppointment,
    'branchId' | 'serviceId' | 'startsAt' | 'performerUserId' | 'resourceId'
  >,
  confirmed: boolean,
  excludeAppointmentId?: string,
  minimumBlockedUntil?: number,
  overlap?: OverlapRequest,
  /** S30-01c: a walk-in starts now, off the step grid; an unpinned room is chosen here. */
  immediate = false,
) {
  const startsAt = new Date(b.startsAt).getTime();
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(startsAt));
  const params = {
    branchId: b.branchId,
    serviceId: b.serviceId,
    date,
    ...(excludeAppointmentId ? { excludeAppointmentId } : {}),
  };
  const candidates = await loadAvailabilityInput(tx, params);
  if (!immediate) await assertStartAllowed(tx, candidates, startsAt);
  const overrideAllowed = overlap?.requested === true && overlap.policy === 'staff_override';
  const resourceRequired = confirmed && candidates.service.resourceKind !== null && !b.resourceId;
  // S18-02d: an allowed staff override may leave the room unpinned; the relaxed selection below
  // picks one (and RESOURCE_REQUIRED is still raised if none can be chosen).
  if (resourceRequired && !overrideAllowed && !immediate) throw fail(422, 'RESOURCE_REQUIRED');
  if (confirmed && !candidates.performers.length) throw fail(422, 'PERFORMER_NOT_QUALIFIED');
  if (b.performerUserId && !candidates.performers.some((p) => p.userId === b.performerUserId))
    throw fail(confirmed ? 422 : 409, confirmed ? 'PERFORMER_NOT_QUALIFIED' : 'SLOT_TAKEN');
  await lockFrame(tx, {
    ...params,
    resourceCandidateIds: candidates.resources.map((r) => r.id),
    performerUserIds: candidates.performers.map((p) => p.userId),
  });
  const input = await loadAvailabilityInput(tx, {
    ...params,
    ...(b.performerUserId ? { preferredPerformerId: b.performerUserId } : {}),
  });
  // Confirm preserves the booked end, so all availability rules must cover its final window.
  const service = {
    ...input.service,
    cleanupMinutes: Math.max(
      input.service.cleanupMinutes,
      ((minimumBlockedUntil ?? startsAt) - startsAt) / 60000 - input.service.durationMinutes,
    ),
  };
  const blockedUntil = startsAt + (service.durationMinutes + service.cleanupMinutes) * 60000;
  if (b.performerUserId && !isPerformerOnShift(input, b.performerUserId, startsAt, blockedUntil))
    throw fail(409, SHIFT_ERROR_CODES.PERFORMER_OFF_SHIFT);
  const base = {
    ...input,
    service,
    minLeadMinutes: 0,
    // An immediate start is cut to the minute, so it is a few seconds behind the clock.
    ...(immediate ? { now: Math.min(input.now, startsAt) } : {}),
  };
  const taken = (f: ReturnType<typeof evaluateSlot>) =>
    !f ||
    (b.performerUserId !== undefined && !f.freePerformerIds.includes(b.performerUserId)) ||
    (b.resourceId !== undefined && !f.freeResourceIds.includes(b.resourceId));
  let frame = evaluateSlot(base, startsAt);
  let overlapIds: string[] = [];
  // S18-02b: only an explicit staff request under policy `staff_override` may ignore appointments
  // (active holds still block; shift and qualification checks above already passed).
  if (taken(frame) && overlap?.requested && overlap.policy === 'staff_override') {
    const relaxed = evaluateSlot({ ...base, ignoreOverlap: true }, startsAt);
    if (relaxed && !taken(relaxed)) {
      // Relaxed suggestions ignore appointments: for unpinned fields prefer a candidate that is
      // actually free in the strict input, and fall back to the relaxed suggestion otherwise.
      const target = (performerUserId: string | null, resourceId: string | null) => ({
        startsAt,
        blockedUntil,
        performerUserId,
        resourceId,
      });
      const performerUserId =
        b.performerUserId ??
        relaxed.freePerformerIds.find(
          (id) => overlapConflictIds(base, target(id, null)).length === 0,
        ) ??
        relaxed.suggestedPerformerId;
      const resourceId =
        b.resourceId ??
        (service.resourceKind === null
          ? relaxed.suggestedResourceId
          : (relaxed.freeResourceIds.find(
              (id) => overlapConflictIds(base, target(null, id)).length === 0,
            ) ?? relaxed.suggestedResourceId));
      frame = {
        ...relaxed,
        suggestedPerformerId: performerUserId,
        suggestedResourceId: resourceId,
      };
      overlapIds = overlapConflictIds(base, target(performerUserId, resourceId));
    }
  }
  // S30-02a: a walk-in cannot pick another time, so it is told why now is refused: the same rules
  // without any appointment or hold, then also without shifts.
  const refusalCode = () => {
    const empty = { ...base, appointments: [], holds: [] };
    if (!evaluateSlot({ ...empty, useShifts: false }, startsAt)) return 'OUTSIDE_OPENING_HOURS';
    if (!evaluateSlot(empty, startsAt)) return SHIFT_ERROR_CODES.PERFORMER_OFF_SHIFT;
    return 'SLOT_TAKEN';
  };
  if (!frame || taken(frame)) throw fail(409, immediate ? refusalCode() : 'SLOT_TAKEN');
  if (resourceRequired && !frame.suggestedResourceId) throw fail(422, 'RESOURCE_REQUIRED');
  return {
    ...frame,
    performerUserId: b.performerUserId ?? frame.suggestedPerformerId,
    resourceId: b.resourceId ?? frame.suggestedResourceId,
    overlapConflictIds: overlapIds,
  };
}
export async function insertAppointment(
  tx: Tx,
  userId: string,
  key: string,
  b: CreateAppointment,
  frame: Awaited<ReturnType<typeof frameFor>>,
  walkIn?: { customerPackageItemId: string | null },
) {
  const id = uuid();
  const row = (
    await tx.execute<Row>(sql`INSERT INTO appointments
    (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by,internal_note,idempotency_key,customer_package_item_id)
    VALUES (${id},current_setting('app.tenant_id')::uuid,${b.customerId},${b.branchId},${b.serviceId},${frame.performerUserId},${frame.resourceId},
      ${new Date(frame.startsAt)},${new Date(frame.endsAt)},${new Date(frame.blockedUntil)},${b.status},${walkIn ? 'walk_in' : 'staff'},${userId},${b.internalNote ?? null},${key},${walkIn?.customerPackageItemId ?? null}) RETURNING ${projection}`)
  ).rows[0]!;
  for (const [from, to] of [
    [null, 'pending'],
    ...(b.status === 'confirmed' ? [['pending', 'confirmed']] : []),
  ])
    await tx.execute(sql`INSERT INTO appointment_status_history(id,tenant_id,appointment_id,from_status,to_status,actor_kind,actor_user_id)
      VALUES (${uuid()},current_setting('app.tenant_id')::uuid,${id},${from},${to},'user',${userId})`);
  // S15-22b: a friend-list customer with an appointment becomes a 'booking' customer.
  await promoteZaloSyncSource(tx, b.customerId, 'booking');
  return row;
}
/** `notifyCustomer: false`: the performer is still told; no notice, push or reminder. */
export async function emitCreated(tx: Tx, row: Row, options: { notifyCustomer?: boolean } = {}) {
  await tx.execute(sql`INSERT INTO outbox_events(id,tenant_id,event_type,payload_version,payload)
    VALUES (${uuid()},current_setting('app.tenant_id')::uuid,${'appointment.' + row.status},1,${JSON.stringify({ appointmentId: row.id })}::jsonb)`);
  if (row.status === 'pending') {
    await enqueuePendingOverdue(tx, row.id);
    await enqueueAppointmentNotify(tx, row.id, 'appointment_pending');
  }
  // Q-41 (3): a staff-created confirmed appointment notifies the customer; staff pending does not.
  else if (row.status === 'confirmed') {
    if (row.performerUserId !== null)
      await enqueueAppointmentNotify(
        tx,
        row.id,
        'appointment_assigned',
        `${row.performerUserId}:${row.version}`,
      );
    if (options.notifyCustomer === false) return;
    await queueAppointmentNotice(tx, { appointmentId: row.id, kind: 'confirmed' });
    await enqueueCustomerPush(tx, row.id, 'appointment_confirmed', String(row.version));
    await enqueueAppointmentReminder(tx, row.id, row.startsAt, row.version);
  }
}
