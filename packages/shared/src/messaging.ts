// Provider-neutral messaging contracts (CLAUDE.md invariants 4-6, ADR 0001); zca-js stays in
// apps/zalo-gateway. Field names follow normalize() in docs/research/zca-spike/src/main.ts.
import { z } from 'zod';
import { isWellFormedText, normalizePhone } from './auth.ts';

/** `zalo_personal` is Phase 1 (zca-js). `zalo_oa` is reserved for Phase 2 and not implemented. */
export const CHANNEL_KINDS = ['zalo_personal', 'zalo_oa'] as const;
export const channelKindSchema = z.enum(CHANNEL_KINDS);
export type ChannelKind = z.infer<typeof channelKindSchema>;

// `taken_over` (close 3000/3003: Zalo Web opened elsewhere) is terminal, never auto-restarted;
// `blocked`: the supervisor gave up or Zalo blocked the account. Both need the owner.
export const SESSION_STATES = [
  'qr_required',
  'connecting',
  'connected',
  'disconnected',
  'taken_over',
  'blocked',
] as const;
export const sessionStateSchema = z.enum(SESSION_STATES);
export type SessionState = z.infer<typeof sessionStateSchema>;
/** States that only a person can leave (scan the QR again): no new staff message is accepted.
 * `disconnected` / `connecting` recover by themselves, so those messages wait in the queue. */
export const RECONNECT_REQUIRED_STATES = ['qr_required', 'taken_over', 'blocked'] as const;
/** `disconnected` with one of these: the gateway stopped for good (supervisor terminal exits), or
 * will only show the QR nobody scanned once more (`qr_timeout`). */
const TERMINAL_DISCONNECT_REASONS = [
  'qr_timeout',
  'qr_declined',
  'qr_expired',
  'unknown_terminal',
  'self_uid_invalid',
];
export const needsReconnect = (state: string, reason: string | null): boolean =>
  (RECONNECT_REQUIRED_STATES as readonly string[]).includes(state) ||
  (state === 'disconnected' && reason !== null && TERMINAL_DISCONNECT_REASONS.includes(reason));

// Echoes: `staff`/`campaign` when the gateway matched our command (fast path, with a valid uuid
// externalMessageId); an echo without one is an unmatched, provisional `other_device` row that the
// core merges with the queued row when `sent` arrives, in either order, on externalEventId or
// (channelAccountId, threadId, cliMsgId), durably via unique (channel_account_id, zalo_msg_id).
// The core never downgrades a matched staff/campaign row (invariant 5).
export const MESSAGE_ORIGINS = ['customer', 'other_device', 'staff', 'campaign', 'system'] as const;
export const messageOriginSchema = z.enum(MESSAGE_ORIGINS);
export type MessageOrigin = z.infer<typeof messageOriginSchema>;

export const sendOriginSchema = messageOriginSchema.extract(['staff', 'campaign']);

/** Manual chat goes before reminders, reminders before campaigns (invariant 6). */
export const sendPrioritySchema = z.enum(['manual', 'reminder', 'campaign']);

export const threadTypeSchema = z.enum(['user', 'group']);
export type ThreadType = z.infer<typeof threadTypeSchema>;

// Provider id, only meaningful with its channelAccountId (invariant 5, Q-07). The gateway passes
// strings: real Zalo ids (~19 digits) lose precision as JSON numbers; only non-negative safe
// integers are converted, others are rejected.
export const externalIdSchema = z
  .union([z.string(), z.int().nonnegative().transform(String)])
  .pipe(z.string().trim().min(1).max(128));

