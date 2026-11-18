// Appointment fan-out (S4-11d; US-BKG-13; invariants 1, 2, 7; mirrors channel-fanout). Every
// appointment outbox event reaches two audiences through the same scope code as the API routes:
// `appointment.changed` { appointmentId, status } to the users GET /appointments lists the row
// for (appointment.view in scope), and `appointments.pending_changed` {} to those the pending count
// lists it for (appointment.view AND appointment.approve in scope), only for the events that move
// that count. The row is read once per event in the recipients' transaction, so the status is the
// current one at fan-out time, never the event's name or an older value. The payload never carries
// the customer, service, time or internal note; the tenant is the appointment's, never the data's.
// Delivery (seen-id LRU, per-tenant order, live sessions, dead ones cut) is chat-fanout's.
import {
  REALTIME_EVENTS,
  realtimeAppointmentChangedSchema as appointmentChanged,
  realtimeAppointmentsPendingChangedSchema as appointmentsPendingChanged,
  type Permission,
  scopeOf,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import { appointmentScopeWhere } from '../booking/appointment-scope.js';
import { verifiedScope } from '../rbac/scope-sql.js';
import { type Audience, createFanout, type FanoutDeps } from './chat-fanout.js';
import type { Visible } from './recipients.js';

/** The outbox types that fans out; one subscription each, version below. */
export const APPOINTMENT_FANOUT_EVENTS = [
  'appointment.pending',
  'appointment.proposed',
  'appointment.confirmed',
  'appointment.rejected',
  'appointment.checked_in',
  'appointment.in_progress',
  'appointment.completed',
  'appointment.cancelled',
  'appointment.no_show',
  'appointment.updated',
] as const;
export const APPOINTMENT_EVENT_VERSION = 1;

/** Only these change what the pending-approval list/count answers. */
const APPROVAL_EVENTS: ReadonlySet<string> = new Set([
  'appointment.pending',
  'appointment.proposed',
  'appointment.confirmed',
  'appointment.rejected',
  'appointment.cancelled',
]);

/** Loose on purpose: `appointment.completed` also carries ids the fan-out must not read/forward. */
const eventSchema = z.looseObject({ appointmentId: z.uuid() });
type EventData = z.infer<typeof eventSchema>;

/** The API's own scope query, asked at send time: `permission` (and, for the count, `also`) must
 * both cover the appointment's branch/assignee/performer. No scope logic here. */
function appointmentVisible(id: string, also?: Permission): Visible {
  return async (tx: Tx, userId, effective) => {
    const view = scopeOf(effective, 'appointment.view');
    if (view === undefined) return false;
    const second = also === undefined ? undefined : scopeOf(effective, also);
    if (also !== undefined && second === undefined) return false;
    const result = await tx.execute(sql`SELECT 1 FROM appointments a
      WHERE a.id = ${id}::uuid
        AND ${appointmentScopeWhere({ userId, scope: verifiedScope(view) })}
        ${second === undefined ? sql`` : sql`AND ${appointmentScopeWhere({ userId, scope: verifiedScope(second) })}`}`);
    return result.rows.length === 1;
  };
}

type Planner = (tx: Tx) => Promise<readonly Audience[]>;
/** One read of the current status; the payloads come from it, not from the event. A row that is
 * gone, or of another tenant (RLS), reaches nobody. */
function planFor(type: string, appointmentId: string): Planner {
  return async (tx) => {
    const { rows } = await tx.execute<{ status: string }>(
      sql`SELECT status FROM appointments a WHERE a.id = ${appointmentId}::uuid`,
    );
    const current = rows[0];
    if (current === undefined) return [];
    const audiences: Audience[] = [
      {
        visible: appointmentVisible(appointmentId),
        event: REALTIME_EVENTS.appointmentChanged,
        payload: () => appointmentChanged.parse({ appointmentId, status: current.status }),
      },
    ];
    if (APPROVAL_EVENTS.has(type))
      audiences.push({
        visible: appointmentVisible(appointmentId, 'appointment.approve'),
        event: REALTIME_EVENTS.appointmentsPendingChanged,
        payload: () => appointmentsPendingChanged.parse({}),
      });
    return audiences;
  };
}

export function createAppointmentFanout(deps: FanoutDeps): {
  readonly subscriptions: EventSubscription[];
} {
  const fanOut = createFanout(deps);
  const subscriptions = APPOINTMENT_FANOUT_EVENTS.map((type): EventSubscription => {
    const handle: EventSubscription['handle'] = ({ eventId, tenantId, data }) =>
      fanOut(eventId, tenantId, planFor(type, (data as EventData).appointmentId));
    return { type, version: APPOINTMENT_EVENT_VERSION, schema: eventSchema, handle };
  });
  return { subscriptions };
}
