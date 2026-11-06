// Channel state fan-out (S2-15c; US-CH-06/07, US-INB-07; invariants 1, 2, 7; brainstorm D6, D7;
// mirrors S2-12). One channel_account.status_changed reaches two audiences, each exactly the one
// of its API route, through the routes' own scope code: `channel.health_changed` to the users
// GET /channel-accounts/health lists the account for (channel.view in scope), and
// `channel.status_changed` to those GET /channel-accounts/status lists it for (chat.view, widened
// by channelStatusAccess), carrying only ok | degraded. A user in both gets both. Payloads pick
// named fields, parsed by the strict client schemas; the tenant is the channel's, never the data's.
// Delivery (seen-id LRU, per-tenant order, live sessions, dead ones cut) is chat-fanout's.
import {
  type ChannelAvailability,
  channelAvailabilityOf,
  REALTIME_EVENTS,
  realtimeChannelHealthChangedSchema as healthChanged,
  realtimeChannelStatusChangedSchema as statusChanged,
  scopeOf,
} from '@spamkt/shared';
import type { z } from 'zod';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import {
  channelAccountVisible,
  channelStatusAccess,
} from '../channel/channel-health.repository.js';
import {
  CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT,
  CHAT_EVENT_VERSION,
  channelAccountStatusChangedEventSchema as changedData,
} from '../chat/chat-events.js';
import { verifiedScope } from '../rbac/scope-sql.js';
import { type Audience, createFanout, type FanoutDeps } from './chat-fanout.js';
import type { Visible } from './recipients.js';

export interface ChannelFanoutDeps extends FanoutDeps {
  /** The instant of the availability (the API's `asOf`); default the process clock, as there. */
  readonly now?: () => Date;
}
export interface ChannelFanout {
  readonly subscriptions: EventSubscription[];
}
type Changed = z.infer<typeof changedData>;

/** GET /channel-accounts/health's audience: channel.view, the account in its scope. */
function healthAudience(data: Changed): Audience {
  const visible: Visible = async (tx, userId, effective) => {
    const scope = scopeOf(effective, 'channel.view');
    if (scope === undefined) return false; // the route's 403
    const access = { userId, scope: verifiedScope(scope) };
    return (await channelAccountVisible(tx, access, data.channelAccountId)) !== undefined;
  };
  const payload = () =>
    healthChanged.parse({
      channelAccountId: data.channelAccountId,
      sessionState: data.state,
      statusReason: data.reason,
      statusChangedAt: data.at,
    });
  return { visible, event: REALTIME_EVENTS.channelHealthChanged, payload };
}

/** GET /channel-accounts/status's audience: chat.view, widened as the route widens it; the
 * availability is computed from the row read in the recipients' transaction. */
function statusAudience(data: Changed, now: () => Date): Audience {
  let status: ChannelAvailability | undefined;
  const visible: Visible = async (tx, userId, effective) => {
    const scope = scopeOf(effective, 'chat.view');
    if (scope === undefined) return false; // the route's 403
    const narrowed = await channelStatusAccess(tx, { userId, scope: verifiedScope(scope) });
    if (narrowed === undefined) return false; // the route's empty list
    const row = await channelAccountVisible(tx, narrowed, data.channelAccountId);
    if (row === undefined) return false;
    status ??= channelAvailabilityOf(row, now()); // one row: the same answer for every user
    return true;
  };
  const payload = () => statusChanged.parse({ channelAccountId: data.channelAccountId, status });
  return { visible, event: REALTIME_EVENTS.channelStatusChanged, payload };
}

export function createChannelFanout(deps: ChannelFanoutDeps): ChannelFanout {
  const fanOut = createFanout(deps);
  const now = deps.now ?? (() => new Date());
  const handle: EventSubscription['handle'] = async ({ eventId, tenantId, data }) => {
    const parsed = changedData.parse(data); // already checked by EventSubscriber; typed here
    await fanOut(eventId, tenantId, [healthAudience(parsed), statusAudience(parsed, now)]);
  };
  const subscription = {
    type: CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT,
    version: CHAT_EVENT_VERSION,
    schema: changedData,
    handle,
  };
  return { subscriptions: [subscription] };
}