// Date and time with an explicit zone; local times without one are ambiguous and refused.
const ZONED_ISO =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(:\d{2})?(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/i;

/** Epoch ms → ISO `Z`, only inside years 0000-9999 (`toISOString` throws outside ±8.64e15). */
const fromEpochMs = (ms: number) => {
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  const iso = new Date(ms).toISOString();
  return /^\d{4}-/.test(iso) ? iso : null;
};

// Epoch ms (zca's native `ts`, number or numeric string) or ISO 8601 with Z, ±HH:MM, ±HHMM or ±HH
// (seconds optional) → UTC `Z`, else null. Roll-over (02-30, T24:00) is refused by round-trip.
export function toUtcInstant(value: unknown): string | null {
  if (typeof value === 'number') return fromEpochMs(value);
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (/^\d{1,16}$/.test(v)) return fromEpochMs(Number(v));
  const m = ZONED_ISO.exec(v);
  if (!m) return null;
  const [, date, hm, sec = ':00', frac = '', zone = 'Z'] = m;
  const hhmm = zone.slice(1).replace(':', '');
  const offsetMin = /z/i.test(zone)
    ? 0
    : (zone[0] === '-' ? -1 : 1) * (Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(2) || 0));
  const wallMs = Date.parse(`${date}T${hm}${sec}.${frac.slice(0, 3).padEnd(3, '0')}Z`);
  if (fromEpochMs(wallMs)?.slice(0, 19) !== `${date}T${hm}${sec}`) return null; // roll-over
  return fromEpochMs(wallMs - offsetMin * 6e4);
}

/** Required UTC instant (invariant 10): rejected only when `toUtcInstant` cannot read it. */
export const utcTimestampSchema = z
  .union([z.string(), z.number()])
  .transform(toUtcInstant)
  .pipe(z.string());

// Optional instant (`ts`, `sentAt`, `lastProbeAt`): missing or invalid → null (invariant 4). Order
// messages by `ts ?? receivedAt`.
const providerTsSchema = z.unknown().transform(toUtcInstant).catch(null);

const nonBlank = (s: string) => s.trim().length > 0;

/**
 * Event id of an own message the provider gave no message id for (a phone sync of a text typed on that
 * phone). Not a provider id: the core dedupes it on `(conversation, cliMsgId)` and never stores it as
 * one. Zalo ids are digits only, so it cannot collide.
 */
export const clientOnlyEventId = (threadId: string, cliMsgId: string) =>
  `cli.${threadId}.${cliMsgId}`;

/** Provider ids that only decorate a message: an empty, missing or malformed value becomes null. */
const optionalIdSchema = externalIdSchema.nullable().catch(null);

/** Keeps at most `max` code points: inbound text is cut, never rejected (invariant 4). */
const cut = (max: number) => (s: string) => [...s.slice(0, 2 * max)].slice(0, max).join('');

/** Cosmetic provider text (CDN links, names, captions): cut to 2000 code points; blank → null. */
const optionalTextSchema = z.string().refine(nonBlank).transform(cut(2000)).nullable().catch(null);

/** `msgType` of a message without one (or with a blank one); such messages are still stored. */
export const UNKNOWN_MSG_TYPE = 'unknown';

// The (tenantId, channelAccountId) pair is asserted by the producer, not proven: a consumer loads
// the channel account inside withTenant(tenantId) and fails if it is not found (invariant 1).
const scoped = { tenantId: z.uuid(), channelAccountId: z.uuid() };

/** The account's own Zalo uid, once known: tells the spa's own recalls and echoes apart. */
const selfUid = externalIdSchema.nullable().optional();

/** The account a channel instance serves (strict input). Events and commands carry the same scope. */
export const accountScopeSchema = z.strictObject({ ...scoped, kind: channelKindSchema, selfUid });
export type AccountScope = z.infer<typeof accountScopeSchema>;

/** Trusted internal lookup input; VN is only the default region, never a country restriction. */
export const phoneLookupRequestSchema = z.strictObject({
  ...scoped,
  phone: z.string().max(128).transform(normalizePhone).pipe(z.string()),
});
export type PhoneLookupRequest = z.infer<typeof phoneLookupRequestSchema>;

// Results bind to the canonical request. These identities are private, not public customer DTOs
// or proof of phone ownership. A consumer must check the entire tuple against its own request.
const phoneLookupBinding = {
  ...scoped,
  phone: z
    .string()
    .max(16)
    .refine((phone) => normalizePhone(phone) === phone),
};
export const phoneLookupResultSchema = z.discriminatedUnion('status', [
  z.object({
    ...phoneLookupBinding,
    status: z.literal('found'),
    uid: z.string().trim().min(1).max(128),
    globalId: z.string().trim().min(1).max(128).nullable(),
    /** The Zalo name, when the answer has one: getUserInfo is far too scarce to ask for each phone. */
    name: z.string().trim().min(1).max(200).nullable().optional().catch(null),
  }),
  z.object({ ...phoneLookupBinding, status: z.literal('not_found') }),
  z.object({ ...phoneLookupBinding, status: z.literal('blocked') }),
  z.object({ ...phoneLookupBinding, status: z.literal('rate_limited') }),
  z.object({ ...phoneLookupBinding, status: z.literal('not_connected') }),
  z.object({
    ...phoneLookupBinding,
    status: z.literal('failed'),
    reason: z.enum(['provider_error', 'malformed_result', 'quota_unavailable', 'timeout']),
  }),
]);
export type PhoneLookupResult = z.infer<typeof phoneLookupResultSchema>;

