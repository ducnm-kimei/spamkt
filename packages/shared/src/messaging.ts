// Provider-neutral messaging contracts (CLAUDE.md invariants 4-6, ADR 0001); zca-js stays in
// apps/zalo-gateway. Field names follow normalize() in docs/research/zca-spike/src/main.ts.
import { z } from 'zod';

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

// Self echoes: `staff`/`campaign` when the gateway matched a command we sent (fast path), otherwise
// `other_device`. An uncorrelated echo is provisional: it may be our own send whose SendResult has
// not arrived yet. The core keeps it as a provisional row and merges it with the queued row when the
// `sent` result arrives, in either order, on (channelAccountId, externalEventId) or else
// (channelAccountId, threadId, cliMsgId), durably via unique (channel_account_id, zalo_msg_id). A
// staff/campaign row is never downgraded to other_device (zalo-channel skill, invariant 5).
export const MESSAGE_ORIGINS = ['customer', 'other_device', 'staff', 'campaign'] as const;
export const messageOriginSchema = z.enum(MESSAGE_ORIGINS);
export type MessageOrigin = z.infer<typeof messageOriginSchema>;

export const sendOriginSchema = messageOriginSchema.extract(['staff', 'campaign']);

/** Manual chat goes before reminders, reminders before campaigns (invariant 6). */
export const sendPrioritySchema = z.enum(['manual', 'reminder', 'campaign']);

export const threadTypeSchema = z.enum(['user', 'group']);
export type ThreadType = z.infer<typeof threadTypeSchema>;

/**
 * A provider id (Zalo uid, thread id, msgId) as a string. Meaningless without the
 * `channelAccountId` it was seen under (invariant 5, Q-07). The gateway must pass ids as strings:
 * real Zalo ids are ~19 digits and lose precision as JSON numbers. Only a non-negative safe integer
 * is converted to its decimal string; negative or unsafe numbers are rejected.
 */
export const externalIdSchema = z
  .union([z.string(), z.int().nonnegative().transform(String)])
  .pipe(z.string().trim().min(1).max(128));

/**
 * UTC instant (invariant 10): ISO 8601 with `Z` or a UTC offset, always output as UTC `Z`. The
 * normalized value is re-validated, so a result outside years 0000-9999 is rejected.
 */
export const utcTimestampSchema = z.iso
  .datetime({ offset: true })
  .transform((s) => new Date(s).toISOString())
  .pipe(z.iso.datetime());

/**
 * Provider send time: missing or invalid (including out of range) → null, never a rejection
 * (invariant 4). Events always carry the gateway's `receivedAt`; order them by `ts ?? receivedAt`.
 */
const providerTsSchema = utcTimestampSchema.nullable().catch(null);

const nonBlank = (s: string) => s.trim().length > 0;

/** Provider ids that only decorate a message: an empty, missing or malformed value becomes null. */
const optionalIdSchema = externalIdSchema.nullable().catch(null);

/** Cosmetic provider text (CDN links, names, captions): kept as given, blank or non-string → null. */
const optionalTextSchema = z.string().refine(nonBlank).nullable().catch(null);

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

// Invariant 4: a parse failure loses the message. Inbound events (message, recall, status) strip
// unknown keys, since a newer gateway may add fields. Only tenantId, channelAccountId,
// externalEventId, threadType, threadId, direction and origin (with the externalMessageId it
// implies) reject; every cosmetic field degrades to null or `unknown`.
const messageBase = z.object({
  type: z.literal('message'),
  ...scoped,
  /** Provider message id (zca `msgId`); unique per `(channelAccountId, externalEventId)`. */
  externalEventId: externalIdSchema,
  /** zca `cliMsgId`; on an echo it is the fallback merge key with a `sent` result's `cliMsgId`. */
  cliMsgId: optionalIdSchema,
  threadType: threadTypeSchema,
  threadId: externalIdSchema,
  senderUid: optionalIdSchema,
  senderName: optionalTextSchema,
  /** Provider type as received (`webchat`, `chat.photo`, ...); missing or blank → `unknown`. */
  msgType: z.string().trim().min(1).catch(UNKNOWN_MSG_TYPE),
  /** Provider send time, null when missing or invalid. Order by `ts ?? receivedAt`. */
  ts: providerTsSchema,
  /** When the gateway received the event (its own UTC clock), so it is always set. */
  receivedAt: utcTimestampSchema,
  quoteMsgId: optionalIdSchema,
  text: z.string().nullable().catch(null),
  /** Missing, null, malformed or without any usable field → null (a plain text message has none). */
  attachment: messageAttachmentSchema,
});

