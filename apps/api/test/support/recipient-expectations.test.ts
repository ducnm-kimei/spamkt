// S3-20e (brainstorm D2): table test of the shared recipient table (support/recipient-expectations
// .ts) that the realtime and the push matrices both read. No database, no server: the permission
// table comes from docs/plan/permissions.md §2 (parsePermissionsDoc reads the file only) and every
// expected value below is written by hand from permissions.md §7.1, US-PUSH-03…05, US-INB-09/10/12/
// 14, never from production code. Coverage: every realtime event of REALTIME_EVENTS (except the
// channel.* events, whose rules live in the realtime matrix, and realtime.resync, a marker) and
// every NOTIFICATION_PUSH_KINDS kind has a row; a new name without a row is reported by name.
import { REALTIME_EVENTS } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { NOTIFICATION_PUSH_KINDS } from '../../src/modules/push/push-payload.js';
import { asSeenBy, type BuiltConv, type ChatActor, type TenantKey } from './chat-access.js';
import { parsePermissionsDoc } from './permission-world.js';
import {
  expectedCopies,
  missingRecipientRules,
  pushKindOf,
  RECIPIENT_RULES,
  type RecipientChannel,
} from './recipient-expectations.js';

const matrix = parsePermissionsDoc();

// Actors of chat-world.ts (as chat-access.test.ts lists them) plus an owner of tenant B.
const ACTORS: readonly (ChatActor & { readonly tenant: TenantKey })[] = [
  { key: 'owner', tenant: 'a', assignments: [{ loc: 'chain', role: 'owner' }] },
  { key: 'manager', tenant: 'a', assignments: [{ loc: 'q1', role: 'manager' }] },
  { key: 'sale', tenant: 'a', assignments: [{ loc: 'q3', role: 'sale' }] },
  { key: 'technician', tenant: 'a', assignments: [{ loc: 'q1', role: 'technician' }] },
  { key: 'saleQ1', tenant: 'a', assignments: [{ loc: 'q1', role: 'sale' }] },
  {
    key: 'saleNoQueue',
    tenant: 'a',
    assignments: [{ loc: 'q1', role: 'custom' }],
    customGrants: { 'chat.view': 'assigned', 'chat.send': 'assigned' },
  },
  {
    key: 'viewOnly',
    tenant: 'a',
    assignments: [{ loc: 'q1', role: 'custom' }],
    customGrants: { 'chat.view': 'branch' },
  },
  { key: 'ownerB', tenant: 'b', assignments: [{ loc: 'chain', role: 'owner' }] },
];
const actor = (key: string) => ACTORS.find((a) => a.key === key)!;

const BUILT: readonly BuiltConv[] = [
  ...['saleQ1', 'saleNoQueue'].map((k): BuiltConv => ({
    key: `q1-mine-${k}`,
    tenant: 'a',
    loc: 'q1',
    thread: 'user',
    sale: k,
    others: [],
  })),
  { key: 'q1-other', tenant: 'a', loc: 'q1', thread: 'user', sale: 'otherSale', others: [] },
  { key: 'q1-queue', tenant: 'a', loc: 'q1', thread: 'user', sale: null, others: [] },
  { key: 'q1-tech', tenant: 'a', loc: 'q1', thread: 'user', sale: null, others: ['technician'] },
  { key: 'q1-group', tenant: 'a', loc: 'q1', thread: 'group', sale: null, others: [] },
  { key: 'q3-queue', tenant: 'a', loc: 'q3', thread: 'user', sale: null, others: [] },
  { key: 'b-q1', tenant: 'b', loc: 'q1', thread: 'user', sale: null, others: [] },
];
const built = (key: string) => BUILT.find((c) => c.key === key)!;

/** expectedCopies for `who` on `conv` (as built), optionally with the state before a change. */
const copies = (
  channel: RecipientChannel,
  event: string,
  who: string,
  conv: string,
  extra: { before?: BuiltConv; listed?: boolean } = {},
) =>
  expectedCopies(matrix, {
    channel,
    event,
    tenant: actor(who).tenant,
    actor: actor(who),
    conv: asSeenBy(built(conv), who),
    ...(extra.before === undefined ? {} : { before: asSeenBy(extra.before, who) }),
    ...(extra.listed === undefined ? {} : { listed: extra.listed }),
  });