// Attachment fields are cosmetic: a value that is not a URL never rejects the message (invariant 4).
// Only an https `MediaRef.href` is ever downloaded (see mediaRefSchema).
export const attachmentSchema = z.object({
  /** Provider CDN URL. Public and expiring: download to S3 at once, never hand it to a browser. */
  href: optionalTextSchema,
  thumb: optionalTextSchema,
  description: optionalTextSchema,
  /** Provider-specific parameters (size, duration, file name), kept as an opaque JSON string. */
  params: optionalTextSchema,
});
export type Attachment = z.infer<typeof attachmentSchema>;

/** An attachment with no usable field is no attachment. */
const messageAttachmentSchema = attachmentSchema
  .transform((a) => (Object.values(a).some((v) => v !== null) ? a : null))
  .nullable()
  .catch(null);

/** S3-15a (US-PUSH-03, brainstorm §3.1): how the gateway received a message. */
export const MESSAGE_DELIVERIES = ['live', 'history'] as const;
export type MessageDelivery = (typeof MESSAGE_DELIVERIES)[number];

// Invariant 4: inbound events strip unknown keys and safeParse never throws. Only scope, event
// kind, an unreadable receivedAt/at and the row identity (externalEventId, threadType, threadId,
// direction + origin) reject; every other field degrades (the raw payload stays in the stream).
const messageBase = z.object({
  type: z.literal('message'),
  ...scoped,
  /** Provider message id (zca `msgId`), unique per `(channelAccountId, externalEventId)`; or a
   * `clientOnlyEventId`. */
  externalEventId: externalIdSchema,
  /** zca `cliMsgId`; on an echo it is the fallback merge key with a `sent` result's `cliMsgId`. */
  cliMsgId: optionalIdSchema,
  threadType: threadTypeSchema,
  threadId: externalIdSchema,
  senderUid: optionalIdSchema,
  senderName: optionalTextSchema,
  /** Provider type as received (`webchat`, `chat.photo`, ...); missing or blank → `unknown`. */
  msgType: z.string().trim().min(1).transform(cut(2000)).catch(UNKNOWN_MSG_TYPE),
  /** Provider send time, null when missing or invalid. Order by `ts ?? receivedAt`. */
  ts: providerTsSchema,
  /** When the gateway received the event (its own UTC clock), so it is always set. */
  receivedAt: utcTimestampSchema,
  quoteMsgId: optionalIdSchema,
  /** At most 20000 code points (longer text is cut); non-string → null. */
  text: z.string().transform(cut(20000)).nullable().catch(null),
  /** Missing, null, malformed or without any usable field → null (a plain text message has none). */
  attachment: messageAttachmentSchema,
  /**
   * S3-15a: `live` only for a `message` listener event; `old_messages` (catch-up), a missing or
   * unknown value (stream entries written before this field, an older gateway) → `history`: never
   * pushed (brainstorm §3.1).
   */
  delivery: z.enum(MESSAGE_DELIVERIES).catch('history'),
  /** Zalo made this card by itself (a birthday, a new friend: "send a sticker"). Nobody wrote it, so
   * the core keeps only the raw event. Absent from an older gateway. */
  automatic: z.literal(true).optional().catch(undefined),
});

