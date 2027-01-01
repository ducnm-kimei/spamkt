// S2-15b: the realtime client contract. Every payload schema is strict: its exact shape parses,
// any extra key (text, phone, name, ...), a wrong enum or a non-UUID id is refused.
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { APPOINTMENT_STATUSES } from './appointment-status.ts';
import { AUTH_ERROR_CODES } from './auth.ts';
import { CALL_STATUSES } from './calls.ts';
import { CHANNEL_AVAILABILITIES } from './channel-health.ts';
import { API_ERROR_CODES } from './errors.ts';
import { INBOX_CONTENT_KINDS, INBOX_CONVERSATION_STATUSES, INBOX_SEND_STATUSES } from './inbox.ts';
import { MESSAGE_ORIGINS, SESSION_STATES } from './messaging.ts';
import {
  PUSH_PRESENCE_MIN_INTERVAL_MS,
  PUSH_PRESENCE_TTL_MS,
  pushPresenceSchema,
  REALTIME_CLIENT_EVENTS,
  REALTIME_EVENTS,
  REALTIME_HANDSHAKE_CODES,
  REALTIME_PUBLIC_PATH,
  REALTIME_SERVER_PATH,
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
} from './realtime.ts';
import * as barrel from './index.ts';

const id = '01900000-0000-7000-8000-000000000001';
const at = '2026-11-05T01:02:03.456Z';
const received = {
  conversationId: id,
  messageId: id,
  sentAt: at,
  direction: 'inbound',
  origin: 'customer',
  contentKind: 'text',
};
const status = { conversationId: id, messageId: id, sentAt: at, status: 'sent', error: null };
const updated = { conversationId: id, status: 'open', lastMessageAt: at };
const health = {
  channelAccountId: id,
  sessionState: 'connected',
  statusReason: null,
  statusChangedAt: at,
};
const availability = { channelAccountId: id, status: 'ok' };
const conversationOnly = { conversationId: id };
const LEAKS = ['text', 'phone', 'name', 'displayName', 'customerId', 'threadId', 'zaloUid'];
// S2-15c: never more than the API item of /channel-accounts/health or /status gives.
const CHANNEL_LEAKS = [
  'displayName',
  'selfUid',
  'branchName',
  'branchId',
  'session',
  'sessionEnc',
  'session_enc',
  'sendLimits',
];
const cases: [string, z.ZodType, Record<string, unknown>][] = [
  ['message.received', realtimeMessageReceivedSchema, received],
  ['message.status_changed', realtimeMessageStatusChangedSchema, status],
  ['conversation.updated', realtimeConversationUpdatedSchema, updated],
  ['channel.health_changed', realtimeChannelHealthChangedSchema, health],
  ['channel.status_changed', realtimeChannelStatusChangedSchema, availability],
  // S3-06c: only the id, never who was assigned or removed.
  ['conversation.assignees_changed', realtimeConversationAssigneesChangedSchema, conversationOnly],
  ['conversation.access_revoked', realtimeConversationAccessRevokedSchema, conversationOnly],
  // S3-07c: ids only, never the body, the author or who was mentioned.
  ['note.created', realtimeNoteCreatedSchema, { conversationId: id, noteId: id }],
  ['note.deleted', realtimeNoteDeletedSchema, { conversationId: id, noteId: id }],
  ['notifications.changed', realtimeNotificationsChangedSchema, {}],
  // S3-16c: the conversation and the start of its wait, never who is alerted or the customer.
  [
    'conversation.sla_overdue',
    realtimeConversationSlaOverdueSchema,
    { conversationId: id, awaitingReplySince: at },
  ],
  // S4-11d: the appointment id and its current status, nothing a customer or service would name.
  [
    'appointment.changed',
    realtimeAppointmentChangedSchema,
    { appointmentId: id, status: 'pending' },
  ],
  ['appointments.pending_changed', realtimeAppointmentsPendingChangedSchema, {}],
  // S6-15b: campaign clients reload through the API; only the campaign id is sent.
  ['campaign.changed', realtimeCampaignChangedSchema, { campaignId: id }],
  // S5-10b: the branch and the date range, never who works or why; a status, never a reason.
  [
    'shift.changed',
    realtimeShiftChangedSchema,
    { branchId: id, fromDate: '2026-11-23', toDate: '2026-11-29' },
  ],
  [
    'time_off.changed',
    realtimeTimeOffChangedSchema,
    { requestId: id, branchId: id, status: 'pending' },
  ],
  // S36-02: the call and its status, never the customer, the staff member or the branch.
  ['call.changed', realtimeCallChangedSchema, { callId: id, status: 'ringing' }],
];

