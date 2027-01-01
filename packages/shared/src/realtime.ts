// The client contract of the realtime channel (S2-15; consumed by S2-16/S2-17; US-INB-07;
// brainstorm D7, D9; invariants 2, 7). Socket.IO over WebSocket only; every payload is thin (ids,
// enums, instants), a subset of what the API returns to the same user: never a text, name, phone
// or Zalo id. After every `connect` and every `realtime.resync` the client reloads through the API.
import { z } from 'zod';
import { APPOINTMENT_STATUSES } from './appointment-status.ts';
import { AUTH_ERROR_CODES } from './auth.ts';
import { CALL_STATUSES } from './calls.ts';
import { channelHealthItemSchema, channelStatusItemSchema } from './channel-health.ts';
import { API_ERROR_CODES } from './errors.ts';
import { conversationStatusSchema, INBOX_CONTENT_KINDS, INBOX_SEND_STATUSES } from './inbox.ts';
import { messageOriginSchema } from './messaging.ts';
import { shiftDateSchema } from './shift-config.ts';

/** The path a browser connects to (Caddy strips `/api`); the server listens on the other one. */
export const REALTIME_PUBLIC_PATH = '/api/socket.io';
export const REALTIME_SERVER_PATH = '/socket.io';
export const REALTIME_TRANSPORTS = ['websocket'] as const;

export const REALTIME_EVENTS = {
  messageReceived: 'message.received',
  messageStatusChanged: 'message.status_changed',
  conversationUpdated: 'conversation.updated',
  channelHealthChanged: 'channel.health_changed',
  channelStatusChanged: 'channel.status_changed',
  conversationAssigneesChanged: 'conversation.assignees_changed',
  conversationAccessRevoked: 'conversation.access_revoked',
  noteCreated: 'note.created',
  noteDeleted: 'note.deleted',
  notificationsChanged: 'notifications.changed',
  conversationSlaOverdue: 'conversation.sla_overdue',
  appointmentChanged: 'appointment.changed',
  campaignChanged: 'campaign.changed',
  appointmentsPendingChanged: 'appointments.pending_changed',
  shiftChanged: 'shift.changed',
  timeOffChanged: 'time_off.changed',
  callChanged: 'call.changed',
  resync: 'realtime.resync',
} as const;
export type RealtimeEventName = (typeof REALTIME_EVENTS)[keyof typeof REALTIME_EVENTS];

const instant = z.iso.datetime();
const code = z
  .string()
  .regex(/^[a-z0-9_]{1,64}$/)
  .nullable();

export const realtimeMessageReceivedSchema = z.strictObject({
  conversationId: z.uuid(),
  messageId: z.uuid(),
  sentAt: instant,
  direction: z.enum(['inbound', 'outbound']),
  origin: messageOriginSchema,
  contentKind: z.enum(INBOX_CONTENT_KINDS),
});
export const realtimeMessageStatusChangedSchema = z.strictObject({
  conversationId: z.uuid(),
  messageId: z.uuid(),
  sentAt: instant,
  status: z.enum(INBOX_SEND_STATUSES),
  error: code,
});
export const realtimeConversationUpdatedSchema = z.strictObject({
  conversationId: z.uuid(),
  status: conversationStatusSchema,
  lastMessageAt: instant,
});
/** S3-06c: the customer's assignees changed; to who sees the conversation now (reload it). */
export const realtimeConversationAssigneesChangedSchema = z.strictObject({
  conversationId: z.uuid(),
});
/** S3-06c: to who no longer sees the conversation but did before the assignee change (a removed
 * assignee, or a Sale of the queue it left): drop it. Never who was assigned or by whom. */
export const realtimeConversationAccessRevokedSchema = z.strictObject({ conversationId: z.uuid() });
/** S3-07c: a note was written / deleted; to who sees the conversation now (reload its notes).
 * Never the body, the author or who was mentioned. */
export const realtimeNoteCreatedSchema = z.strictObject({
  conversationId: z.uuid(),
  noteId: z.uuid(),
});
export const realtimeNoteDeletedSchema = z.strictObject({
  conversationId: z.uuid(),
  noteId: z.uuid(),
});
/** S3-07c: the recipient's own notifications changed (reload GET /notifications); only to the
 * users concerned, no count, no id. */
export const realtimeNotificationsChangedSchema = z.strictObject({});
/** S3-16c (US-INB-14; brainstorm §3.6; invariants 2, 7): the conversation's customer has waited
 * past the tenant's SLA since `awaitingReplySince`; to who sees the conversation now. The end of
 * the overdue state (a reply, "done") comes through conversation.updated: reload. */
export const realtimeConversationSlaOverdueSchema = z.strictObject({
  conversationId: z.uuid(),
  awaitingReplySince: instant,
});
/** To users with channel.view on the account (GET /channel-accounts/health): its item's fields. */
export const realtimeChannelHealthChangedSchema = z.strictObject({
  channelAccountId: z.uuid(),
  sessionState: channelHealthItemSchema.shape.sessionState,
  statusReason: channelHealthItemSchema.shape.statusReason,
  statusChangedAt: channelHealthItemSchema.shape.statusChangedAt,
});
/** To users with chat.view on the account (GET /channel-accounts/status): ok | degraded only. */
export const realtimeChannelStatusChangedSchema = z.strictObject({
  channelAccountId: z.uuid(),
  status: channelStatusItemSchema.shape.status,
});
/** Reload through the API: events may have been lost (the server's subscriber reconnected). */
export const realtimeResyncSchema = z.strictObject({});
/** S4-11d (US-BKG-13; invariants 2, 7): an appointment the recipient may see changed; only its id
 * and its current status, never the customer, phone, service, time, price or internal note. */
