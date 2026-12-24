// Gateway ↔ core contract: one stream per account, shared dead letter, and an index set
// written before the account's first entry. Readers must ignore non-UUID index members
// and never build a key from unvalidated data. See apps/zalo-gateway/README.md.
// The core reads the existing group (implicitly creating its own consumer); it never
// creates or changes groups or deletes other consumers, including gateway markers.
// S2-11 publishes commands through the outbox; QR readers check the account in withTenant
// and compare the stored tenantId before serving the expiring Redis value.
import { z } from 'zod';
import {
  externalIdSchema,
  phoneLookupRequestSchema,
  sendCommandSchema,
  utcTimestampSchema,
} from './messaging.ts';
import { zaloAvatarUrlField } from './zalo-avatar.ts';
import { zaloDisplayNameField } from './zalo-display-name.ts';
/** S0 dev/test data: inspected for a startup warning only, never consumed or modified. */
export const ZALO_LEGACY_STREAM = 'zalo:events';
export const ZALO_EVENTS_STREAM_PREFIX = 'zalo:events:';
export const ZALO_DEAD_LETTER_STREAM = 'zalo:events:dead';
/** Redis set of lowercase channel account ids. The core removes (SREM) a removed account once its
 * group read and acked every entry, recording the stream's last id in `<index>:pruned`; the gateway
 * adds an account only when a child starts, so the core itself re-adds a pruned account whose
 * stream got any entry since (checked every prune period). */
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
// `sync_messages`: one phone history sync (zca `syncMessages`, last 14 days); the phone owner confirms.
export const CHANNEL_ACCOUNT_COMMANDS = ['start', 'stop', 'rescan', 'sync_messages'] as const;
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

// Send command path (S2-14, invariant 6): core processor → list → gateway SendCommandServer; claim
// fence; reply box. The core LPUSHes {version, attempt, notAfter, command} onto the account's list
// (FIFO with the gateway's BRPOP; the list expires after ZALO_SEND_COMMAND_TTL_S). The gateway drops
// an envelope past notAfter and may send only after winning `SET claim gateway NX`; it stores the
// result in the reply box (a STRING with a TTL: readable again by a re-run). The core, finding no
// reply within ZALO_SEND_ACCEPT_MS, fences with `SET claim core NX`: whoever holds the claim decides
// whether that attempt can ever be sent. Keys are per account, so a client-chosen
// externalMessageId cannot reach another account's or tenant's keys.
export const ZALO_SEND_COMMAND_PREFIX = 'zalo:send:cmd:';
export const zaloSendCommandKey = (channelAccountId: string): string =>
  ZALO_SEND_COMMAND_PREFIX + accountId(channelAccountId);
export function parseZaloSendCommandKey(key: string): string | null {
  if (!key.startsWith(ZALO_SEND_COMMAND_PREFIX)) return null;
  const id = key.slice(ZALO_SEND_COMMAND_PREFIX.length);
  return id === id.toLowerCase() && accountIdSchema.safeParse(id).success ? id : null;
}
/** Attempt indexes 0..9 (the gateway supervisor accepts up to MAX_SEND_ATTEMPT = 10). */
export const ZALO_SEND_MAX_ATTEMPT = 9;
function sendAttemptKey(kind: string, account: string, message: string, attempt: number): string {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt > ZALO_SEND_MAX_ATTEMPT)
    throw new TypeError('invalid send attempt');
  const externalMessageId = accountIdSchema.safeParse(message);
  if (!externalMessageId.success) throw new TypeError('invalid external message id');
  const id = externalMessageId.data.toLowerCase();
  return `zalo:send:${kind}:${accountId(account)}:${id}:${attempt}`;
}
export const zaloSendClaimKey = (
  channelAccountId: string,
  externalMessageId: string,
  attempt: number,
) => sendAttemptKey('claim', channelAccountId, externalMessageId, attempt);
export const zaloSendReplyKey = (
  channelAccountId: string,
  externalMessageId: string,
  attempt: number,
) => sendAttemptKey('reply', channelAccountId, externalMessageId, attempt);
export const ZALO_SEND_CLAIM_GATEWAY = 'gateway';
export const ZALO_SEND_CLAIM_CORE = 'core';
export const ZALO_SEND_CLAIM_TTL_S = 172_800;
export const ZALO_SEND_REPLY_TTL_S = 3_600;
/** The command list's TTL, refreshed by every push: a list nobody serves does not live forever. */
export const ZALO_SEND_COMMAND_TTL_S = 300;
/** An outbound image's staged bytes outlive the command's accept wait and the provider call. */
export const ZALO_SEND_MEDIA_TTL_S = 300;
/** Redis key of the bytes of one image send (core stages them before the command is pushed). */
export const zaloSendMediaKey = (
  tenantId: string,
  channelAccountId: string,
  externalMessageId: string,
): string => {
  const external = z.uuid().safeParse(externalMessageId);
  if (!external.success) throw new TypeError('invalid external message id');
  return `zalo:send:media:${accountId(tenantId)}:${accountId(channelAccountId)}:${external.data.toLowerCase()}`;
};
/** How long the core waits for a reply before it tries to fence the attempt. */
export const ZALO_SEND_ACCEPT_MS = 15_000;
/** Must stay above the gateway supervisor's SEND_RESULT_MS (120 s), checked by a gateway test. */
export const ZALO_SEND_RESULT_WAIT_MS = 150_000;
export const zaloSendRequestSchema = z.strictObject({
  version: z.literal(1),
  attempt: z.int().min(0).max(ZALO_SEND_MAX_ATTEMPT),
  /** Epoch ms (push time + the core's accept wait): past it the gateway drops the envelope. */
  notAfter: z.int().positive(),
  command: sendCommandSchema,
});
export type ZaloSendRequest = z.infer<typeof zaloSendRequestSchema>;

