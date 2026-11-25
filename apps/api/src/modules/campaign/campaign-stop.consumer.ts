// S6-10c (Q-53 (a), Q-19 (a); erd.md decision 49; CLAUDE.md invariants 1, 4, 6, 8): the prompt
// path that stops running campaigns when their channel drops or their tenant is suspended.
//   - `channel_account.status_changed` into qr_required / taken_over / blocked: every running
//     campaign of the account -> auto_paused(channel_down), if the account is still down in the DB
//     (a stale event after a reconnect does nothing; another tenant's account is invisible under
//     RLS, so nothing is paused).
//   - `tenant.suspended`: every running campaign of the tenant -> auto_paused(tenant_suspended),
//     next to the session sweep (subscriber.ts keeps one subscription per type, so the campaign
//     stop wraps tenantSuspendedSubscription instead of registering a second one).
// Pub/sub has no replay: the durable path is the feed tick (campaign-dispatch.job.ts), which checks
// the tenant and the account on every tick. Both are idempotent (row lock + CAS on version, only a
// running campaign changes), inside withTenant, with audit campaign.stopped (system actor) in the
// same transaction. Neither ever resumes a campaign nor touches the Zalo listener or the account's
// desired_state (the listener keeps receiving and storing messages, invariant 4).
import type { z } from 'zod';
import { withTenant } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import type { tenantSuspendedSubscription } from '../auth/tenant-suspension.consumer.js';
import {
  CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT,
  CHAT_EVENT_VERSION,
  channelAccountStatusChangedEventSchema,
} from '../chat/chat-events.js';
import {
  accountDown,
  CHANNEL_DOWN_STATES,
  tenantSuspended,
} from './campaign-dispatch.repository.js';
import { pauseRunningCampaigns } from './campaign-outcome.repository.js';

export const channelDownSubscription: EventSubscription<
  z.infer<typeof channelAccountStatusChangedEventSchema>
> = {
  type: CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT,
  version: CHAT_EVENT_VERSION,
  schema: channelAccountStatusChangedEventSchema,
  handle: async ({ tenantId, data }) => {
    if (!(CHANNEL_DOWN_STATES as readonly string[]).includes(data.state)) return;
    await withTenant(tenantId, async (tx) => {
      // The current DB state decides, never the event alone.
      if (!(await accountDown(tx, data.channelAccountId))) return;
      await pauseRunningCampaigns(tx, { accountId: data.channelAccountId }, 'channel_down');
    });
  },
};

type TenantSuspended = typeof tenantSuspendedSubscription;

/** `base` (the session sweep) plus the campaign stop of a suspended tenant, on the same type. */
export function withCampaignTenantStop(base: TenantSuspended): TenantSuspended {
  return {
    type: base.type,
    version: base.version,
    schema: base.schema,
    handle: async (event) => {
      // The tenant is the channel's (the relay's row), never the payload's: refused before anything.
      if (event.data.tenantId !== event.tenantId) throw new Error('TENANT_MISMATCH');
      const results = await Promise.allSettled([
        base.handle(event),
        withTenant(event.tenantId, async (tx) => {
          if (await tenantSuspended(tx))
            await pauseRunningCampaigns(tx, { tenant: true }, 'tenant_suspended');
        }),
      ]);
      for (const r of results) if (r.status === 'rejected') throw r.reason;
    },
  };
}
