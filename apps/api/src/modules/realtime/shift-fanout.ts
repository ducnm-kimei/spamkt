// Shift and time-off fan-out (S5-10b; permissions.md §7.4.5-6; invariants 1, 2, 7). Same delivery
// as appointment-fanout (chat-fanout's createFanout) and the same scope code as the shift API
// (shift-scope.ts), asked again at send time:
//   shift.changed    -> shift.changed { branchId, fromDate, toDate } to who may shift.view the branch;
//                       a user whose only grant there is `own` also needs to be in the event's userIds
//   time_off.*       -> time_off.changed { requestId, branchId, status } to the branch's managers and
//                       to the requester (shift.register), with the status read now, not the event's
// The payloads never carry the user ids, the reason, the dates of a request or a name.
import {
  REALTIME_EVENTS,
  realtimeShiftChangedSchema as shiftChanged,
  realtimeTimeOffChangedSchema as timeOffChanged,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import { shiftBranchCovered, shiftOnlyUserId, timeOffAccess } from '../shift/shift-scope.js';
import { createFanout, type FanoutDeps } from './chat-fanout.js';
import type { Visible } from './recipients.js';

export const SHIFT_EVENT_VERSION = 1;
export const TIME_OFF_FANOUT_EVENTS = [
  'time_off.requested',
  'time_off.decided',
  'time_off.cancelled',
] as const;

/** Loose on purpose: the outbox payloads also carry ids the fan-out must not forward. */
const shiftEvent = z.looseObject({
  branchId: z.uuid(),
  userIds: z.array(z.uuid()),
  fromDate: z.string(),
  toDate: z.string(),
});
const timeOffEvent = z.looseObject({ requestId: z.uuid() });

function shiftVisible(branchId: string, userIds: readonly string[]): Visible {
  const listed = new Set(userIds.map((id) => id.toLowerCase()));
  return async (tx, userId, effective) => {
    if (!(await shiftBranchCovered(tx, userId, effective, branchId, 'shift.view'))) return false;
    // Only an own grant at this branch limits the view to the listed people.
    return (
      shiftOnlyUserId(effective, branchId, userId) === undefined || listed.has(userId.toLowerCase())
    );
  };
}

function timeOffVisible(branchId: string, requesterId: string): Visible {
  return async (tx, userId, effective) => {
    const access = await timeOffAccess(tx, userId, effective, branchId);
    return access.manage || (access.register && requesterId.toLowerCase() === userId.toLowerCase());
  };
}

export function createShiftFanout(deps: FanoutDeps): {
  readonly subscriptions: EventSubscription[];
} {
  const fanOut = createFanout(deps);
  const changed: EventSubscription = {
    type: 'shift.changed',
    version: SHIFT_EVENT_VERSION,
    schema: shiftEvent,
    handle: ({ eventId, tenantId, data }) => {
      const { branchId, userIds, fromDate, toDate } = data as z.infer<typeof shiftEvent>;
      return fanOut(eventId, tenantId, async () => [
        {
          visible: shiftVisible(branchId, userIds),
          event: REALTIME_EVENTS.shiftChanged,
          payload: () => shiftChanged.parse({ branchId, fromDate, toDate }),
        },
      ]);
    },
  };
  const timeOff = TIME_OFF_FANOUT_EVENTS.map((type): EventSubscription => {
    const handle: EventSubscription['handle'] = ({ eventId, tenantId, data }) => {
      const { requestId } = data as z.infer<typeof timeOffEvent>;
      return fanOut(eventId, tenantId, async (tx: Tx) => {
        // One read of the current row (RLS); a row that is gone reaches nobody.
        const { rows } = await tx.execute<{ status: string; branchId: string; userId: string }>(
          sql`SELECT status, branch_id::text AS "branchId", user_id::text AS "userId"
            FROM time_off_requests WHERE id = ${requestId}::uuid`,
        );
        const current = rows[0];
        if (current === undefined) return [];
        return [
          {
            visible: timeOffVisible(current.branchId, current.userId),
            event: REALTIME_EVENTS.timeOffChanged,
            payload: () =>
              timeOffChanged.parse({
                requestId,
                branchId: current.branchId,
                status: current.status,
              }),
          },
        ];
      });
    };
    return { type, version: SHIFT_EVENT_VERSION, schema: timeOffEvent, handle };
  });
  return { subscriptions: [changed, ...timeOff] };
}