// Profile lookups: core LPUSH + EXPIRE, gateway BRPOP; only the reply box holds the full phone
// in Redis, for at most 120 seconds. The longer-lived gateway cache stays in RAM only.
export const ZALO_PROFILE_COMMAND_PREFIX = 'zalo:profile:cmd:';
export const zaloProfileCommandKey = (channelAccountId: string): string =>
  ZALO_PROFILE_COMMAND_PREFIX + accountId(channelAccountId);
export const zaloProfileReplyKey = (channelAccountId: string, requestId: string): string =>
  `zalo:profile:reply:${accountId(channelAccountId)}:${accountId(requestId)}`;
export const ZALO_PROFILE_COMMAND_TTL_S = 60;
export const ZALO_PROFILE_REPLY_TTL_S = 120;
export const ZALO_PROFILE_WAIT_MS = 10_000;
/** S29-01: how many uids one batch lookup may ask (one provider call, one quota slot). */
export const ZALO_PROFILE_BATCH_MAX = 50;
const zaloProfileUidSchema = z.union([
  externalIdSchema,
  z.array(externalIdSchema).min(2).max(ZALO_PROFILE_BATCH_MAX),
]);
export const zaloProfileRequestSchema = z.strictObject({
  version: z.literal(1),
  requestId: z.uuid(),
  tenantId: z.uuid(),
  channelAccountId: z.uuid(),
  // A list is a batch lookup, answered with `zaloProfileBatchReplySchema` or an error.
  uid: zaloProfileUidSchema,
  notAfter: z.int().positive(),
});
export const zaloProfileReplySchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('found'),
    phone: z
      .string()
      .regex(/^\+[1-9]\d{1,14}$/)
      .nullable(),
    globalId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,128}$/)
      .nullable(),
    // S26-01: a missing key or an unusable URL parses to null (the avatar is optional, best effort).
    avatarUrl: zaloAvatarUrlField,
    // Zalo's display name: a missing key or an unusable value parses to null.
    displayName: zaloDisplayNameField,
  }),
  // The provider answered but parseZaloProfile found no profile for this uid.
  z.strictObject({ status: z.literal('missing') }),
  z.strictObject({
    status: z.literal('error'),
    code: z.enum(['rate_limited', 'not_connected', 'timeout', 'failed', 'unavailable']),
  }),
]);
/** A batch answer: the uids Zalo showed; one that was asked and is absent here has no profile. */
export const zaloProfileBatchReplySchema = z.strictObject({
  status: z.literal('batch'),
  profiles: z
    .array(z.strictObject({ uid: externalIdSchema, reply: zaloProfileReplySchema.options[0] }))
    .max(ZALO_PROFILE_BATCH_MAX),
});
export const zaloProfileAnswerSchema = z.union([
  zaloProfileReplySchema,
  zaloProfileBatchReplySchema,
]);
export type ZaloProfileBatchReply = z.infer<typeof zaloProfileBatchReplySchema>;
export type ZaloProfileAnswer = z.infer<typeof zaloProfileAnswerSchema>;
export type ZaloProfileRequest = z.infer<typeof zaloProfileRequestSchema>;
export type ZaloProfileReply = z.infer<typeof zaloProfileReplySchema>;

