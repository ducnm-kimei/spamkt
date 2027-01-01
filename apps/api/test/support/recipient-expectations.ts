// S3-20e (brainstorm D2; CLAUDE.md invariant 2): ONE recipient table for the S3 realtime events
// and the business push kinds, read by both matrices (realtime-recipient-matrix.test.ts,
// push-recipient-matrix.test.ts) so the two channels can never disagree on who may learn of a
// conversation. Written from the documents only (each row names its source) on top of the
// independent chat model of chat-access.ts (chatReadable). PURE: types only from production (the
// event and kind names are a catalogue, not logic); no database, no server, no scope helper of the
// API. A row only narrows chatReadable: no channel ever reaches someone who cannot read the thread.
import type { NotificationPushKind } from '../../src/modules/push/push-payload.js';
import type { RealtimeEventName } from '@spamkt/shared';
import {
  type ChatActor,
  type ChatConv,
  chatReadable,
  type DocMatrix,
  type TenantKey,
} from './chat-access.js';

export type RecipientChannel = 'realtime' | 'push';

/** How a row decides, on top of chatReadable (`readable` below). */
export type RecipientTest =
  /** readable (any thread type, or 1-1 threads only). */
  | { readonly kind: 'readable'; readonly threads: 'any' | 'user' }
  /** readable before the assignee change AND not readable after it. */
  | { readonly kind: 'lost' }
  /** named by the event (its user list), whatever the actor reads. */
  | { readonly kind: 'listed' }
  /** push.deliver: readable 1-1 thread whose kind (queue / message) is this row's. */
  | { readonly kind: 'deliver'; readonly queue: boolean }
  /** push.notify: the notification row's user, still reading the 1-1 thread (and, `assignee`,
   * still one of the customer's assignees). */
  | { readonly kind: 'notify'; readonly assignee: boolean };

export interface RecipientRule {
  readonly channel: RecipientChannel;
  readonly test: RecipientTest;
  /** The document the row comes from. */
  readonly source: string;
}

// S4-11d: appointment events are not chat events — this table models a conversation (ChatConv),
// so their recipients are covered by realtime/appointment-fanout.test.ts instead.
// S6-11c: campaign.changed is not a chat event; realtime/campaign-fanout.test.ts covers it.
// S5-10b: shift.changed and time_off.changed are not chat events either (permissions.md §7.4.5-6,
// US-SHF-09); realtime/shift-fanout.test.ts covers their recipients.
// S36-02: call.changed is not a chat event; realtime/call-fanout.test.ts covers its recipients.
type RuledRealtime = Exclude<
  RealtimeEventName,
  | 'channel.health_changed'
  | 'channel.status_changed'
  | 'appointment.changed'
  | 'campaign.changed'
  | 'appointments.pending_changed'
  | 'shift.changed'
  | 'time_off.changed'
  | 'call.changed'
  | 'realtime.resync'
>;

const readableAny = { kind: 'readable', threads: 'any' } as const;