// inbound = customer; outbound = ours (staff/campaign, with the id of the matched send command) or
// the spa's phone (other_device, no id). An outbound echo the gateway could not correlate is
// other_device. The union also ties externalMessageId to origin in the inferred type; where it
// carries no information (customer, other_device) a missing key is read as null.
export const inboundMessageSchema = z.discriminatedUnion('origin', [
  messageBase.extend({
    direction: z.literal('inbound'),
    origin: z.literal('customer'),
    externalMessageId: z.null().default(null),
  }),
  messageBase.extend({
    direction: z.literal('outbound'),
    origin: z.literal('other_device'),
    externalMessageId: z.null().default(null),
  }),
  messageBase.extend({
    direction: z.literal('outbound'),
    origin: sendOriginSchema,
    externalMessageId: z.uuid(),
  }),
]);
export type InboundMessage = z.infer<typeof inboundMessageSchema>;

/** zca boolean flag: true/false, 1/0, '1'/'0', 'true'/'false' in any case; anything else → null. */
const zcaFlag = z.unknown().transform((v) => {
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
    threadType: threadTypeSchema,
    threadId: externalIdSchema,
    senderUid: optionalIdSchema,
    /**
     * zca `isSelf`: the spa recalled its own message (from CRM or the phone), not the customer.
     * Missing or unrecognized → `senderUid === selfUid` when both are known, else false; the recall
     * is kept, never dropped (invariant 4).
     */
    isSelf: zcaFlag.optional(),
    /** The account's own uid as the gateway knows it; only used for the isSelf fallback. */
    selfUid: optionalIdSchema.optional(),
    ts: providerTsSchema,
    receivedAt: utcTimestampSchema,
  })
  .transform(({ isSelf, selfUid, ...r }) => ({
    ...r,
    isSelf: isSelf ?? (r.senderUid !== null && r.senderUid === (selfUid ?? null)),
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
  /** WebSocket close code when the state came from a close (1006, 3000, 3003); invalid → null. */
  closeCode: z.int().nullable().catch(null),
  /** Last liveness probe that got an answer; missing or invalid → null. */
  lastProbeAt: utcTimestampSchema.nullable().catch(null),
  at: utcTimestampSchema,
};

// Spike: a dead socket can still look open. A `connected` status with lastProbeAt null (missing or
// malformed) is kept, never dropped (owner decision 20/10): the UI shows it as not probed yet.
export const sessionStatusSchema = z.object(sessionStatusShape);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const sessionStatusEventSchema = z.object({
  type: z.literal('status'),
  ...sessionStatusShape,
});
export type SessionStatusEvent = z.infer<typeof sessionStatusEventSchema>;

/**
 * The normalized event. The raw provider payload is NOT part of it: the gateway XADDs the raw
 * payload to the durable stream first (invariant 4, zalo-channel skill), then this event, both
 * linked by `externalEventId`, so a normalization bug can be replayed from the raw copy.
 */
export const inboundEventSchema = z.discriminatedUnion('type', [
  inboundMessageSchema,
  inboundRecallSchema,
  sessionStatusEventSchema,
]);
export type InboundEvent = z.infer<typeof inboundEventSchema>;

// Outgoing commands stay strict: an unknown key there is a caller bug, not provider drift.
export const sendContentSchema = z.discriminatedUnion('type', [
  // Sent exactly as written (leading indentation and newlines kept); only blank text is refused.
  z.strictObject({
    type: z.literal('text'),
    text: z.string().max(4000).refine(nonBlank, 'blank text'),
  }),
]);
export type SendContent = z.infer<typeof sendContentSchema>;

/**
 * One outgoing message. The core creates the `messages` row (`queued`) with `externalMessageId`
 * before the command reaches the per-account queue, so the result and the echo both match it in
 * either order.
 */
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
]);
export type SendErrorCode = z.infer<typeof sendErrorCodeSchema>;

