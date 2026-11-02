// Gateway ↔ core contract: one stream per account, shared dead letter, and an index set
// written before the account's first entry. Readers must ignore non-UUID index members
// and never build a key from unvalidated data. See apps/zalo-gateway/README.md.
import { z } from 'zod';

/** S0 dev/test data: inspected for a startup warning only, never consumed or modified. */
export const ZALO_LEGACY_STREAM = 'zalo:events';
export const ZALO_EVENTS_STREAM_PREFIX = 'zalo:events:';
export const ZALO_DEAD_LETTER_STREAM = 'zalo:events:dead';
/** Redis set of lowercase channel account ids. */
export const ZALO_STREAM_INDEX = 'zalo:events:streams';
export const ZALO_GATEWAY_GROUP_PREFIX = 'gateway:';
/** Created by the core (S2-08) at 0. */
export const ZALO_CORE_GROUP = 'core';

const accountIdSchema = z.uuid();
function accountId(value: string): string {
  const parsed = accountIdSchema.safeParse(value);
  if (!parsed.success) throw new TypeError('invalid channel account id');
  return parsed.data.toLowerCase();
}

export function zaloEventsStreamKey(channelAccountId: string): string {
  return ZALO_EVENTS_STREAM_PREFIX + accountId(channelAccountId);
}

export function parseZaloEventsStreamKey(key: string): string | null {
  if (!key.startsWith(ZALO_EVENTS_STREAM_PREFIX)) return null;
  const id = key.slice(ZALO_EVENTS_STREAM_PREFIX.length);
  return id === id.toLowerCase() && accountIdSchema.safeParse(id).success ? id : null;
}

export function zaloGatewayGroup(channelAccountId: string): string {
  return ZALO_GATEWAY_GROUP_PREFIX + accountId(channelAccountId);
}