// inbound = customer; outbound = staff/campaign (matched command id) or other_device (no id).
// `direction` follows `origin` (missing or contradicting → derived). A stray id on
// customer/other_device → null; staff/campaign without a uuid id → unmatched other_device.
const messageByOrigin = z.discriminatedUnion('origin', [
  messageBase.extend({
    direction: z.literal('inbound').catch('inbound'),
    origin: z.literal('customer'),
    externalMessageId: z.null().catch(null),
  }),
  messageBase.extend({
    direction: z.literal('outbound').catch('outbound'),
    origin: z.literal('other_device'),
    externalMessageId: z.null().catch(null),
  }),
  messageBase.extend({
    direction: z.literal('outbound').catch('outbound'),
    origin: sendOriginSchema,
    externalMessageId: z.uuid().nullable().catch(null),
  }),
]);
type MessageFields = Omit<z.output<typeof messageByOrigin>, 'origin' | 'externalMessageId'>;
type Correlation =
  | { direction: 'inbound'; origin: 'customer'; externalMessageId: null }
  | { direction: 'outbound'; origin: 'other_device'; externalMessageId: null }
  | { direction: 'outbound'; origin: 'staff' | 'campaign'; externalMessageId: string };
export type InboundMessage = MessageFields & Correlation;

export const inboundMessageSchema = messageByOrigin.transform((m): InboundMessage =>
  m.origin === 'customer' || m.externalMessageId !== null
    ? (m as InboundMessage)
    : { ...m, direction: 'outbound', origin: 'other_device', externalMessageId: null },
);

/** zca boolean flag: true/false, 1/0, '1'/'0', 'true'/'false' in any case; anything else → null. */
export const zcaFlag = z.unknown().transform((v) => {
  const t = typeof v === 'string' ? v.trim().toLowerCase() : v;
  if (t === true || t === 1 || t === '1' || t === 'true') return true;
  if (t === false || t === 0 || t === '0' || t === 'false') return false;
  return null;
});

/** A message recalled by its sender (zca `undo`, which carries the original msgId). */
export const inboundRecallSchema = z
  .object({
    type: z.literal('recall'),
    ...scoped,
    externalEventId: externalIdSchema,
    recalledMsgId: externalIdSchema,
    /** The recalled message's `cliMsgId`, for a row stored without its provider id. */
    recalledCliMsgId: optionalIdSchema.optional(),
    threadType: threadTypeSchema,
    threadId: externalIdSchema,
    senderUid: optionalIdSchema,
    // zca `isSelf` (the spa recalled its own message). Missing/unrecognized → senderUid === selfUid
    // when both are known, else null: the core resolves it from the recalled row's direction.
    isSelf: zcaFlag.optional(),
    /** The account's own uid as the gateway knows it; only used for the isSelf fallback. */
    selfUid: optionalIdSchema.optional(),
    ts: providerTsSchema,
    receivedAt: utcTimestampSchema,
  })
  .transform(({ isSelf, selfUid, ...r }) => ({
    ...r,
    isSelf: isSelf ?? (r.senderUid !== null && selfUid != null ? r.senderUid === selfUid : null),
  }));
export type InboundRecall = z.infer<typeof inboundRecallSchema>;

/** `reason` of a status whose reason is not a machine code; the code itself is dropped. */
export const UNKNOWN_STATUS_REASON = 'unknown';

// Only scope, state and `at` reject a status: a malformed detail must never lose a `taken_over` or
// `blocked` alert (invariant 4), so it degrades instead.
const sessionStatusShape = {
  ...scoped,
  state: sessionStateSchema,
  selfUid: optionalIdSchema.optional(),
  /** Stable machine code (`listener_closed`, `probe_timeout`, ...); anything else → `unknown`. */
  reason: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/)
    .nullable()
    .catch(({ input }) => (input == null ? null : UNKNOWN_STATUS_REASON)),
  /**
   * WebSocket close code when the state came from a close (1006, 3000, 3003). Invalid or outside
   * 1000-4999 (the DB CHECK on channel_accounts and channel_account_status_events) → null.
   */
  closeCode: z.int().min(1000).max(4999).nullable().catch(null),
  /** Last liveness probe that got an answer; missing or invalid → null. */
  lastProbeAt: providerTsSchema,
  at: utcTimestampSchema,
};

// Spike: a dead socket can still look open. A `connected` status with lastProbeAt null (missing or
// malformed) is kept, never dropped (owner decision 20/10): the UI shows it as not probed yet.
export const sessionStatusSchema = z.object(sessionStatusShape);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const sessionStatusEventSchema = sessionStatusSchema.extend({ type: z.literal('status') });
export type SessionStatusEvent = z.infer<typeof sessionStatusEventSchema>;

