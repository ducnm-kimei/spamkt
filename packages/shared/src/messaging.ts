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

const scoped = { tenantId: z.uuid(), channelAccountId: z.uuid() };

/** The account a channel instance serves. Every event and command carries the same scope. */
export const accountScopeSchema = z.strictObject({ ...scoped, kind: channelKindSchema });
export type AccountScope = z.infer<typeof accountScopeSchema>;

export const attachmentSchema = z.strictObject({
  /** Provider CDN URL. Public and expiring: download to S3 at once, never hand it to a browser. */
  href: z.url().nullable(),
  thumb: z.url().nullable(),
  description: z.string().nullable(),
  /** Provider-specific parameters (size, duration, file name), kept as an opaque JSON string. */
  params: z.string().nullable(),
});
export type Attachment = z.infer<typeof attachmentSchema>;

export const inboundMessageSchema = z.strictObject({
  type: z.literal('message'),
  ...scoped,
  /** Provider message id (zca `msgId`); unique per `(channelAccountId, externalEventId)`. */
  externalEventId: externalIdSchema,
  cliMsgId: externalIdSchema.nullable(),
  threadType: threadTypeSchema,
  threadId: externalIdSchema,
  senderUid: externalIdSchema,
  senderName: z.string().nullable(),
  direction: z.enum(['inbound', 'outbound']),
  origin: messageOriginSchema,
  /** Set when an outbound echo matched one of our send commands. */
  externalMessageId: z.uuid().nullable(),
  /** Provider type as received (`webchat`, `chat.photo`, ...). Unknown types are kept, not dropped. */
  msgType: z.string().min(1),
  ts: utcTimestampSchema,
  quoteMsgId: externalIdSchema.nullable(),
  text: z.string().nullable(),
  attachment: attachmentSchema.nullable(),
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
  senderUid: externalIdSchema,
  ts: utcTimestampSchema,
});
export type InboundRecall = z.infer<typeof inboundRecallSchema>;

export const sessionStatusSchema = z.strictObject({
  ...scoped,
  state: sessionStateSchema,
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

export const inboundEventSchema = z.discriminatedUnion('type', [
  inboundMessageSchema,
  inboundRecallSchema,
  sessionStatusEventSchema,
]);
export type InboundEvent = z.infer<typeof inboundEventSchema>;

export const sendContentSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string().trim().min(1).max(4000) }),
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
  channelAccountId: z.uuid(),
  externalEventId: externalIdSchema,
  href: z.url(),
});
export type MediaRef = z.infer<typeof mediaRefSchema>;

export type MediaDownload = { contentType: string; bytes: Uint8Array };

export type InboundEventListener = (event: InboundEvent) => void;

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
