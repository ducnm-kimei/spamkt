// Fan-out of chat events to this instance's sockets (S2-15b; US-INB-07; invariants 1, 2, 7;
// brainstorm H1, D7, D8): each api instance gets every relayed event and serves only its own
// sockets (never through the adapter). Tenant = the channel's, never the data's. Recipients are
// recomputed per event (recipients.ts); the payload picks named fields of the outbox data, parsed
// by the strict client schema (no text, name, phone, Zalo id). At-least-once delivery: the last
// REALTIME_SEEN_EVENTS ids are remembered; a tenant's events run one after the other.
// S3-06c: customer.assignees_changed fans out per 1-1 conversation of the customer to two
// audiences, both { conversationId } only: who sees it now (conversation.assignees_changed) and who
// lost it (conversation.access_revoked, recipients.ts lostConversation).
// S3-07c: note.created / note.deleted { conversationId, noteId } to who sees the conversation now;
// notifications.changed {} to exactly the users the event lists (no count, no id: they reload).
// S3-11f: customer.merged: per 1-1 conversation of the kept customer, conversation.assignees_changed
// { conversationId } to who sees it now. Known gap (follow-up): who lost a queued thread because the
// kept customer's assignees took over is not told (the event carries no queue state); the server
// still answers 404 for them, so only their open inbox is stale until it reloads.
// S3-16c: conversation.sla_overdue { conversationId, awaitingReplySince } to who sees the
// conversation now (as conversation.updated); its end comes through conversation.updated.
import { LOG } from '@spamkt/logger';
import {
  REALTIME_EVENTS,
  type RealtimeEventName,
  realtimeConversationAccessRevokedSchema as accessRevoked,
  realtimeConversationAssigneesChangedSchema as assigneesChanged,
  realtimeConversationSlaOverdueSchema as slaOverdue,
  realtimeConversationUpdatedSchema as conversationUpdated,
  realtimeMessageReceivedSchema as messageReceived,
  realtimeMessageStatusChangedSchema as messageStatusChanged,
  realtimeNoteCreatedSchema as noteCreated,
  realtimeNoteDeletedSchema as noteDeleted,
  realtimeNotificationsChangedSchema as notificationsChanged,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import { accountBranchIdsSql } from '../channel/channel-health.repository.js';
import {
  CHAT_EVENT_VERSION,
  CONVERSATION_SLA_OVERDUE_EVENT,
  CONVERSATION_UPDATED_EVENT,
  conversationSlaOverdueEventSchema as slaOverdueData,
  CUSTOMER_ASSIGNEES_CHANGED_EVENT,
  CUSTOMER_MERGED_EVENT,
  conversationUpdatedEventSchema as updatedData,
  customerMergedEventSchema as mergedData,
  customerAssigneesChangedEventSchema as assigneesData,
  MESSAGE_RECEIVED_EVENT,
  MESSAGE_STATUS_CHANGED_EVENT,
  messageReceivedEventSchema as receivedData,
  messageStatusChangedEventSchema as statusData,
  NOTE_CREATED_EVENT,
  NOTE_DELETED_EVENT,
  noteCreatedEventSchema as noteCreatedData,
  noteDeletedEventSchema as noteDeletedData,
  NOTIFICATIONS_CHANGED_EVENT,
  notificationsChangedEventSchema as notificationsData,
} from '../chat/chat-events.js';
import type { RealtimePayload, RealtimeServer } from './realtime.server.js';
import {
  conversationVisible,
  liveRecipients,
  lostConversation,
  type Plan,
  type RecipientDeps,
  type Visible,
} from './recipients.js';

export const REALTIME_SEEN_EVENTS = 10_000;

export interface FanoutDeps extends RecipientDeps {
  readonly server: RealtimeServer;
}
/** Who sees the event's object and what they get; `payload` is built only if someone does. A
 * payload that fails to build is reported (fixed code, no value) and skipped: the next audiences
 * still get theirs. */
export interface Audience {
  readonly visible: Visible;
  readonly event: RealtimeEventName;
  readonly payload: () => RealtimePayload;
}
export type FanOut = (eventId: string, tenantId: string, plan: Plan<Audience>) => Promise<void>;

/** The one fan-out implementation of the realtime module (chat events here; channel-fanout.ts). */
export function createFanout(deps: FanoutDeps): FanOut {
  const seen = new Set<string>(); // insertion order: the oldest id goes first
  const chains = new Map<string, Promise<void>>(); // tenant → tail of its queue, removed drained
  return (eventId, tenantId, plan) => {
    if (seen.has(eventId)) return Promise.resolve();
    seen.add(eventId);
    if (seen.size > REALTIME_SEEN_EVENTS) seen.delete(seen.values().next().value!);
    const deliver = async (): Promise<void> => {
      const candidates = deps.server.localSessions(tenantId);
      if (candidates.size === 0) return;
      const found = await liveRecipients(deps, tenantId, candidates, plan);
      if (found.dead.length > 0) deps.server.disconnectSessions(tenantId, found.dead);
      for (const [i, { event, payload }] of found.audiences.entries()) {
        const sessionIds = [...found.recipients[i]!.values()].flatMap((sids) => [...sids]);
        if (sessionIds.length === 0) continue;
        let built: RealtimePayload;
        try {
          built = payload();
        } catch {
          deps.logger.warn(LOG.realtimeDegraded, { code: 'REALTIME_PAYLOAD_INVALID', tenantId });
          continue;
        }
        deps.server.emitToSessions(tenantId, sessionIds, event, built);
      }
    };
    const current = (chains.get(tenantId) ?? Promise.resolve()).then(deliver);
    const tail = current.catch(() => undefined); // the failure is reported through `current`
    chains.set(tenantId, tail);
    void tail.then(() => chains.get(tenantId) === tail && chains.delete(tenantId));
    return current;
  };
}

function subscription<T extends { conversationId: string }>(
  fanOut: FanOut,
  type: string,
  schema: z.ZodType<T>,
  event: RealtimeEventName,
  pick: (data: T) => RealtimePayload,
): EventSubscription {
  const handle: EventSubscription['handle'] = async ({ eventId, tenantId, data }) => {
    const parsed = data as T;
    const visible = conversationVisible(parsed.conversationId);
    const payload = pick(parsed); // parsed before any read: a bad shape fails the handler
    await fanOut(eventId, tenantId, async () => [{ visible, event, payload: () => payload }]);
  };
  return { type, version: CHAT_EVENT_VERSION, schema, handle };
}

/** At most this many 1-1 threads of one customer are told about an assignee change. */
export const ASSIGNEE_FANOUT_THREADS = 50;

/** customer.assignees_changed: the customer's 1-1 threads are read in the recipients' transaction
 * (RLS of the channel's tenant), each with its two audiences. */
function assigneesSubscription(fanOut: FanOut): EventSubscription {
  const handle: EventSubscription['handle'] = async ({ eventId, tenantId, data }) => {
    const change = assigneesData.parse(data); // before any read: a bad shape fails the handler
    await fanOut(eventId, tenantId, async (tx) => {
      // S15-04a: the thread's branches are its account's branch list (ADR 0003 M4).
      const { rows } = await tx.execute<{ id: string; branchIds: string[] }>(sql`SELECT id,
          ${accountBranchIdsSql(sql`conversations.channel_account_id`)} AS "branchIds"
        FROM conversations
        WHERE customer_id = ${change.customerId} AND thread_type = 'user'
        ORDER BY id LIMIT ${ASSIGNEE_FANOUT_THREADS}`);
      return rows.flatMap(({ id, branchIds }) => {
        const payload = { conversationId: id };
        return [
          {
            visible: conversationVisible(id),
            event: REALTIME_EVENTS.conversationAssigneesChanged,
            payload: () => assigneesChanged.parse(payload),
          },
          {
            visible: lostConversation(id, branchIds, change),
            event: REALTIME_EVENTS.conversationAccessRevoked,
            payload: () => accessRevoked.parse(payload),
          },
        ];
      });
    });
  };
  return {
    type: CUSTOMER_ASSIGNEES_CHANGED_EVENT,
    version: CHAT_EVENT_VERSION,
    schema: assigneesData,
    handle,
  };
}

/** customer.merged: the kept customer's 1-1 threads (now holding the merged one's too), read in the
 * recipients' transaction (RLS of the channel's tenant), to who sees each of them now. */
function mergedSubscription(fanOut: FanOut): EventSubscription {
  const handle: EventSubscription['handle'] = async ({ eventId, tenantId, data }) => {
    const merged = mergedData.parse(data); // before any read: a bad shape fails the handler
    await fanOut(eventId, tenantId, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM conversations
        WHERE customer_id = ${merged.keptCustomerId} AND thread_type = 'user'
        ORDER BY id LIMIT ${ASSIGNEE_FANOUT_THREADS}`);
      return rows.map(({ id }) => ({
        visible: conversationVisible(id),
        event: REALTIME_EVENTS.conversationAssigneesChanged,
        payload: () => assigneesChanged.parse({ conversationId: id }),
      }));
    });
  };
  return { type: CUSTOMER_MERGED_EVENT, version: CHAT_EVENT_VERSION, schema: mergedData, handle };
}

/** notifications.changed: only the listed users, whatever they see; the payload is empty. */
function notificationsSubscription(fanOut: FanOut): EventSubscription {
  const handle: EventSubscription['handle'] = async ({ eventId, tenantId, data }) => {
    const { userIds } = notificationsData.parse(data); // before any read: a bad shape fails
    const payload = notificationsChanged.parse({});
    const visible: Visible = async (_tx, userId) => userIds.includes(userId);
    const event = REALTIME_EVENTS.notificationsChanged;
    await fanOut(eventId, tenantId, async () => [{ visible, event, payload: () => payload }]);
  };
  return {
    type: NOTIFICATIONS_CHANGED_EVENT,
    version: CHAT_EVENT_VERSION,
    schema: notificationsData,
    handle,
  };
}

export function createChatFanout(deps: FanoutDeps): { subscriptions: EventSubscription[] } {
  const fanOut = createFanout(deps);
  const ev = REALTIME_EVENTS;
  return {
    subscriptions: [
      subscription(fanOut, MESSAGE_RECEIVED_EVENT, receivedData, ev.messageReceived, (d) =>
        messageReceived.parse({
          conversationId: d.conversationId,
          messageId: d.messageId,
          sentAt: d.sentAt,
          direction: d.direction,
          origin: d.origin,
          contentKind: d.contentKind,
        }),
      ),
      subscription(fanOut, MESSAGE_STATUS_CHANGED_EVENT, statusData, ev.messageStatusChanged, (d) =>
        messageStatusChanged.parse({
          conversationId: d.conversationId,
          messageId: d.messageId,
          sentAt: d.sentAt,
          status: d.status,
          error: d.error,
        }),
      ),
      subscription(fanOut, CONVERSATION_UPDATED_EVENT, updatedData, ev.conversationUpdated, (d) =>
        conversationUpdated.parse({
          conversationId: d.conversationId,
          status: d.status,
          lastMessageAt: d.lastMessageAt,
        }),
      ),
      assigneesSubscription(fanOut),
      subscription(fanOut, NOTE_CREATED_EVENT, noteCreatedData, ev.noteCreated, (d) =>
        noteCreated.parse({ conversationId: d.conversationId, noteId: d.noteId }),
      ),
      subscription(fanOut, NOTE_DELETED_EVENT, noteDeletedData, ev.noteDeleted, (d) =>
        noteDeleted.parse({ conversationId: d.conversationId, noteId: d.noteId }),
      ),
      notificationsSubscription(fanOut),
      mergedSubscription(fanOut),
      subscription(
        fanOut,
        CONVERSATION_SLA_OVERDUE_EVENT,
        slaOverdueData,
        ev.conversationSlaOverdue,
        (d) =>
          slaOverdue.parse({
            conversationId: d.conversationId,
            awaitingReplySince: d.awaitingReplySince,
          }),
      ),
    ],
  };
}
