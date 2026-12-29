// S2-13; US-INB-04/05/08; erd.md decisions 11, 20; permissions.md §5; CLAUDE.md invariants 2, 7.
// Inbox read API: strict responses, so no provider id, media source link or storage key leaves.
import { z } from 'zod';
import { PHONE_IN_TEXT } from './phone-in-text.ts';
import { cursorSchema } from './api-contracts.ts';
import { avatarViewUrlSchema } from './zalo-avatar.ts';
import { maskPhone } from './me.ts';
import { CAMPAIGN_PUSH_KINDS, INVENTORY_PUSH_KINDS, SHIFT_PUSH_KINDS } from './push.ts';
import { messageOriginSchema, sendContentSchema, threadTypeSchema } from './messaging.ts';

export const INBOX_PAGE_DEFAULT_LIMIT = 30;
export const INBOX_PAGE_MAX_LIMIT = 50;
/** Unread counts and tab counters stop here (the UI shows "99+"). */
export const UNREAD_COUNT_CAP = 100;
export const INBOX_CONVERSATION_STATUSES = ['new', 'open', 'waiting', 'done'] as const;
// S3-16d; US-INB-14/15; brainstorm §3.7; invariants 1, 2, 7: read-time SLA.
export const INBOX_SLA_FILTERS = ['overdue'] as const;
export const INBOX_QUEUE_FILTERS = ['unassigned', 'exclude'] as const;
const MEDIA_KINDS = ['photo', 'video', 'file', 'voice'] as const;
export const INBOX_CONTENT_KINDS = [
  'text',
  'sticker',
  ...MEDIA_KINDS,
  'link',
  'unsupported',
] as const;
export const INBOX_ATTACHMENT_KINDS = [...MEDIA_KINDS, 'sticker'] as const;
export const INBOX_ATTACHMENT_STATUSES = ['pending', 'stored', 'failed'] as const;
export const INBOX_SEND_STATUSES = ['queued', 'sent', 'failed', 'unknown'] as const;
export const conversationStatusSchema = z.enum(INBOX_CONVERSATION_STATUSES);
export type ConversationStatus = z.infer<typeof conversationStatusSchema>;
// Any run of 9+ digits, with up to 2 of ` .()+-` between digits (national, landline, +84, foreign).
// Rule shared with booking template validation.
/** Every phone-like number in free text (a Zalo name) masked by maskPhone: last 3 digits stay. */
export function maskPhonesInText(text: string): string {
  return text.replace(PHONE_IN_TEXT, (match) => {
    const d = match.replace(/[^0-9]/g, '');
    const withCountry = d.startsWith('84') && d.length >= 11;
    if (withCountry) return maskPhone(`+84${d.slice(2).replace(/^0+/, '')}`);
    return maskPhone(d.startsWith('0') ? `+84${d.slice(1)}` : `+${d}`);
  });
}
const limitValue = z
  .string()
  .regex(/^[1-9][0-9]{0,8}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(INBOX_PAGE_MAX_LIMIT));
const limit = limitValue.default(INBOX_PAGE_DEFAULT_LIMIT);
const lowerUuid = z.uuid().transform((v) => v.toLowerCase());
/** `branchIds` is parsed apart (parseBranchFilter), never through this schema. */
export const conversationListQuerySchema = z.strictObject({
  cursor: cursorSchema.optional(),
  limit,
  channelAccountId: z.uuid().optional(),
  status: conversationStatusSchema.optional(),
  queue: z.enum(INBOX_QUEUE_FILTERS).optional(),
  sla: z.enum(INBOX_SLA_FILTERS).optional(),
  // S3-17a; US-INB-17; brainstorm §3.1; invariant 2: server-side filters inside the list scope.
  unread: z.literal('true').optional(),
  assigneeUserId: lowerUuid.optional(),
  tagId: lowerUuid.optional(),
  // Name or last-message search, 1..100 chars; matched inside the same scoped WHERE.
  q: z
    .string()
    .trim()
    .min(1)
    .refine((s) => [...s].length <= 100, '1..100 chars')
    .optional(),
});
export const messagePageQuerySchema = z.strictObject({ cursor: cursorSchema.optional(), limit });
// Lengths in Unicode code points, as char_length and previewOf count them (not UTF-16 units).
const chars = (min: number, max: number) =>
  z.string().refine((s) => [...s].length >= min && [...s].length <= max, `${min}..${max} chars`);