const READABLE_EVENTS = [
  REALTIME_EVENTS.messageReceived,
  REALTIME_EVENTS.messageStatusChanged,
  REALTIME_EVENTS.conversationUpdated,
  REALTIME_EVENTS.noteCreated,
  REALTIME_EVENTS.noteDeleted,
  REALTIME_EVENTS.conversationSlaOverdue,
] as const;

describe('coverage: every S3 realtime event and push kind has a row', () => {
  const ruled = [
    ...Object.values(REALTIME_EVENTS).filter(
      (e) =>
        e !== REALTIME_EVENTS.channelHealthChanged &&
        e !== REALTIME_EVENTS.channelStatusChanged &&
        // S4-11d: appointment events are covered by realtime/appointment-fanout.test.ts.
        e !== REALTIME_EVENTS.appointmentChanged &&
        e !== REALTIME_EVENTS.appointmentsPendingChanged &&
        // S5-10b: shift and time-off events are covered by realtime/shift-fanout.test.ts.
        e !== REALTIME_EVENTS.shiftChanged &&
        e !== REALTIME_EVENTS.timeOffChanged &&
        // S6-11c: campaign.changed is covered by realtime/campaign-fanout.test.ts.
        e !== REALTIME_EVENTS.campaignChanged &&
        // S36-02: call.changed is covered by realtime/call-fanout.test.ts.
        e !== REALTIME_EVENTS.callChanged &&
        e !== REALTIME_EVENTS.resync,
    ),
    ...NOTIFICATION_PUSH_KINDS,
  ];
  it('no name of the catalogues is missing from RECIPIENT_RULES', () => {
    expect(missingRecipientRules(ruled)).toEqual([]);
    expect(ruled.length).toBeGreaterThan(10);
  });
  it('a new name without a row is reported by name', () => {
    expect(missingRecipientRules([...ruled, 'conversation.renamed', 'reminder'])).toEqual([
      'conversation.renamed',
      'reminder',
    ]);
  });
  it('every row names its channel and its source document', () => {
    for (const [name, rule] of Object.entries(RECIPIENT_RULES)) {
      expect(['realtime', 'push']).toContain(rule.channel);
      expect(rule.source.length, name).toBeGreaterThan(10);
    }
  });
  it('an unknown event, or a known one on the other channel, throws', () => {
    expect(() =>
      copies('realtime', REALTIME_EVENTS.channelHealthChanged, 'owner', 'q1-queue'),
    ).toThrow(/no recipient rule/);
    expect(() => copies('push', REALTIME_EVENTS.messageReceived, 'owner', 'q1-queue')).toThrow(
      /no recipient rule/,
    );
    expect(() => copies('realtime', 'queue', 'owner', 'q1-queue')).toThrow(/no recipient rule/);
  });
});

