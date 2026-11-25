// Campaign fan-out (S6-11c; invariants 1, 2, 7). `campaign.changed` { campaignId, status } goes to
// the users GET /campaigns lists the campaign for (campaign.create or campaign.approve in scope, the
// API's own campaignViewWhere, asked at send time). Triggers: `campaign.status_changed` and
// `campaign.progress` (a final recipient result). The status is read once per fan-out, so it is the
// current one; the payload never carries counts, name or reason. Results can arrive in bursts, so
// emits are coalesced per tenant+campaign: the leading one at once, the rest as one trailing emit.
// Each API instance serves its own sockets, hence per-instance state is right. Delivery (seen-id
// LRU, per-tenant order, live sessions) is chat-fanout's.
import { LOG } from '@spamkt/logger';
import {
  CAMPAIGN_STATUSES,
  REALTIME_EVENTS,
  realtimeCampaignChangedSchema as campaignChanged,
  scopeOf,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import { campaignViewWhere } from '../campaign/campaign-scope.js';
import {
  type Audience,
  createFanout,
  type FanoutDeps,
  REALTIME_SEEN_EVENTS,
} from './chat-fanout.js';
import type { Visible } from './recipients.js';

export const CAMPAIGN_FANOUT_EVENTS = ['campaign.status_changed', 'campaign.progress'] as const;
export const CAMPAIGN_EVENT_VERSION = 1;
/** At most one emit per campaign in this window. */
export const CAMPAIGN_EMIT_WINDOW_MS = 2000;

/** Loose on purpose: status_changed also carries from/to/reasonCode, never forwarded. */
const eventSchema = z.looseObject({ campaignId: z.uuid() });
type EventData = z.infer<typeof eventSchema>;

/** The API's own scope query, asked at send time. No scope logic here. */
function campaignVisible(id: string): Visible {
  return async (tx: Tx, userId, effective) => {
    if (!scopeOf(effective, 'campaign.create') && !scopeOf(effective, 'campaign.approve'))
      return false;
    const result = await tx.execute(
      sql`SELECT 1 FROM campaigns WHERE id = ${id}::uuid AND ${campaignViewWhere(effective, userId)}`,
    );
    return result.rows.length === 1;
  };
}

/** A row that is gone, or of another tenant (RLS), reaches nobody. */
function planFor(campaignId: string) {
  return async (tx: Tx): Promise<readonly Audience[]> => {
    const { rows } = await tx.execute<{ status: string }>(
      sql`SELECT status FROM campaigns WHERE id = ${campaignId}::uuid`,
    );
    const current = rows[0];
    if (current === undefined) return [];
    const status = z.enum(CAMPAIGN_STATUSES).parse(current.status);
    return [
      {
        visible: campaignVisible(campaignId),
        event: REALTIME_EVENTS.campaignChanged,
        payload: () => campaignChanged.parse({ campaignId, status }),
      },
    ];
  };
}

export interface ThrottleClock {
  readonly now: () => number;
  readonly setTimeout: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
}
const realClock: ThrottleClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

interface Slot {
  lastEmit: number;
  timer: unknown;
  pending: (() => Promise<void>) | undefined;
}

/** Per key: an event is emitted at once when the last emit is >= windowMs old (leading); otherwise
 * only the latest one is kept and emitted when the window ends (trailing), which opens a new
 * window. A key's slot is deleted when its window ends with nothing pending. */
export function createThrottle(
  windowMs: number,
  clock: ThrottleClock,
  onError: (key: string) => void,
) {
  const slots = new Map<string, Slot>();
  const run = (key: string, task: () => Promise<void>): Promise<void> =>
    task().catch(() => onError(key));
  const arm = (key: string, slot: Slot): void => {
    slot.timer = clock.setTimeout(
      () => {
        const task = slot.pending;
        if (task === undefined) {
          slots.delete(key);
          return;
        }
        slot.pending = undefined;
        slot.lastEmit = clock.now();
        void run(key, task);
        arm(key, slot);
      },
      Math.max(0, slot.lastEmit + windowMs - clock.now()),
    );
  };
  return {
    /** The leading task's promise; a coalesced one resolves at once. */
    submit(key: string, task: () => Promise<void>): Promise<void> {
      const slot = slots.get(key);
      if (slot === undefined) {
        const fresh: Slot = { lastEmit: clock.now(), timer: undefined, pending: undefined };
        slots.set(key, fresh);
        arm(key, fresh);
        return task();
      }
      slot.pending = task;
      return Promise.resolve();
    },
    size: () => slots.size,
    close(): void {
      for (const slot of slots.values()) clock.clearTimeout(slot.timer);
      slots.clear();
    },
  };
}

/** Hands each event id to the throttle once: the outbox relay is at-least-once, and a redelivered
 * id (already emitted, so skipped by the fan-out's seen set) must not replace a newer pending
 * task. The newest `cap` ids are remembered, the oldest dropped first. */
export function submitOnce(
  throttle: Pick<ReturnType<typeof createThrottle>, 'submit'>,
  cap: number,
) {
  const handed = new Set<string>(); // insertion order: the oldest id goes first
  return (eventId: string, key: string, task: () => Promise<void>): Promise<void> => {
    if (handed.has(eventId)) return Promise.resolve();
    handed.add(eventId);
    if (handed.size > cap) handed.delete(handed.values().next().value!);
    return throttle.submit(key, task);
  };
}

export function createCampaignFanout(
  deps: FanoutDeps,
  clock: ThrottleClock = realClock,
): { readonly subscriptions: EventSubscription[]; readonly close: () => void } {
  const fanOut = createFanout(deps);
  const throttle = createThrottle(CAMPAIGN_EMIT_WINDOW_MS, clock, () =>
    deps.logger.warn(LOG.realtimeDegraded, { code: 'REALTIME_FANOUT_FAILED' }),
  );
  const submit = submitOnce(throttle, REALTIME_SEEN_EVENTS);
  const subscriptions = CAMPAIGN_FANOUT_EVENTS.map((type): EventSubscription => {
    const handle: EventSubscription['handle'] = ({ eventId, tenantId, data }) => {
      const { campaignId } = data as EventData;
      // A redelivered id is dropped before the throttle, so the pending task is a new event's.
      return submit(eventId, `${tenantId}:${campaignId}`, () =>
        fanOut(eventId, tenantId, planFor(campaignId)),
      );
    };
    return { type, version: CAMPAIGN_EVENT_VERSION, schema: eventSchema, handle };
  });
  return { subscriptions, close: () => throttle.close() };
}