const name = chars(1, 2000);
const branchName = z.string().min(1);
const accountName = chars(1, 200).nullable();
const direction = z.enum(['inbound', 'outbound']);
const unreadCount = z.int().min(0).max(UNREAD_COUNT_CAP);
const instant = z.iso.datetime();
const pageOf = <T extends z.ZodType>(item: T) =>
  z.strictObject({
    items: z.array(item).max(INBOX_PAGE_MAX_LIMIT),
    nextCursor: cursorSchema.nullable(),
  });
const code = z
  .string()
  .regex(/^[a-z0-9_]{1,64}$/)
  .nullable();
/** An E.164 value (customer.phone.full) or exactly what maskPhone produces. */
const PHONE_VIEW = /^(\+[1-9][0-9]{6,14}|0[1-9]xx xxx [0-9]{3}|xxxx xxx (?:[0-9]{3}|xxx))$/;
export const conversationListItemSchema = z.strictObject({
  id: z.uuid(),
  branchId: z.uuid(),
  branchName,
  channelAccountId: z.uuid(),
  threadType: threadTypeSchema,
  customerId: z.uuid().nullable(),
  name: name.nullable(),
  // S35-01c: the name part of `name` (no customer code): initials are derived from it.
  avatarName: name.nullable(),
  avatarUrl: avatarViewUrlSchema,
  status: conversationStatusSchema,
  awaitingReplySince: instant.nullable(),
  slaOverdue: z.boolean(),
  lastMessageAt: instant,
  lastMessagePreview: chars(0, 100).nullable(),
  lastMessageDirection: direction.nullable(),
  unreadCount,
});
export const conversationListSchema = pageOf(conversationListItemSchema);
export const conversationCountsSchema = z.strictObject({ unassigned: unreadCount });

// A fresh strict object (not .extend) so the detail stays closed to unknown keys.
export const conversationDetailSchema = z.strictObject({
  ...conversationListItemSchema.shape,
  statusAt: instant,
  // S2-17a, display only (hide the composer and "Xong"): send, retry and done still check.
  canSend: z.boolean(),
  canViewRecalled: z.boolean(),
  channelAccount: z.strictObject({
    id: z.uuid(),
    displayName: accountName,
    removed: z.boolean(),
    // The session needs a new QR scan: sending answers 409 CHANNEL_ACCOUNT_DISCONNECTED.
    needsReconnect: z.boolean(),
  }),
  customer: z
    .strictObject({
      id: z.uuid(),
      displayName: name.nullable(),
      // No primary branch field (S15-07, ADR 0003 M19): stale responses carrying it are rejected.
      phone: z.string().regex(PHONE_VIEW).nullable(),
      optedOut: z.boolean(),
    })
    .nullable(),
});

const mediaUrl = z.url({ protocol: /^https?$/ }).nullable();
const size = z.int().min(0).nullable();
export const inboxAttachmentSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(INBOX_ATTACHMENT_KINDS),
  status: z.enum(INBOX_ATTACHMENT_STATUSES),
  mimeType: z.string().nullable(),
  sizeBytes: size,
  width: size,
  height: size,
  fileName: name.nullable(),
  url: mediaUrl,
  thumbnailUrl: mediaUrl,
  errorCode: code,
});
export const inboxMessageSchema = z.strictObject({
  id: z.uuid(),
  sentAt: instant,
  direction,
  origin: messageOriginSchema,
  contentKind: z.enum(INBOX_CONTENT_KINDS),
  text: chars(0, 20000).nullable(),
  recalled: z.boolean(),
  sendStatus: z.enum(INBOX_SEND_STATUSES).nullable(),
  sendError: code,
  externalMessageId: z.uuid().nullable(),
  sentBy: z.strictObject({ id: z.uuid(), name: z.string().min(1) }).nullable(),
  senderName: name.nullable(),
  /** S2-21c: the shared page of a `link` message (title in `text`); absent otherwise, when
   * recalled, or when a phone in it would be masked. Rendered only as a link, never fetched. */
  linkUrl: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .optional(),
  attachments: z.array(inboxAttachmentSchema).max(100),
});
export const messagePageSchema = pageOf(inboxMessageSchema);
/** S3-09b (US-INB-16, Q-10): the original content of one recalled message, chat.recalled.view
 * only, audited per call; never part of the message page. Masked like the page. */