// Phone lookups (S11-01): the profile transport. Keys carry ids only, never a phone. The reply is a
// PhoneLookupResult (phoneLookupResultSchema); the core checks its whole tuple against its request.
export const ZALO_LOOKUP_COMMAND_PREFIX = 'zalo:lookup:cmd:';
export const zaloLookupCommandKey = (channelAccountId: string): string =>
  ZALO_LOOKUP_COMMAND_PREFIX + accountId(channelAccountId);
export const zaloLookupReplyKey = (channelAccountId: string, requestId: string): string =>
  `zalo:lookup:reply:${accountId(channelAccountId)}:${accountId(requestId)}`;
export const ZALO_LOOKUP_COMMAND_TTL_S = 30;
export const ZALO_LOOKUP_REPLY_TTL_S = 120;
/** The overall deadline of one request; a later `notAfter` is cut to it. */
export const ZALO_LOOKUP_WAIT_MS = 10_000;
export const ZALO_LOOKUP_MAX_COMMAND_BYTES = 1_024;
export const zaloLookupRequestSchema = z.strictObject({
  version: z.literal(1),
  requestId: z.uuid(),
  ...phoneLookupRequestSchema.shape,
  notAfter: z.int().positive(),
});
export type ZaloLookupRequest = z.infer<typeof zaloLookupRequestSchema>;

// Portal verification codes (S11-04): the core asks the gateway to send the fixed code message to one
// customer's Zalo. The code and the uid never reach Redis in the clear: `sealed` is an envelope
// (binding `zaloVerifyBinding(requestId)`) whose payload is `zaloVerifyPayloadSchema`. The reply is a
// SendResult whose `externalMessageId` is the code id.
export const ZALO_VERIFY_COMMAND_PREFIX = 'zalo:verify:cmd:';
export const zaloVerifyCommandKey = (channelAccountId: string): string =>
  ZALO_VERIFY_COMMAND_PREFIX + accountId(channelAccountId);
export function parseZaloVerifyCommandKey(key: string): string | null {
  if (!key.startsWith(ZALO_VERIFY_COMMAND_PREFIX)) return null;
  const id = key.slice(ZALO_VERIFY_COMMAND_PREFIX.length);
  return id === id.toLowerCase() && accountIdSchema.safeParse(id).success ? id : null;
}
export const zaloVerifyClaimKey = (channelAccountId: string, requestId: string): string =>
  `zalo:verify:claim:${accountId(channelAccountId)}:${accountId(requestId)}`;
export const zaloVerifyReplyKey = (channelAccountId: string, requestId: string): string =>
  `zalo:verify:reply:${accountId(channelAccountId)}:${accountId(requestId)}`;
export const ZALO_VERIFY_COMMAND_TTL_S = 60;
export const ZALO_VERIFY_SEALED_MAX_CHARS = 1_024;
export const zaloVerifyBinding = (requestId: string): string => {
  const id = z.uuid().safeParse(requestId);
  if (!id.success) throw new TypeError('invalid verification request id');
  return `customer_verification_codes.delivery:${id.data.toLowerCase()}`;
};
export const zaloVerifyRequestSchema = z.strictObject({
  version: z.literal(1),
  requestId: z.uuid(),
  tenantId: z.uuid(),
  channelAccountId: z.uuid(),
  notAfter: z.int().positive(),
  sealed: z
    .string()
    .max(ZALO_VERIFY_SEALED_MAX_CHARS)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export type ZaloVerifyRequest = z.infer<typeof zaloVerifyRequestSchema>;
export const zaloVerifyPayloadSchema = z.strictObject({
  code: z.string().regex(/^\d{6}$/),
  uid: externalIdSchema,
});
export type ZaloVerifyPayload = z.infer<typeof zaloVerifyPayloadSchema>;