/** Event / kind → rule. Realtime event names hold a dot, push kinds do not: no collision. */
export const RECIPIENT_RULES = {
  'message.received': {
    channel: 'realtime',
    test: readableAny,
    source: 'permissions.md §7.1 item 2g, §8 last line; US-INB-07; invariant 2',
  },
  'message.status_changed': {
    channel: 'realtime',
    test: readableAny,
    source: 'permissions.md §8 last line; US-INB-07; invariant 2',
  },
  'conversation.updated': {
    channel: 'realtime',
    test: readableAny,
    source: 'permissions.md §8 last line; US-INB-07; invariant 2',
  },
  // A change of the customer's assignees fans out per 1-1 thread of that customer: a group thread
  // has no customer, so it never has such an event (erd.md decision 11, US-INB-10).
  'conversation.assignees_changed': {
    channel: 'realtime',
    test: { kind: 'readable', threads: 'user' },
    source: 'US-INB-09, US-INB-10; permissions.md §7.1 items 2b, 6; erd.md decision 11',
  },
  'conversation.access_revoked': {
    channel: 'realtime',
    test: { kind: 'lost' },
    source: 'US-INB-10 ("người bị gỡ mất quyền xem ngay"); US-INB-09 (leaves the queue)',
  },
  'note.created': {
    channel: 'realtime',
    test: readableAny,
    source: 'permissions.md §7.1 item 2g ("xem ghi chú cần xem được hội thoại"); US-INB-11',
  },
  'note.deleted': {
    channel: 'realtime',
    test: readableAny,
    source: 'permissions.md §7.1 item 2g; US-INB-11',
  },
  'notifications.changed': {
    channel: 'realtime',
    test: { kind: 'listed' },
    source: 'US-INB-12 (chuông của người được nhắc); permissions.md §7.1 item 2g',
  },
  'conversation.sla_overdue': {
    channel: 'realtime',
    test: readableAny,
    source: 'US-INB-14 (nhãn "Quá hạn trả lời" cập nhật realtime); permissions.md §8 last line',
  },
  message: {
    channel: 'push',
    test: { kind: 'deliver', queue: false },
    source: 'US-PUSH-03 (mọi user đang xem được hội thoại); permissions.md §7.1 item 2g',
  },
  queue: {
    channel: 'push',
    test: { kind: 'deliver', queue: true },
    source: 'US-PUSH-04; permissions.md §7.1 items 2, 2b, 2c (chat.view branch/all = queue)',
  },
  mention: {
    channel: 'push',
    test: { kind: 'notify', assignee: false },
    source: 'US-INB-12, US-PUSH-03 (cùng quy tắc người nhận); permissions.md §7.1 item 2g',
  },
  assigned: {
    channel: 'push',
    test: { kind: 'notify', assignee: true },
    source: 'US-INB-10 ("người mới nhận ... Bạn được giao khách"; người bị gỡ không nhận push)',
  },
  sla: {
    channel: 'push',
    test: { kind: 'notify', assignee: false },
    source: 'US-INB-14, US-PUSH-03; permissions.md §7.1 item 3',
  },
} as const satisfies Record<RuledRealtime | NotificationPushKind, RecipientRule>;

/** Names (events or kinds) of a catalogue without a row: a new one turns the coverage test red. */
export const missingRecipientRules = (names: readonly string[]): string[] =>
  names.filter((n) => !Object.hasOwn(RECIPIENT_RULES, n));

/** The push.deliver kind of a 1-1 thread: `queue` while it has no `sale` assignee (decision 11). */
export const pushKindOf = (conv: ChatConv): 'queue' | 'message' =>
  conv.saleAssignee === null ? 'queue' : 'message';

export interface ExpectInput {
  readonly channel: RecipientChannel;
  readonly event: string;
  /** The actor's tenant (the model's `tenant` argument). */
  readonly tenant: TenantKey;
  readonly actor: ChatActor;
  /** The conversation as the actor sees it NOW (after the change, for access_revoked). */
  readonly conv: ChatConv;
  /** access_revoked: the same conversation as the actor saw it before the change. */
  readonly before?: ChatConv;
  /** notifications.changed / push.notify: the actor is a user the event (or the row) names, on
   * the actor's own tenant. */
  readonly listed?: boolean;
}

/** Copies of `event` the actor should get for `conv` (0 or 1), per RECIPIENT_RULES. `matrix` is
 * permissions.md §2 (or a copy with a cell changed, to model a revoked grant). */
export function expectedCopies(matrix: DocMatrix, input: ExpectInput): 0 | 1 {
  const rule = Object.hasOwn(RECIPIENT_RULES, input.event)
    ? (RECIPIENT_RULES as Readonly<Record<string, RecipientRule>>)[input.event]
    : undefined;
  if (rule === undefined || rule.channel !== input.channel) {
    throw new Error(`no recipient rule for ${input.channel} ${input.event}`);
  }
  const readable = (conv: ChatConv) => chatReadable(matrix, input.tenant, input.actor, conv);
  const listed = () => {
    if (input.listed === undefined) throw new Error(`${input.event} needs listed`);
    return input.listed;
  };
  const conv = input.conv;
  const t = rule.test;
  const reached = (): boolean => {
    switch (t.kind) {
      case 'readable':
        return (t.threads === 'any' || conv.thread === 'user') && readable(conv);
      case 'lost':
        if (input.before === undefined) throw new Error(`${input.event} needs before`);
        return readable(input.before) && !readable(conv);
      case 'listed':
        return listed();
      case 'deliver':
        return (
          conv.thread === 'user' && (pushKindOf(conv) === 'queue') === t.queue && readable(conv)
        );
      case 'notify': {
        const assignee = conv.saleAssignee === 'self' || conv.otherAssignee === 'self';
        return listed() && conv.thread === 'user' && (!t.assignee || assignee) && readable(conv);
      }
    }
  };
  return reached() ? 1 : 0;
}