export const recalledContentBodySchema = z.strictObject({});
export const recalledContentSchema = z.strictObject({
  id: z.uuid(),
  conversationId: z.uuid(),
  sentAt: instant,
  recalledAt: instant,
  direction,
  origin: messageOriginSchema,
  contentKind: z.enum(INBOX_CONTENT_KINDS),
  text: chars(0, 20000).nullable(),
  linkUrl: inboxMessageSchema.shape.linkUrl,
  senderName: name.nullable(),
  attachments: z.array(inboxAttachmentSchema).max(100),
});
export const markReadBodySchema = z.strictObject({ messageId: z.uuid().optional() });
export const markReadResultSchema = z.strictObject({
  conversationId: z.uuid(),
  lastReadAt: instant,
  unreadCount,
});
export const conversationDoneBodySchema = z.strictObject({});
export const conversationDoneResultSchema = z.strictObject({
  id: z.uuid(),
  status: z.literal('done'),
  statusAt: instant,
});

// S2-14a; US-INB-06: send and retry (both answer an inboxMessageSchema message, HTTP 202).
export const SEND_MESSAGE_TEXT_MAX = 4000;
/** The 409 codes of send and retry (all map to HTTP 409). */
export const CHAT_SEND_ERROR_CODES = {
  CHANNEL_ACCOUNT_REMOVED: 'CHANNEL_ACCOUNT_REMOVED',
  CHANNEL_ACCOUNT_DISCONNECTED: 'CHANNEL_ACCOUNT_DISCONNECTED',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  MESSAGE_NOT_RETRYABLE: 'MESSAGE_NOT_RETRYABLE',
} as const;
/** Problem codes of the outbound image upload (400/413/415). */
export const CHAT_IMAGE_ERROR_CODES = {
  IMAGE_INVALID: 'IMAGE_INVALID',
  IMAGE_TOO_LARGE: 'IMAGE_TOO_LARGE',
  IMAGE_UNSUPPORTED: 'IMAGE_UNSUPPORTED',
} as const;
/** A failed staff message with one of these errors may be retried by hand. */
export const RETRYABLE_SEND_ERRORS = ['temporary', 'not_connected', 'rate_limited'] as const;
/** Matches the gateway supervisor's MAX_SEND_ATTEMPT (attempts 0..9). */
export const MAX_SEND_ATTEMPTS = 10;
/** `externalMessageId`: the client's idempotency key (lowercased). `text`: the send rule of
 * sendContentSchema (not blank, at most 4000 code points, no NUL or lone surrogate), kept exactly
 * as written. */
const sendable = (t: string) => sendContentSchema.safeParse({ type: 'text', text: t }).success;
export const sendMessageBodySchema = z.strictObject({
  externalMessageId: z.uuid().transform((v) => v.toLowerCase()),
  text: z.string().refine(sendable, 'not sendable text'),
});

// S3-07a; US-INB-11; permissions.md §7.1 item 2g; erd.md decision 26: internal notes. Staff only,
// never sent to the customer. The page shares the message page's cursor codec and limits.
export const INTERNAL_NOTE_BODY_MAX = 4000;
export const NOTE_DELETE_WINDOW_MINUTES = 15;
export const CHAT_NOTE_ERROR_CODES = {
  NOTE_DELETE_EXPIRED: 'NOTE_DELETE_EXPIRED',
  // S3-07b: one 422 body for every refused mention (out of scope, unknown, inactive, elsewhere).
  MENTION_NOT_ALLOWED: 'MENTION_NOT_ALLOWED',
} as const;
// S3-07b; US-INB-12: mentions per note, and suggestions per request ("type more to narrow").
export const MENTION_MAX = 10;
export const MENTIONABLE_MAX = 20;
/** `body`: the send text rule (not blank, 1..4000 code points, no NUL or lone surrogate), kept
 * exactly as written. `mentionUserIds`: 0..10 ids, lower-cased, duplicates merged. */
export const createNoteBodySchema = z.strictObject({
  body: z.string().refine(sendable, 'not a valid note body'),
  mentionUserIds: z
    .array(z.uuid().transform((v) => v.toLowerCase()))
    .max(MENTION_MAX)
    .default([])
    .transform((ids) => [...new Set(ids)]),
});
const mentioned = z.strictObject({ userId: z.uuid(), name: z.string().min(1) });
export const mentionableQuerySchema = z.strictObject({ q: chars(0, 100).optional() });
export const mentionableListSchema = z.strictObject({
  items: z.array(mentioned).max(MENTIONABLE_MAX),
});
const staff = z.strictObject({ id: z.uuid(), name: z.string().min(1) });
/** `body` null once deleted; `canDelete` is a display flag (the delete route checks again). */
export const internalNoteSchema = z.strictObject({
  id: z.uuid(),
  conversationId: z.uuid(),
  createdAt: instant,
  author: staff,
  body: chars(1, INTERNAL_NOTE_BODY_MAX).nullable(),
  deleted: z.boolean(),
  canDelete: z.boolean(),
  mentions: z.array(mentioned).max(MENTION_MAX),
});
export const notePageSchema = pageOf(internalNoteSchema);
export const notePageQuerySchema = messagePageQuerySchema;