// The normalized event, without the raw payload: the gateway XADDs the raw payload to the durable
// stream first (invariant 4), then this event, linked by `externalEventId` for replay.
export const inboundEventSchema = z.discriminatedUnion('type', [
  inboundMessageSchema,
  inboundRecallSchema,
  sessionStatusEventSchema,
]);
export type InboundEvent = z.infer<typeof inboundEventSchema>;

/** Longest outgoing text, in Unicode code points (not UTF-16 units). */
export const SEND_TEXT_MAX = 4000;
/** Outbound image formats accepted by the composer and sent through zca-js 2.2.0 (S14-14 CRM). */
export const SEND_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
] as const;
export type SendImageMimeType = (typeof SEND_IMAGE_MIME_TYPES)[number];
/** Same 25 MiB cap as workshopman-crm's `channel.MaxMediaBytes` for one outbound image. */
export const MAX_SEND_IMAGE_BYTES = 25 * 1024 * 1024;

// Outgoing text is sent exactly as written (leading indentation and newlines kept). Not blank, at
// most SEND_TEXT_MAX code points (counted like inbound `cut`, not UTF-16 units); no NUL (PostgreSQL
// text cannot store it) and no lone surrogate (not valid UTF-8).
const sendTextSchema = z
  .string()
  .refine((t) => nonBlank(t) && [...t].length <= SEND_TEXT_MAX, 'blank or too long')
  .refine((t) => !t.includes('\u0000') && isWellFormedText(t), 'NUL or lone surrogate');

// Outgoing commands stay strict: an unknown key there is a caller bug, not provider drift.
export const sendContentSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: sendTextSchema }),
  // One stored image staged in Redis under zaloSendMediaKey(tenant, account, externalMessageId);
  // the core verifies size and sha256 against the staged bytes before the provider call.
  z.strictObject({
    type: z.literal('image'),
    mimeType: z.enum(SEND_IMAGE_MIME_TYPES),
    sizeBytes: z.int().positive().max(MAX_SEND_IMAGE_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    /** US-CMP-26: text sent as the photo's description, one message (jpg/png/webp only). */
    caption: sendTextSchema.optional(),
  }),
]);
export type SendContent = z.infer<typeof sendContentSchema>;

// One outgoing message. The core creates the `queued` row with `externalMessageId` before the
// command reaches the per-account queue, so the result and the echo match it in either order.
export const sendCommandSchema = z.strictObject({
  ...scoped,
  externalMessageId: z.uuid(),
  origin: sendOriginSchema,
  priority: sendPrioritySchema,
  threadType: threadTypeSchema,
  threadId: externalIdSchema,
  content: sendContentSchema,
  quoteMsgId: externalIdSchema.nullable(),
});
export type SendCommand = z.infer<typeof sendCommandSchema>;

export const sendErrorCodeSchema = z.enum([
  'not_connected',
  'rate_limited',
  'blocked',
  'invalid_recipient',
  'temporary',
  'unknown',
  'quote_unsupported', // the channel cannot send this quote: refused, never sent without it
  'invalid_command', // the gateway refused the command itself (a caller bug): never sent
]);
export type SendErrorCode = z.infer<typeof sendErrorCodeSchema>;

// Never retried: blocked/invalid_recipient risk the account; `unknown` (e.g. a timeout after the
// request left) may have reached the customer and is reconciled via catch-up. `temporary` and
// `not_connected` are only for failures known to happen before the request left.
export const NON_RETRYABLE_SEND_ERRORS: readonly SendErrorCode[] = [
  'blocked',
  'invalid_recipient',
  'unknown',
  'quote_unsupported',
  'invalid_command',
];

