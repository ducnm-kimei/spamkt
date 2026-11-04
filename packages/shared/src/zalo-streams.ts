// Gateway ↔ core contract: one stream per account, shared dead letter, and an index set
// written before the account's first entry. Readers must ignore non-UUID index members
// and never build a key from unvalidated data. See apps/zalo-gateway/README.md.
// The core reads the existing group (implicitly creating its own consumer); it never
// creates or changes groups or deletes other consumers, including gateway markers.
// S2-11 publishes commands through the outbox; QR readers check the account in withTenant
// and compare the stored tenantId before serving the expiring Redis value.
import { z } from 'zod';
import { utcTimestampSchema } from './messaging.ts';
/** S0 dev/test data: inspected for a startup warning only, never consumed or modified. */
export const ZALO_LEGACY_STREAM = 'zalo:events';
export const ZALO_EVENTS_STREAM_PREFIX = 'zalo:events:';
export const ZALO_DEAD_LETTER_STREAM = 'zalo:events:dead';
/** Redis set of lowercase channel account ids. */
export const ZALO_STREAM_INDEX = 'zalo:events:streams';
export const ZALO_GATEWAY_GROUP_PREFIX = 'gateway:';
/** Created by the gateway at 0; S2-08 reads this existing group. */
export const ZALO_CORE_GROUP = 'core';
export const ZALO_CORE_DEAD_LETTER_STREAM = 'zalo:core:dead';
// Must equal RECORD_VERSION in apps/zalo-gateway/src/stream.ts.
export const ZALO_RECORD_VERSION = '1';
export const CORE_DEAD_LETTER_CODES = [
  'invalid_data',
  'invalid_record',
  'scope_mismatch',
  'account_not_found',
  'invalid_event',
  'unsupported_event',
  'attempts_exhausted',
] as const;
export type CoreDeadLetterCode = (typeof CORE_DEAD_LETTER_CODES)[number];

export function zaloCoreAttemptsKey(channelAccountId: string): string {
  return zaloEventsStreamKey(channelAccountId) + ':attempts:' + ZALO_CORE_GROUP;
}
/** Proof tied to the group lifetime; registration can repair the marker from a surviving witness. */
export const ZALO_CORE_BOOTSTRAP_CONSUMER = 'gateway:core-created-at-zero';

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

/** Sorted set of raw ids retained for dead-letter replay, scored by their millisecond part. */
export function zaloPinnedKey(channelAccountId: string): string {
  return 'zalo:pinned:' + accountId(channelAccountId);
}
export const ZALO_QR_KEY_PREFIX = 'zalo:qr:';
export const zaloQrKey = (id: string): string => ZALO_QR_KEY_PREFIX + accountId(id);
// Keep aligned with apps/zalo-gateway/src/session/ipc.ts (qrImage and MAX_QR_IMAGE_CHARS).
export const MAX_ZALO_QR_IMAGE_CHARS = 256 * 1024;
export const ZALO_QR_IMAGE_PATTERN = /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/;
export const zaloQrValueSchema = z.strictObject({
  tenantId: z.uuid(),
  image: z.string().max(MAX_ZALO_QR_IMAGE_CHARS).regex(ZALO_QR_IMAGE_PATTERN),
  expiresAt: utcTimestampSchema,
});
export const CHANNEL_ACCOUNT_COMMAND_EVENT = 'channel_account.command';
export const CHANNEL_ACCOUNT_COMMANDS = ['start', 'stop', 'rescan'] as const;
export const channelAccountCommandSchema = z.strictObject({
  channelAccountId: z.uuid(),
  command: z.enum(CHANNEL_ACCOUNT_COMMANDS),
});
export const CHANNEL_ACCOUNT_COMMAND_PATTERN = `t:*:${CHANNEL_ACCOUNT_COMMAND_EVENT}`;
export const channelAccountCommandChannel = (tenantId: string): string =>
  `t:${accountId(tenantId)}:${CHANNEL_ACCOUNT_COMMAND_EVENT}`;
export function parseChannelAccountCommandChannel(channel: string): string | null {
  const parts = channel.split(':');
  if (parts.length !== 3 || parts[0] !== 't' || parts[2] !== CHANNEL_ACCOUNT_COMMAND_EVENT)
    return null;
  const id = parts[1]!;
  return id === id.toLowerCase() && accountIdSchema.safeParse(id).success ? id : null;
}