// S3-07c; US-INB-12; permissions.md §7.1 item 2g; erd.md decision 24: the caller's in-app bell.
// An item names its conversation only while the caller sees it NOW (else null, with noteId).
export const CHAT_NOTIFICATION_KINDS = ['mention', 'assigned', 'queue', 'sla'] as const;
// S4-11a: written with conversation_id null and ref_id = the appointment id (permissions.md §7.2.6).
export const APPOINTMENT_NOTIFICATION_KINDS = [
  'appointment_pending',
  'appointment_pending_overdue',
  'appointment_assigned',
  'appointment_proposal_failed',
] as const;
// S5-10a: written with conversation_id null and ref_id = the request or branch id; one source with push.ts.
export const SHIFT_NOTIFICATION_KINDS = SHIFT_PUSH_KINDS;
// S6-11a: ref_id = the campaign id.
export const CAMPAIGN_NOTIFICATION_KINDS = CAMPAIGN_PUSH_KINDS;
// S8-13c: conversation_id and ref_id are null; the bell exposes no inventory counts.
export const INVENTORY_NOTIFICATION_KINDS = INVENTORY_PUSH_KINDS;
export const NOTIFICATION_KINDS = [
  ...CHAT_NOTIFICATION_KINDS,
  ...APPOINTMENT_NOTIFICATION_KINDS,
  ...SHIFT_NOTIFICATION_KINDS,
  ...CAMPAIGN_NOTIFICATION_KINDS,
  ...INVENTORY_NOTIFICATION_KINDS,
] as const;
export const NOTIFICATION_PAGE_DEFAULT_LIMIT = 20;
export const NOTIFICATION_READ_MAX = 100;
export const notificationListQuerySchema = z.strictObject({
  cursor: cursorSchema.optional(),
  limit: limitValue.default(NOTIFICATION_PAGE_DEFAULT_LIMIT),
});
export const notificationItemSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(NOTIFICATION_KINDS),
  createdAt: instant,
  readAt: instant.nullable(),
  conversation: z.strictObject({ id: z.uuid(), name: name.nullable() }).nullable(),
  noteId: z.uuid().nullable(),
  campaign: z.strictObject({ id: z.uuid() }).nullable(),
});
export const notificationListSchema = z.strictObject({
  ...pageOf(notificationItemSchema).shape,
  unreadCount,
});
/** Exactly one of: up to 100 ids of the caller's rows (others ignored), or every row. */
export const markNotificationsReadBodySchema = z.union([
  z.strictObject({ ids: z.array(lowerUuid).min(1).max(NOTIFICATION_READ_MAX) }),
  z.strictObject({ all: z.literal(true) }),
]);
export const markNotificationsReadResultSchema = z.strictObject({ unreadCount });

export type CreateNoteBody = z.input<typeof createNoteBodySchema>;
export type InternalNote = z.infer<typeof internalNoteSchema>;
export type NotePage = z.infer<typeof notePageSchema>;
export type MentionableList = z.infer<typeof mentionableListSchema>;
export type SendMessageBody = z.input<typeof sendMessageBodySchema>;
export type ConversationListQuery = z.input<typeof conversationListQuerySchema>;
export type MessagePageQuery = z.input<typeof messagePageQuerySchema>;
export type MarkReadBody = z.input<typeof markReadBodySchema>;
export type ConversationListItem = z.infer<typeof conversationListItemSchema>;
export type ConversationList = z.infer<typeof conversationListSchema>;
export type ConversationCounts = z.infer<typeof conversationCountsSchema>;
export type ConversationDetail = z.infer<typeof conversationDetailSchema>;
export type InboxAttachment = z.infer<typeof inboxAttachmentSchema>;
export type InboxMessage = z.infer<typeof inboxMessageSchema>;
export type MessagePage = z.infer<typeof messagePageSchema>;
export type RecalledContentBody = z.input<typeof recalledContentBodySchema>;
export type RecalledContent = z.infer<typeof recalledContentSchema>;
export type MarkReadResult = z.infer<typeof markReadResultSchema>;
export type ConversationDoneResult = z.infer<typeof conversationDoneResultSchema>;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
export type NotificationItem = z.infer<typeof notificationItemSchema>;
export type NotificationList = z.infer<typeof notificationListSchema>;
export type MarkNotificationsReadBody = z.input<typeof markNotificationsReadBodySchema>;
export type MarkNotificationsReadResult = z.infer<typeof markNotificationsReadResultSchema>;