describe('realtime: who reads the conversation (chatReadable, every thread type)', () => {
  it.each(READABLE_EVENTS)('%s', (event) => {
    const row = (who: string) =>
      BUILT.map((c) => `${c.key}=${copies('realtime', event, who, c.key)}`).join(' ');
    expect(row('viewOnly')).toBe(
      'q1-mine-saleQ1=1 q1-mine-saleNoQueue=1 q1-other=1 q1-queue=1 q1-tech=1 q1-group=1 q3-queue=0 b-q1=0',
    );
    expect(row('saleQ1')).toBe(
      'q1-mine-saleQ1=1 q1-mine-saleNoQueue=0 q1-other=0 q1-queue=1 q1-tech=1 q1-group=0 q3-queue=0 b-q1=0',
    );
    expect(row('saleNoQueue')).toBe(
      'q1-mine-saleQ1=0 q1-mine-saleNoQueue=1 q1-other=0 q1-queue=0 q1-tech=0 q1-group=0 q3-queue=0 b-q1=0',
    );
    expect(row('technician')).toBe(
      'q1-mine-saleQ1=0 q1-mine-saleNoQueue=0 q1-other=0 q1-queue=0 q1-tech=1 q1-group=0 q3-queue=0 b-q1=0',
    );
    expect(row('sale')).toBe(
      'q1-mine-saleQ1=0 q1-mine-saleNoQueue=0 q1-other=0 q1-queue=0 q1-tech=0 q1-group=0 q3-queue=1 b-q1=0',
    );
    expect(row('owner')).toBe(
      'q1-mine-saleQ1=1 q1-mine-saleNoQueue=1 q1-other=1 q1-queue=1 q1-tech=1 q1-group=1 q3-queue=1 b-q1=0',
    );
    expect(row('ownerB')).toBe(
      'q1-mine-saleQ1=0 q1-mine-saleNoQueue=0 q1-other=0 q1-queue=0 q1-tech=0 q1-group=0 q3-queue=0 b-q1=1',
    );
  });

  it('conversation.assignees_changed: who reads a 1-1 thread (a group has no customer)', () => {
    const e = REALTIME_EVENTS.conversationAssigneesChanged;
    expect(copies('realtime', e, 'saleQ1', 'q1-queue')).toBe(1);
    expect(copies('realtime', e, 'saleQ1', 'q1-other')).toBe(0);
    expect(copies('realtime', e, 'viewOnly', 'q1-other')).toBe(1);
    expect(copies('realtime', e, 'viewOnly', 'q1-group')).toBe(0);
    expect(copies('realtime', e, 'owner', 'q1-group')).toBe(0);
    expect(copies('realtime', e, 'ownerB', 'q1-queue')).toBe(0);
  });

  it('conversation.access_revoked: read before AND not read after the change', () => {
    const e = REALTIME_EVENTS.conversationAccessRevoked;
    // q1-queue as it was, now assigned to otherSale (it left the queue).
    const queue = built('q1-queue');
    const taken = (who: string) =>
      expectedCopies(matrix, {
        channel: 'realtime',
        event: e,
        tenant: actor(who).tenant,
        actor: actor(who),
        conv: asSeenBy({ ...queue, sale: 'otherSale' }, who),
        before: asSeenBy(queue, who),
      });
    expect(taken('saleQ1')).toBe(1); // saw it through chat.queue only
    expect(taken('viewOnly')).toBe(0); // chat.view branch: still reads it
    expect(taken('manager')).toBe(0);
    expect(taken('saleNoQueue')).toBe(0); // never read it
    expect(taken('technician')).toBe(0);
    expect(taken('ownerB')).toBe(0);
    // q1-mine-saleNoQueue: its Sale removed, the thread enters the queue.
    expect(
      copies('realtime', e, 'saleNoQueue', 'q1-queue', { before: built('q1-mine-saleNoQueue') }),
    ).toBe(1);
    expect(
      copies('realtime', e, 'saleQ1', 'q1-queue', { before: built('q1-mine-saleNoQueue') }),
    ).toBe(0);
    // Without a "before" state there is no revocation.
    expect(() => copies('realtime', e, 'saleQ1', 'q1-queue')).toThrow(/before/);
  });

  it('notifications.changed: exactly the listed users, whatever they read', () => {
    const e = REALTIME_EVENTS.notificationsChanged;
    expect(copies('realtime', e, 'saleNoQueue', 'q3-queue', { listed: true })).toBe(1);
    expect(copies('realtime', e, 'owner', 'q1-queue', { listed: false })).toBe(0);
    expect(copies('realtime', e, 'ownerB', 'b-q1', { listed: false })).toBe(0);
    expect(() => copies('realtime', e, 'owner', 'q1-queue')).toThrow(/listed/);
  });
});