export const realtimeAppointmentChangedSchema = z.strictObject({
  appointmentId: z.uuid(),
  status: z.enum(APPOINTMENT_STATUSES),
});
/** S6-11c; permissions.md §7.6 item 6: a campaign the recipient may view changed status or final
 * results; only its id. The recipient reloads GET /campaigns/:id. */
export const realtimeCampaignChangedSchema = z.strictObject({
  campaignId: z.uuid(),
});
/** S4-11d: the recipient's pending-approval list changed; to who may view AND approve the
 * appointment. No count and no id: they reload GET /appointments/pending-count. */
export const realtimeAppointmentsPendingChangedSchema = z.strictObject({});
/** S5-10b (permissions.md §7.4.5; invariants 2, 7): shifts of a branch changed in a date range;
 * never who works, which template or why. The recipient reloads the schedule. */
export const realtimeShiftChangedSchema = z.strictObject({
  branchId: z.uuid(),
  fromDate: shiftDateSchema,
  toDate: shiftDateSchema,
});
/** S5-10b: a time-off request the recipient may see changed; its id and current status only,
 * never the reason, the dates or the requester's name. */
export const realtimeTimeOffChangedSchema = z.strictObject({
  requestId: z.uuid(),
  branchId: z.uuid(),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']),
});
/** S36-02 (invariants 2, 7): a call the recipient may see changed; its id and current status only,
 * never the customer, the branch or who answered. The recipient reloads the call through the API. */
export const realtimeCallChangedSchema = z.strictObject({
  callId: z.uuid(),
  status: z.enum(CALL_STATUSES),
});

/** S3-15b (US-PUSH-03; brainstorm §3.2; invariants 2, 7): the only client → server event. A hint
 * "this socket has this conversation open" that can only lower the caller's own pushes, never grant
 * anything. The client sends it when it opens/closes a conversation and when the tab changes
 * visibility (`null` when hidden), and repeats it at most every 30 s while open (S3-19). The server
 * keeps it PUSH_PRESENCE_TTL_MS and writes at most once per PUSH_PRESENCE_MIN_INTERVAL_MS per
 * socket (the latest value wins). */
export const REALTIME_CLIENT_EVENTS = { pushPresence: 'push.presence' } as const;
export const pushPresenceSchema = z.strictObject({ conversationId: z.uuid().nullable() });
export type PushPresence = z.infer<typeof pushPresenceSchema>;
export const PUSH_PRESENCE_TTL_MS = 60_000;
export const PUSH_PRESENCE_MIN_INTERVAL_MS = 1_000;

/** `connect_error` data.code values of the handshake. AUTH_TOKEN_EXPIRED: refresh, reconnect. */
export const REALTIME_HANDSHAKE_CODES = [
  AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED,
  AUTH_ERROR_CODES.AUTH_TOKEN_EXPIRED,
  API_ERROR_CODES.SERVICE_UNAVAILABLE,
  'REALTIME_TOO_MANY_CONNECTIONS',
] as const;
export type RealtimeHandshakeCode = (typeof REALTIME_HANDSHAKE_CODES)[number];

/** Event name → payload, for a typed client. */
export interface RealtimeServerEvents {
  'message.received': z.infer<typeof realtimeMessageReceivedSchema>;
  'message.status_changed': z.infer<typeof realtimeMessageStatusChangedSchema>;
  'conversation.updated': z.infer<typeof realtimeConversationUpdatedSchema>;
  'channel.health_changed': z.infer<typeof realtimeChannelHealthChangedSchema>;
  'channel.status_changed': z.infer<typeof realtimeChannelStatusChangedSchema>;
  'conversation.assignees_changed': z.infer<typeof realtimeConversationAssigneesChangedSchema>;
  'conversation.access_revoked': z.infer<typeof realtimeConversationAccessRevokedSchema>;
  'note.created': z.infer<typeof realtimeNoteCreatedSchema>;
  'note.deleted': z.infer<typeof realtimeNoteDeletedSchema>;
  'notifications.changed': z.infer<typeof realtimeNotificationsChangedSchema>;
  'conversation.sla_overdue': z.infer<typeof realtimeConversationSlaOverdueSchema>;
  'appointment.changed': z.infer<typeof realtimeAppointmentChangedSchema>;
  'campaign.changed': z.infer<typeof realtimeCampaignChangedSchema>;
  'appointments.pending_changed': z.infer<typeof realtimeAppointmentsPendingChangedSchema>;
  'shift.changed': z.infer<typeof realtimeShiftChangedSchema>;
  'time_off.changed': z.infer<typeof realtimeTimeOffChangedSchema>;
  'call.changed': z.infer<typeof realtimeCallChangedSchema>;
  'realtime.resync': z.infer<typeof realtimeResyncSchema>;
}
