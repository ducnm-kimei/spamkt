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

// Self echoes are classified by matching `externalMessageId`, never by arrival order:
// `staff`/`campaign` when it matches a command we sent, otherwise `other_device` (spa's phone).
export const MESSAGE_ORIGINS = ['customer', 'other_device', 'staff', 'campaign'] as const;
export const messageOriginSchema = z.enum(MESSAGE_ORIGINS);
export type MessageOrigin = z.infer<typeof messageOriginSchema>;

export const sendOriginSchema = messageOriginSchema.extract(['staff', 'campaign']);

/** Manual chat goes before reminders, reminders before campaigns (invariant 6). */
export const sendPrioritySchema = z.enum(['manual', 'reminder', 'campaign']);

export const threadTypeSchema = z.enum(['user', 'group']);
export type ThreadType = z.infer<typeof threadTypeSchema>;

/**
 * A provider id (Zalo uid, thread id, msgId) as a string. The gateway converts numeric ids before
 * validation. Meaningless without the `channelAccountId` it was seen under (invariant 5, Q-07).
 */
export const externalIdSchema = z.string().trim().min(1).max(128);

/** UTC instant, ISO 8601 with `Z` (invariant 10). */
export const utcTimestampSchema = z.iso.datetime();

/** Provider ids that only decorate a message: an empty, missing or malformed value becomes null. */
const optionalIdSchema = z.preprocess(
  (v) => (externalIdSchema.safeParse(v).success ? v : null),
  externalIdSchema.nullable(),
);

/** Cosmetic provider text (CDN links, names, captions): kept as given, empty or non-string → null. */
const optionalTextSchema = z.preprocess(
  (v) => (typeof v === 'string' && v.trim().length > 0 ? v : null),
  z.string().nullable(),
);

/** `msgType` of a message without one (or with an empty one); such messages are still stored. */
export const UNKNOWN_MSG_TYPE = 'unknown';

const scoped = { tenantId: z.uuid(), channelAccountId: z.uuid() };

/** The account's own Zalo uid, once known: tells the spa's own recalls and echoes apart. */
const selfUid = optionalIdSchema.optional();

/** The account a channel instance serves. Every event and command carries the same scope. */
export const accountScopeSchema = z.strictObject({ ...scoped, kind: channelKindSchema, selfUid });
export type AccountScope = z.infer<typeof accountScopeSchema>;

// Attachment fields are cosmetic: a value that is not a URL never rejects the message (invariant 4).
// Downloaders must still validate the URL (scheme, host allowlist) before fetching it.
export const attachmentSchema = z.object({
  /** Provider CDN URL. Public and expiring: download to S3 at once, never hand it to a browser. */
  href: optionalTextSchema,
  thumb: optionalTextSchema,
  description: optionalTextSchema,
  /** Provider-specific parameters (size, duration, file name), kept as an opaque JSON string. */
  params: optionalTextSchema,
});
export type Attachment = z.infer<typeof attachmentSchema>;

// Invariant 4: a parse failure loses the message. Only identity and scope fields are strict
// (tenantId, channelAccountId, externalEventId, threadType, threadId, ts, direction/origin);
// every cosmetic field degrades to null or `unknown` instead of rejecting.
export const inboundMessageSchema = z
  .strictObject({
    type: z.literal('message'),
    ...scoped,
    /** Provider message id (zca `msgId`); unique per `(channelAccountId, externalEventId)`. */
    externalEventId: externalIdSchema,
    cliMsgId: optionalIdSchema,
    threadType: threadTypeSchema,
    threadId: externalIdSchema,
    senderUid: optionalIdSchema,
    senderName: optionalTextSchema,
    direction: z.enum(['inbound', 'outbound']),
    origin: messageOriginSchema,
    /** Set when an outbound echo matched one of our send commands. */
    externalMessageId: z.uuid().nullable(),
    /** Provider type as received (`webchat`, `chat.photo`, ...); missing or empty → `unknown`. */
    msgType: z.preprocess(
      (v) => (typeof v === 'string' && v.trim().length > 0 ? v : UNKNOWN_MSG_TYPE),
      z.string(),
    ),
    ts: utcTimestampSchema,
    quoteMsgId: optionalIdSchema,
    text: z.string().nullable().catch(null),
    attachment: attachmentSchema.nullable(),
  })
  .superRefine((m, ctx) => {
    // inbound = customer; outbound = ours (staff/campaign, with our id) or the spa's phone
    // (other_device, no id). An outbound echo the gateway could not correlate is other_device.
    const ours = m.origin === 'staff' || m.origin === 'campaign';
    if ((m.direction === 'inbound') !== (m.origin === 'customer')) {
      ctx.addIssue({ code: 'custom', path: ['origin'], message: 'origin contradicts direction' });
    }
    if (ours !== (m.externalMessageId !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['externalMessageId'],
        message: 'staff/campaign need an externalMessageId; customer/other_device have none',
      });
    }
  });
export type InboundMessage = z.infer<typeof inboundMessageSchema>;

/** A message recalled by its sender (zca `undo`, which carries the original msgId). */
export const inboundRecallSchema = z.strictObject({
  type: z.literal('recall'),
  ...scoped,
  externalEventId: externalIdSchema,
  recalledMsgId: externalIdSchema,
  threadType: threadTypeSchema,
  threadId: externalIdSchema,
  senderUid: optionalIdSchema,
  /** zca `isSelf`: the spa recalled its own message (from CRM or the phone), not the customer. */
  isSelf: z.boolean(),
  ts: utcTimestampSchema,
});
export type InboundRecall = z.infer<typeof inboundRecallSchema>;

export const sessionStatusSchema = z.strictObject({
  ...scoped,
  state: sessionStateSchema,
  selfUid,
  /** Stable machine code (`listener_closed`, `probe_timeout`, ...); never SDK error text. */
  reason: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/)
    .nullable(),
  /** WebSocket close code when the state came from a close (1006, 3000, 3003). */
  closeCode: z.number().int().nullable(),
  /** Last liveness probe that got an answer; `connected` is only claimed after one. */
  lastProbeAt: utcTimestampSchema.nullable(),
  at: utcTimestampSchema,
});
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const sessionStatusEventSchema = sessionStatusSchema.extend({ type: z.literal('status') });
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

export const sendContentSchema = z.discriminatedUnion('type', [
  // Sent exactly as written (leading indentation and newlines kept); only blank text is refused.
  z.strictObject({
    type: z.literal('text'),
    text: z
      .string()
      .max(4000)
      .refine((t) => t.trim().length > 0, 'blank text'),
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

const resultBase = { channelAccountId: z.uuid(), externalMessageId: z.uuid() };
export const sendResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('sent'),
    ...resultBase,
    externalEventId: externalIdSchema,
    sentAt: utcTimestampSchema,
  }),
  z.strictObject({
    status: z.literal('failed'),
    ...resultBase,
    error: sendErrorCodeSchema,
    /** Temporary errors may be retried a bounded number of times; `blocked` never. */
    retryable: z.boolean(),
  }),
]);
export type SendResult = z.infer<typeof sendResultSchema>;

export const mediaRefSchema = z.strictObject({
  ...scoped,
  externalEventId: externalIdSchema,
  href: z.url(),
});
export type MediaRef = z.infer<typeof mediaRefSchema>;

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
  downloadMedia(ref: MediaRef): Promise<MediaDownload>;
  status(): SessionStatus | null;
}