// tenantId lets the result consumer open withTenant (invariant 1) without a lookup outside RLS.
// Results are provider output like inbound events: unknown keys are stripped and only the scope,
// status and externalMessageId (the row to update) reject, so a successful send always parses.
const resultBase = { ...scoped, externalMessageId: z.uuid() };
export const sendResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('sent'),
    ...resultBase,
    // Provider msgId; null when zca succeeded without `message.msgId` (never report that as failed:
    // a retry sends twice, invariant 6). The echo is then merged on (threadId, cliMsgId). With both
    // null the core keeps the provisional other_device row and the send row and reconciles them at
    // catch-up (thread + time + text); it never re-sends.
    externalEventId: optionalIdSchema,
    /** zca `cliMsgId` of the sent message, when known; missing or malformed → null. */
    cliMsgId: optionalIdSchema,
    /** Gateway clock at send; unreadable → null (the consumer uses its own receive time). */
    sentAt: providerTsSchema,
  }),
  z
    .object({
      status: z.literal('failed'),
      ...resultBase,
      /** Unrecognized → `unknown`, which is never retried. */
      error: sendErrorCodeSchema.catch('unknown'),
      /** Bounded retries for temporary errors; forced to false for NON_RETRYABLE ones. */
      retryable: z.boolean().catch(false),
      /** The provider's numeric code, never its text; absent = Zalo gave no answer. */
      sdkCode: z.int().min(-1_000_000).max(1_000_000).optional().catch(undefined),
    })
    .transform((r) =>
      NON_RETRYABLE_SEND_ERRORS.includes(r.error) ? { ...r, retryable: false } : r,
    ),
]);
export type SendResult = z.infer<typeof sendResultSchema>;

// WHATWG URL normalizes IPv4 forms (decimal, hex) to dotted quads and IPv6 to `[...]`. Never
// throws: a failed z.url() does not stop this refine, so unparseable input is refused here too.
const isNamedPublicHost = (href: string) => {
  const url = URL.parse(href);
  if (!url || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.startsWith('[')) return false;
  return !/^\d{1,3}(\.\d{1,3}){3}$/.test(host);
};

// Baseline only (https, no credentials, IP-literal or localhost host), NOT the SSRF guard: the
// gateway adapter checks its Zalo CDN host allowlist before fetching (follow-up #69).
export const mediaRefSchema = z.strictObject({
  ...scoped,
  externalEventId: externalIdSchema,
  href: z.url({ protocol: /^https$/ }).refine(isNamedPublicHost, 'host not allowed'),
});
export type MediaRef = z.infer<typeof mediaRefSchema>;

/** Default cap for one download: Zalo videos and files can be tens of MB. */
export const DEFAULT_MEDIA_MAX_BYTES = 50 * 1024 * 1024;

// `maxBytes` caps one download (check Content-Length, count bytes, abort past the cap). Optional,
// defaults to and capped at DEFAULT_MEDIA_MAX_BYTES; non-positive or non-integer values are
// rejected. Resolve with `mediaDownloadOptionsSchema.parse`. Streaming to S3 is a follow-up.
export const mediaDownloadOptionsSchema = z
  .strictObject({
    maxBytes: z
      .int()
      .positive()
      .transform((n) => Math.min(n, DEFAULT_MEDIA_MAX_BYTES))
      .default(DEFAULT_MEDIA_MAX_BYTES),
  })
  .default({ maxBytes: DEFAULT_MEDIA_MAX_BYTES });
export type MediaDownloadOptions = z.input<typeof mediaDownloadOptionsSchema>;
export type MediaDownload = { contentType: string; bytes: Uint8Array };

// Channels await each listener; the gateway's resolves only after the durable XADD (invariant 4),
// so no ack or catch-up cursor moves before it. If it rejects (durable write failed), the channel
// must not ack that event or advance the cursor, and exits so the supervisor restarts the session
// (spike rule); catch-up then re-delivers it. A failing listener never changes `send`'s outcome.
export type InboundEventListener = (event: InboundEvent) => void | Promise<void>;

// One instance per account: the zca-js session (gateway), FakeChannel (tests), Zalo OA (Phase 2).
// Sends reach `send` only through the per-account queue (invariant 6).
export interface MessagingChannel {
  readonly kind: ChannelKind;
  start(account: AccountScope): Promise<void>;
  stop(): Promise<void>;
  /** Subscribes to events; returns the unsubscribe function. */
  onEvent(listener: InboundEventListener): () => void;
  send(command: SendCommand): Promise<SendResult>;
  /** Internal phone lookup; production calls enter the account's serialized lookup lane. */
  lookup(request: PhoneLookupRequest): Promise<PhoneLookupResult>;
  downloadMedia(ref: MediaRef, options?: MediaDownloadOptions): Promise<MediaDownload>;
  status(): SessionStatus | null;
}
