// Call fan-out (S36-02c; permissions.md §7.15; invariants 1, 2, 7). call.changed { callId, status }
// goes to the users whose call.answer covers the call's branch, asked again at send time with the
// API's own scope code. The status is the row's current one, read once per event, never the event's;
// a call that is gone, or of another tenant (RLS), reaches nobody. No name, phone or branch is sent.
import { REALTIME_EVENTS, realtimeCallChangedSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import {
  CALL_CHANGED_EVENT,
  CALL_EVENT_VERSION,
  callChangedEventSchema,
} from '../call/call-events.js';
import { callScopeWhere } from '../call/call-scope.js';
import { createFanout, type FanoutDeps } from './chat-fanout.js';
import type { Visible } from './recipients.js';

const callVisible =
  (callId: string): Visible =>
  async (tx, userId, effective) =>
    (
      await tx.execute(sql`SELECT 1 FROM calls
        WHERE calls.id = ${callId}::uuid AND ${callScopeWhere(effective, userId)}`)
    ).rows.length === 1;

export function createCallFanout(deps: FanoutDeps): {
  readonly subscriptions: EventSubscription[];
} {
  const fanOut = createFanout(deps);
  const changed: EventSubscription = {
    type: CALL_CHANGED_EVENT,
    version: CALL_EVENT_VERSION,
    schema: callChangedEventSchema,
    handle: ({ eventId, tenantId, data }) => {
      const { callId } = data as z.infer<typeof callChangedEventSchema>;
      return fanOut(eventId, tenantId, async (tx) => {
        const { rows } = await tx.execute<{ status: string }>(
          sql`SELECT status FROM calls WHERE id = ${callId}::uuid`,
        );
        const current = rows[0];
        if (current === undefined) return [];
        return [
          {
            visible: callVisible(callId),
            event: REALTIME_EVENTS.callChanged,
            payload: () => realtimeCallChangedSchema.parse({ callId, status: current.status }),
          },
        ];
      });
    },
  };
  return { subscriptions: [changed] };
}
