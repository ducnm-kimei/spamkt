// Channel state fan-out (S2-15c; US-CH-06/07, US-INB-07; invariants 1, 2, 7; brainstorm D6, D7;
// mirrors S2-12). One channel_account.status_changed reaches two audiences, each exactly the one
// of its API route, through the routes' own scope code: `channel.health_changed` to the users
// GET /channel-accounts/health lists the account for (channel.view in scope), and
// `channel.status_changed` to those GET /channel-accounts/status lists it for (chat.view, widened
// by channelStatusAccess), carrying only ok | degraded. A user in both gets both. The account row
// is read once per event in the recipients' transaction and both payloads come from it, so they
// are what the routes answer at that instant: a late or out-of-order delivery only repeats the
// current state, never an older one (no `at` comparison: the row may change without an event,
// e.g. a same-state reason). A removed account reaches nobody. Payloads pick named fields, parsed by the
// strict client schemas; the tenant is the channel's, never the data's. Delivery (seen-id LRU,
// per-tenant order, live sessions, dead ones cut, a failed payload skipped) is chat-fanout's.
//
// `channel.status_changed` is the availability AT THE CHANGE only: right after a drop it may
// still be `ok` (degraded comes once the 5-minute threshold has passed, with no event then). The
// client reloads GET /channel-accounts/status on each event and on a ~5-minute timer.
import {
  channelAvailabilityOf,
  REALTIME_EVENTS,
  realtimeChannelHealthChangedSchema as healthChanged,
  realtimeChannelStatusChangedSchema as statusChanged,
  scopeOf,
} from '@spamkt/shared';
import type { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import {
  type ChannelAccountState,
  channelAccountState,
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

/** GET /channel-accounts/health's audience: channel.view, the account in its scope; the item's
 * fields of the current row. */
function healthAudience(id: string, row: ChannelAccountState): Audience {
  const visible: Visible = async (tx, userId, effective) => {
    const scope = scopeOf(effective, 'channel.view');
    if (scope === undefined) return false; // the route's 403
    return channelAccountVisible(tx, { userId, scope: verifiedScope(scope) }, id);
  };
  const payload = () =>
    healthChanged.parse({
      channelAccountId: id,
      sessionState: row.sessionState,
      statusReason: row.statusReason,
      statusChangedAt: row.statusChangedAt.toISOString(),
    });
  return { visible, event: REALTIME_EVENTS.channelHealthChanged, payload };
}

/** GET /channel-accounts/status's audience: chat.view, widened as the route widens it. */
function statusAudience(id: string, row: ChannelAccountState, asOf: Date): Audience {
  const visible: Visible = async (tx, userId, effective) => {
    const scope = scopeOf(effective, 'chat.view');
    if (scope === undefined) return false; // the route's 403
    const narrowed = await channelStatusAccess(tx, { userId, scope: verifiedScope(scope) });
    if (narrowed === undefined) return false; // the route's empty list
    return channelAccountVisible(tx, narrowed, id);
  };
  const status = channelAvailabilityOf(row, asOf);
  const payload = () => statusChanged.parse({ channelAccountId: id, status });
  return { visible, event: REALTIME_EVENTS.channelStatusChanged, payload };
}

export function createChannelFanout(deps: ChannelFanoutDeps): ChannelFanout {
  const fanOut = createFanout(deps);
  const now = deps.now ?? (() => new Date());
  const plan = (data: Changed) => async (tx: Tx) => {
    const row = await channelAccountState(tx, data.channelAccountId);
    if (row === undefined) return []; // removed, or not of this tenant (RLS): nobody
    const id = data.channelAccountId;
    return [healthAudience(id, row), statusAudience(id, row, now())];
  };
  const handle: EventSubscription['handle'] = ({ eventId, tenantId, data }) =>
    fanOut(eventId, tenantId, plan(data as Changed)); // validated by EventSubscriber
  const subscription = {
    type: CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT,
    version: CHAT_EVENT_VERSION,
    schema: changedData,
    handle,
  };
  return { subscriptions: [subscription] };
}
