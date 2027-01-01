// The wire side of the realtime channel (S2-16a; brainstorm D3): the only module that imports
// socket.io-client, so tests replace it with vi.mock and never open a connection. Same origin,
// WebSocket only, never auto-connected; the access token travels ONLY in the CONNECT packet's
// `auth.token` (read afresh on every handshake), never in a query string, a header or a cookie
// (invariant 7; the server reads nothing else).
import {
  AUTH_ERROR_CODES,
  REALTIME_CLIENT_EVENTS,
  REALTIME_PUBLIC_PATH,
  REALTIME_TRANSPORTS,
  realtimeAppointmentChangedSchema,
  realtimeAppointmentsPendingChangedSchema,
  realtimeCallChangedSchema,
  realtimeCampaignChangedSchema,
  realtimeChannelHealthChangedSchema,
  realtimeChannelStatusChangedSchema,
  realtimeConversationAccessRevokedSchema,
  realtimeConversationAssigneesChangedSchema,
  realtimeConversationSlaOverdueSchema,
  realtimeConversationUpdatedSchema,
  realtimeMessageReceivedSchema,
  realtimeMessageStatusChangedSchema,
  realtimeNoteCreatedSchema,
  realtimeNoteDeletedSchema,
  realtimeNotificationsChangedSchema,
  realtimeResyncSchema,
  realtimeShiftChangedSchema,
  realtimeTimeOffChangedSchema,
  type PushPresence,
  type RealtimeEventName,
  type RealtimeServerEvents,
} from '@spamkt/shared';
import { io, type Socket } from 'socket.io-client';

/** Server → client listeners. */
export type RealtimeListeners = {
  [E in keyof RealtimeServerEvents]: (payload: RealtimeServerEvents[E]) => void;
};
/** The client emits only push.presence (S3-15b/S3-19b). */
export type RealtimeEmits = {
  [REALTIME_CLIENT_EVENTS.pushPresence]: (payload: PushPresence) => void;
};
export type RealtimeSocket = Socket<RealtimeListeners, RealtimeEmits>;

export function openRealtimeSocket(getToken: () => string | null): RealtimeSocket {
  return io({
    path: REALTIME_PUBLIC_PATH,
    transports: [...REALTIME_TRANSPORTS],
    autoConnect: false,
    reconnection: true,
    auth: (cb) => cb({ token: getToken() ?? '' }),
  });
}

/** The strict shared schema of each event: a payload that fails it is dropped. */
export interface PayloadParser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}
type Parsers = { [E in RealtimeEventName]: PayloadParser<RealtimeServerEvents[E]> };
export const REALTIME_PARSERS: Parsers = {
  'message.received': realtimeMessageReceivedSchema,
  'message.status_changed': realtimeMessageStatusChangedSchema,
  'conversation.updated': realtimeConversationUpdatedSchema,
  'channel.health_changed': realtimeChannelHealthChangedSchema,
  'channel.status_changed': realtimeChannelStatusChangedSchema,
  'conversation.assignees_changed': realtimeConversationAssigneesChangedSchema,
  'conversation.access_revoked': realtimeConversationAccessRevokedSchema,
  'conversation.sla_overdue': realtimeConversationSlaOverdueSchema,
  'note.created': realtimeNoteCreatedSchema,
  'note.deleted': realtimeNoteDeletedSchema,
  'notifications.changed': realtimeNotificationsChangedSchema,
  'appointment.changed': realtimeAppointmentChangedSchema,
  'campaign.changed': realtimeCampaignChangedSchema,
  'appointments.pending_changed': realtimeAppointmentsPendingChangedSchema,
  'shift.changed': realtimeShiftChangedSchema,
  'time_off.changed': realtimeTimeOffChangedSchema,
  'call.changed': realtimeCallChangedSchema,
  'realtime.resync': realtimeResyncSchema,
};

/** `data.code` of a `connect_error` refused by the server; undefined for a network failure. */
export function handshakeCode(error: Error): unknown {
  const data: unknown = 'data' in error ? error.data : undefined;
  return typeof data === 'object' && data !== null && 'code' in data ? data.code : undefined;
}

export const isAuthRefusal = (code: unknown): boolean =>
  code === AUTH_ERROR_CODES.AUTH_TOKEN_EXPIRED || code === AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED;

/** Jitter source of the reconnect and refresh delays (a function, so tests can fix it). */
export const realtimeRandom = (): number => Math.random();