describe('push: the same readability, narrowed per kind', () => {
  it('pushKindOf: queue without a `sale` assignee, message otherwise', () => {
    expect(pushKindOf(asSeenBy(built('q1-queue'), 'owner'))).toBe('queue');
    expect(pushKindOf(asSeenBy(built('q1-tech'), 'technician'))).toBe('queue');
    expect(pushKindOf(asSeenBy(built('q1-other'), 'owner'))).toBe('message');
    expect(pushKindOf(asSeenBy(built('q1-mine-saleQ1'), 'saleQ1'))).toBe('message');
  });

  it('message / queue (push.deliver): chatReadable, 1-1 thread, the kind of the thread', () => {
    const row = (who: string) =>
      BUILT.map(
        (c) =>
          `${c.key}=${copies('push', 'message', who, c.key)}${copies('push', 'queue', who, c.key)}`,
      ).join(' ');
    // §7.1 item 2c: chat.view `branch` alone receives the queue push of its branch.
    expect(row('viewOnly')).toBe(
      'q1-mine-saleQ1=10 q1-mine-saleNoQueue=10 q1-other=10 q1-queue=01 q1-tech=01 q1-group=00 q3-queue=00 b-q1=00',
    );
    expect(row('saleQ1')).toBe(
      'q1-mine-saleQ1=10 q1-mine-saleNoQueue=00 q1-other=00 q1-queue=01 q1-tech=01 q1-group=00 q3-queue=00 b-q1=00',
    );
    // US-PUSH-04: `assigned` without chat.queue never gets the stranger's push.
    expect(row('saleNoQueue')).toBe(
      'q1-mine-saleQ1=00 q1-mine-saleNoQueue=10 q1-other=00 q1-queue=00 q1-tech=00 q1-group=00 q3-queue=00 b-q1=00',
    );
    expect(row('technician')).toBe(
      'q1-mine-saleQ1=00 q1-mine-saleNoQueue=00 q1-other=00 q1-queue=00 q1-tech=01 q1-group=00 q3-queue=00 b-q1=00',
    );
    expect(row('owner')).toBe(
      'q1-mine-saleQ1=10 q1-mine-saleNoQueue=10 q1-other=10 q1-queue=01 q1-tech=01 q1-group=00 q3-queue=01 b-q1=00',
    );
    expect(row('ownerB')).toBe(
      'q1-mine-saleQ1=00 q1-mine-saleNoQueue=00 q1-other=00 q1-queue=00 q1-tech=00 q1-group=00 q3-queue=00 b-q1=01',
    );
  });

  it('mention / sla (push.notify): the row user only, while it reads a 1-1 thread', () => {
    for (const kind of ['mention', 'sla'] as const) {
      expect(copies('push', kind, 'viewOnly', 'q1-other', { listed: true })).toBe(1);
      expect(copies('push', kind, 'viewOnly', 'q1-other', { listed: false })).toBe(0);
      expect(copies('push', kind, 'viewOnly', 'q3-queue', { listed: true })).toBe(0);
      expect(copies('push', kind, 'viewOnly', 'q1-group', { listed: true })).toBe(0);
      expect(copies('push', kind, 'saleQ1', 'q1-queue', { listed: true })).toBe(1);
      expect(copies('push', kind, 'saleNoQueue', 'q1-queue', { listed: true })).toBe(0);
      expect(copies('push', kind, 'ownerB', 'b-q1', { listed: true })).toBe(1);
      expect(copies('push', kind, 'owner', 'b-q1', { listed: true })).toBe(0);
    }
    expect(() => copies('push', 'mention', 'owner', 'q1-queue')).toThrow(/listed/);
  });

  it('assigned (push.notify): the row user, while an assignee who reads the 1-1 thread', () => {
    expect(copies('push', 'assigned', 'saleQ1', 'q1-mine-saleQ1', { listed: true })).toBe(1);
    expect(copies('push', 'assigned', 'technician', 'q1-tech', { listed: true })).toBe(1);
    expect(copies('push', 'assigned', 'technician', 'q1-tech', { listed: false })).toBe(0);
    // US-INB-10: no longer (or never) an assignee: no "Bạn được giao khách" push.
    expect(copies('push', 'assigned', 'owner', 'q1-queue', { listed: true })).toBe(0);
    expect(copies('push', 'assigned', 'viewOnly', 'q1-other', { listed: true })).toBe(0);
  });
});