/**
 * Never retried: retrying a blocked account or a bad recipient only puts the account at risk, and
 * `unknown` (e.g. a timeout after the request went out) may already have reached the customer, so
 * it is reconciled against catch-up instead. `temporary` and `not_connected` are only for failures
 * known to happen before the request left (session down); a timeout after sending is `unknown`.
 */
export const NON_RETRYABLE_SEND_ERRORS: readonly SendErrorCode[] = [
  'blocked',
  'invalid_recipient',
  'unknown',
];

// tenantId lets the result consumer open withTenant (invariant 1) without a lookup outside RLS.
const resultBase = { ...scoped, externalMessageId: z.uuid() };
export const sendResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('sent'),
    ...resultBase,
    /**
     * Provider msgId; null (or missing) when zca sendMessage succeeded without `message.msgId`. A
     * successful send is never reported as failed (a retry would message the customer twice,
     * invariant 6); the core then merges the echo on (channelAccountId, threadId, cliMsgId).
     */
    externalEventId: externalIdSchema.nullable().default(null),
    /** zca `cliMsgId` of the sent message, when known; null or missing → null. */
    cliMsgId: externalIdSchema.nullable().default(null),
    sentAt: utcTimestampSchema,
  }),
  z
    .strictObject({
      status: z.literal('failed'),
      ...resultBase,
      error: sendErrorCodeSchema,
      /**
       * Temporary errors may be retried a bounded number of times; NON_RETRYABLE ones never, so
       * `retryable: true` with such an error is normalized to false rather than rejected.
       */
      retryable: z.boolean(),
    })
    .transform((r) =>
      NON_RETRYABLE_SEND_ERRORS.includes(r.error) ? { ...r, retryable: false } : r,
    ),
]);
export type SendResult = z.infer<typeof sendResultSchema>;

// WHATWG URL normalizes IPv4 forms (decimal, hex) to dotted quads and IPv6 to `[...]`.
const isNamedPublicHost = (href: string) => {
  const host = new URL(href).hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.startsWith('[')) return false;
  return !/^\d{1,3}(\.\d{1,3}){3}$/.test(host);
};

// Baseline only: https, no IP-literal (v4/v6), `localhost` or `*.localhost` host. This is NOT the
// SSRF guard: the gateway adapter checks the host against its Zalo CDN allowlist before fetching
// (configuration in the adapter, follow-up #69).
export const mediaRefSchema = z.strictObject({
  ...scoped,
  externalEventId: externalIdSchema,
  href: z.url({ protocol: /^https$/ }).refine(isNamedPublicHost, 'host not allowed'),
});
export type MediaRef = z.infer<typeof mediaRefSchema>;

/** Default cap for one download: Zalo videos and files can be tens of MB. */
export const DEFAULT_MEDIA_MAX_BYTES = 50 * 1024 * 1024;

/**
 * `maxBytes` caps one download: the implementation checks Content-Length first, counts bytes while
 * reading, and aborts with an error once the cap is passed, never holding more than `maxBytes`.
 * Optional, defaults to and is capped at DEFAULT_MEDIA_MAX_BYTES; Infinity, NaN, fractions and
 * values <= 0 are rejected. Implementations resolve it with `mediaDownloadOptionsSchema.parse`.
 * Streaming the body straight to S3 is a follow-up.
 */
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

/**
 * Channels await each listener. The gateway's listener resolves only after the durable XADD of the
 * raw payload and the event (invariant 4); the channel must not ack or advance its catch-up cursor
 * before that. A listener that throws or rejects must not change the outcome of `send`.
 */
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
  downloadMedia(ref: MediaRef, options?: MediaDownloadOptions): Promise<MediaDownload>;
  status(): SessionStatus | null;
}