describe('realtime contract', () => {
  it('names paths, transport and events', () => {
    expect(REALTIME_PUBLIC_PATH).toBe('/api/socket.io');
    expect(REALTIME_SERVER_PATH).toBe('/socket.io');
    expect(REALTIME_TRANSPORTS).toEqual(['websocket']);
    expect(REALTIME_EVENTS).toEqual({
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
    });
    expect(REALTIME_HANDSHAKE_CODES).toEqual([
      AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED,
      AUTH_ERROR_CODES.AUTH_TOKEN_EXPIRED,
      API_ERROR_CODES.SERVICE_UNAVAILABLE,
      'REALTIME_TOO_MANY_CONNECTIONS',
    ]);
    expect(barrel.REALTIME_EVENTS).toBe(REALTIME_EVENTS);
  });

  it.each(cases)('%s accepts its exact shape and refuses any extra key', (_name, schema, ok) => {
    expect(schema.parse(ok)).toEqual(ok);
    for (const key of LEAKS) {
      expect(schema.safeParse({ ...ok, [key]: 'x' }).success, key).toBe(false);
    }
    for (const key of Object.keys(ok)) {
      const missing: Record<string, unknown> = { ...ok };
      delete missing[key];
      expect(schema.safeParse(missing).success, key).toBe(false);
    }
  });

  it('note events refuse the outbox-only keys; notifications.changed refuses every key', () => {
    const note = { conversationId: id, noteId: id };
    for (const schema of [realtimeNoteCreatedSchema, realtimeNoteDeletedSchema]) {
      for (const key of ['authorUserId', 'mentionedUserIds', 'body']) {
        expect(schema.safeParse({ ...note, [key]: [id] }).success, key).toBe(false);
      }
    }
    for (const key of ['userIds', 'unreadCount', 'count', 'id']) {
      expect(realtimeNotificationsChangedSchema.safeParse({ [key]: 1 }).success, key).toBe(false);
    }
  });

  it.each(cases)('%s refuses non-UUID ids and non-ISO instants', (_name, schema, ok) => {
    for (const [key, value] of Object.entries(ok)) {
      if (key.endsWith('Id')) {
        expect(schema.safeParse({ ...ok, [key]: 'not-a-uuid' }).success, key).toBe(false);
      }
      if (key.endsWith('At') && typeof value === 'string') {
        expect(schema.safeParse({ ...ok, [key]: '05/11/2026' }).success, key).toBe(false);
      }
    }
  });

  it('conversation.sla_overdue refuses a non-ISO wait start and the alert keys', () => {
    const ok = { conversationId: id, awaitingReplySince: at };
    for (const value of ['05/11/2026', '', null]) {
      const bad = { ...ok, awaitingReplySince: value };
      expect(realtimeConversationSlaOverdueSchema.safeParse(bad).success).toBe(false);
    }
    for (const key of ['userIds', 'branchId', 'slaMinutes', 'customerId']) {
      expect(realtimeConversationSlaOverdueSchema.safeParse({ ...ok, [key]: id }).success).toBe(
        false,
      );
    }
  });

  // S4-11d: the appointment status is the DB row's current one, one of the nine codes.
  it('appointment.changed refuses a status outside APPOINTMENT_STATUSES', () => {
    for (const status of ['cancelled_by_customer', 'PENDING', '', null]) {
      const bad = { appointmentId: id, status };
      expect(realtimeAppointmentChangedSchema.safeParse(bad).success, String(status)).toBe(false);
    }
    for (const status of APPOINTMENT_STATUSES) {
      expect(realtimeAppointmentChangedSchema.parse({ appointmentId: id, status })).toEqual({
        appointmentId: id,
        status,
      });
    }
    for (const key of ['customerId', 'name', 'startsAt', 'serviceId', 'note', 'statusAt']) {
      const bad = { appointmentId: id, status: 'pending', [key]: id };
      expect(realtimeAppointmentChangedSchema.safeParse(bad).success, key).toBe(false);
    }
  });

  it('call.changed refuses a status outside CALL_STATUSES', () => {
    for (const status of ['busy', '', null]) {
      const bad = { callId: id, status };
      expect(realtimeCallChangedSchema.safeParse(bad).success, String(status)).toBe(false);
    }
    for (const status of CALL_STATUSES) {
      expect(realtimeCallChangedSchema.parse({ callId: id, status }).status).toBe(status);
    }
  });

  it('appointments.pending_changed is exactly {}: no count, no id, no status', () => {
    expect(realtimeAppointmentsPendingChangedSchema.parse({})).toEqual({});
    for (const key of ['count', 'appointmentId', 'status', 'userIds']) {
      expect(realtimeAppointmentsPendingChangedSchema.safeParse({ [key]: 1 }).success).toBe(false);
    }
    expect(realtimeAppointmentsPendingChangedSchema.safeParse(null).success).toBe(false);
  });

  it('campaign.changed carries only campaignId and refuses status or result fields', () => {
    const ok = { campaignId: id };
    expect(realtimeCampaignChangedSchema.parse(ok)).toEqual(ok);
    for (const [key, value] of Object.entries({
      status: 'draft',
      counts: { sent: 1 },
      name: 'PRIVATE-NAME',
      reason: 'PRIVATE-REASON',
    })) {
      expect(realtimeCampaignChangedSchema.safeParse({ ...ok, [key]: value }).success, key).toBe(
        false,
      );
    }
  });

  it('refuses wrong enums and malformed error codes', () => {
    const bad: [z.ZodType, Record<string, unknown>][] = [
      [realtimeMessageReceivedSchema, { ...received, direction: 'sideways' }],
      [realtimeMessageReceivedSchema, { ...received, origin: 'unrecognized' }],
      [realtimeMessageReceivedSchema, { ...received, contentKind: 'location' }],
      [realtimeMessageStatusChangedSchema, { ...status, status: 'delivered' }],
      [realtimeMessageStatusChangedSchema, { ...status, error: 'Lỗi gửi' }],
      [realtimeMessageStatusChangedSchema, { ...status, error: 'x'.repeat(65) }],
      [realtimeConversationUpdatedSchema, { ...updated, status: 'archived' }],
    ];
    for (const [schema, value] of bad) expect(schema.safeParse(value).success).toBe(false);
    expect(
      realtimeMessageStatusChangedSchema.parse({ ...status, status: 'failed', error: 'temporary' }),
    ).toMatchObject({ error: 'temporary' });
  });

  it('accepts every value of the inbox enums', () => {
    for (const contentKind of INBOX_CONTENT_KINDS) {
      expect(realtimeMessageReceivedSchema.parse({ ...received, contentKind })).toBeTruthy();
    }
    for (const origin of MESSAGE_ORIGINS) {
      expect(realtimeMessageReceivedSchema.parse({ ...received, origin })).toBeTruthy();
    }
    for (const s of INBOX_SEND_STATUSES) {
      expect(realtimeMessageStatusChangedSchema.parse({ ...status, status: s })).toBeTruthy();
    }
    for (const s of INBOX_CONVERSATION_STATUSES) {
      expect(realtimeConversationUpdatedSchema.parse({ ...updated, status: s })).toBeTruthy();
    }
  });

  it('channel events refuse every field the API item does not give, and wrong enums', () => {
    for (const [schema, ok] of [
      [realtimeChannelHealthChangedSchema, health],
      [realtimeChannelStatusChangedSchema, availability],
    ] as const) {
      for (const key of CHANNEL_LEAKS) {
        expect(schema.safeParse({ ...ok, [key]: 'x' }).success, key).toBe(false);
      }
    }
    const bad: [z.ZodType, Record<string, unknown>][] = [
      [realtimeChannelHealthChangedSchema, { ...health, sessionState: 'online' }],
      [realtimeChannelHealthChangedSchema, { ...health, statusReason: 'Mất kết nối' }],
      [realtimeChannelHealthChangedSchema, { ...health, statusReason: 'x'.repeat(65) }],
      [realtimeChannelStatusChangedSchema, { ...availability, status: 'connected' }],
      [realtimeChannelStatusChangedSchema, { ...availability, status: 'down' }],
    ];
    for (const [schema, value] of bad) expect(schema.safeParse(value).success).toBe(false);
    for (const sessionState of SESSION_STATES) {
      const value = { ...health, sessionState, statusReason: 'listener_closed' };
      expect(realtimeChannelHealthChangedSchema.parse(value)).toEqual(value);
    }
    for (const status of CHANNEL_AVAILABILITIES) {
      expect(realtimeChannelStatusChangedSchema.parse({ ...availability, status })).toBeTruthy();
    }
  });

  it('assignee events carry the conversation id alone: no user, kind, customer or flag', () => {
    for (const schema of [
      realtimeConversationAssigneesChangedSchema,
      realtimeConversationAccessRevokedSchema,
    ]) {
      for (const key of ['userId', 'addedUserIds', 'removedUserIds', 'kind', 'queueAfter']) {
        expect(schema.safeParse({ ...conversationOnly, [key]: [] }).success, key).toBe(false);
      }
      expect(schema.safeParse({}).success).toBe(false);
    }
  });

  it('resync is exactly {}', () => {
    expect(realtimeResyncSchema.parse({})).toEqual({});
    for (const key of [...LEAKS, 'conversationId']) {
      expect(realtimeResyncSchema.safeParse({ [key]: 'x' }).success, key).toBe(false);
    }
    expect(realtimeResyncSchema.safeParse(null).success).toBe(false);
  });
});

// S3-15b (US-PUSH-03; brainstorm §3.2): the one client → server event; strict, id or null only.
describe('push.presence client event', () => {
  it('is the only client event, with its TTL and write interval', () => {
    expect(REALTIME_CLIENT_EVENTS).toEqual({ pushPresence: 'push.presence' });
    expect(PUSH_PRESENCE_TTL_MS).toBe(60_000);
    expect(PUSH_PRESENCE_MIN_INTERVAL_MS).toBe(1_000);
  });

  it('accepts a conversation UUID or null', () => {
    expect(pushPresenceSchema.parse({ conversationId: id })).toEqual({ conversationId: id });
    expect(pushPresenceSchema.parse({ conversationId: null })).toEqual({ conversationId: null });
  });

  it('refuses an extra key, a non-UUID, a missing key and a non-object', () => {
    for (const value of [
      { conversationId: id, text: 'x' },
      { conversationId: id, userId: id },
      { conversationId: 'x' },
      { conversationId: 'a'.repeat(2048) },
      { conversationId: 1 },
      {},
      null,
      'push.presence',
    ]) {
      expect(pushPresenceSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });
});
