// S2-19a: table test of the independent chat scope model (support/chat-access.ts). No database, no
// server: the permission table comes from docs/plan/permissions.md §2 (parsePermissionsDoc reads
// the file only) and every expected set below is written by hand from §2, §4.2, §7.1 and erd.md
// decision 11, never from production code. If the model and this table disagree, the model is
// wrong (or the documents changed): fix the model, never the table to match it.
import { describe, expect, it } from 'vitest';
import {
  asSeenBy,
  type BuiltConv,
  CHAT_COLUMNS,
  type ChatActor,
  chatAssignable,
  chatReadable,
  chatRepliable,
  chatSendable,
  holdsPermission,
  missingChatSpecs,
  reachesBranch,
  staleChatSpecs,
  statusVisible,
} from './chat-access.js';
import { CUSTOM_GRANTS, parsePermissionsDoc, SYSTEM_COLUMNS } from './permission-world.js';

const matrix = parsePermissionsDoc();

// The S1-22 actors (permission-world ACTOR_PLAN) plus the two S2-19 Sales of chat-world.ts.
const ACTORS: readonly ChatActor[] = [
  { key: 'owner', assignments: [{ loc: 'chain', role: 'owner' }] },
  { key: 'manager', assignments: [{ loc: 'q1', role: 'manager' }] },
  { key: 'doctor', assignments: [{ loc: 'chain', role: 'doctor' }] },
  { key: 'sale', assignments: [{ loc: 'q3', role: 'sale' }] },
  { key: 'technician', assignments: [{ loc: 'q1', role: 'technician' }] },
  {
    key: 'multi',
    assignments: [
      { loc: 'q1', role: 'manager' },
      { loc: 'q3', role: 'sale' },
    ],
  },
  { key: 'custom', assignments: [{ loc: 'chain', role: 'custom' }], customGrants: CUSTOM_GRANTS },
  { key: 'saleQ1', assignments: [{ loc: 'q1', role: 'sale' }] },
  {
    key: 'saleNoQueue',
    assignments: [{ loc: 'q1', role: 'custom' }],
    customGrants: { 'chat.view': 'assigned', 'chat.send': 'assigned' },
  },
  // S3-20a: custom role with only chat.view `branch` at Q.1.
  {
    key: 'viewOnly',
    assignments: [{ loc: 'q1', role: 'custom' }],
    customGrants: { 'chat.view': 'branch' },
  },
];
const actor = (key: string) => ACTORS.find((a) => a.key === key)!;

// The conversations of chat-world.ts, as built (assignees named by actor key; `otherSale` is a
// Sale of Q.1 who is not an actor).
const BUILT: readonly BuiltConv[] = [
  ...['sale', 'technician', 'multi', 'saleQ1', 'saleNoQueue'].map((k): BuiltConv => ({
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
  { key: 'q3-mine-sale', tenant: 'a', loc: 'q3', thread: 'user', sale: 'sale', others: [] },
  { key: 'b-q1', tenant: 'b', loc: 'q1', thread: 'user', sale: null, others: [] },
];
const A_KEYS = BUILT.filter((c) => c.tenant === 'a').map((c) => c.key);
const Q1_KEYS = BUILT.filter((c) => c.tenant === 'a' && c.loc === 'q1').map((c) => c.key);

const readable = (key: string) =>
  BUILT.filter((c) => chatReadable(matrix, 'a', actor(key), asSeenBy(c, key)))
    .map((c) => c.key)
    .sort();
const sendable = (key: string) =>
  BUILT.filter((c) => chatSendable(matrix, 'a', actor(key), asSeenBy(c, key)))
    .map((c) => c.key)
    .sort();
const repliable = (key: string) =>
  BUILT.filter((c) => chatRepliable(matrix, 'a', actor(key), asSeenBy(c, key)))
    .map((c) => c.key)
    .sort();
const sorted = (keys: readonly string[]) => [...keys].sort();

describe('chat scope model (permissions.md §2, §4.2, §7.1; erd.md decision 11)', () => {
  it('reads the role columns in the order parsePermissionsDoc returns them', () => {
    expect([...CHAT_COLUMNS]).toEqual([...SYSTEM_COLUMNS]);
    // §2 row `chat.view`, `chat.send` and row `chat.queue`, read from the document.
    expect(matrix['chat.view']).toEqual(['all', 'branch', 'all', 'assigned', 'assigned']);
    expect(matrix['chat.send']).toEqual(['all', 'branch', 'all', 'assigned', 'assigned']);
    expect(matrix['chat.queue']).toEqual(['all', 'branch', undefined, 'branch', undefined]);
  });

  it('owner reads and sends every conversation of the tenant, none of another tenant', () => {
    expect(readable('owner')).toEqual(sorted(A_KEYS));
    expect(sendable('owner')).toEqual(sorted(A_KEYS));
  });

  it('manager Q.1 reads and sends every Q.1 conversation (groups too), nothing in Q.3', () => {
    expect(readable('manager')).toEqual(sorted(Q1_KEYS));
    expect(sendable('manager')).toEqual(sorted(Q1_KEYS));
  });

  it('doctor (chat.view/chat.send all, §2) reads and sends everything of the tenant', () => {
    expect(readable('doctor')).toEqual(sorted(A_KEYS));
    expect(sendable('doctor')).toEqual(sorted(A_KEYS));
  });

  it('Sale Q.1: own customers (any branch), the unassigned Q.1 queue; never a group or a customer of another sale; sends only to own customers', () => {
    // q1-tech has only a technician assignee: still in the Sale queue (decision 11).
    expect(readable('saleQ1')).toEqual(sorted(['q1-mine-saleQ1', 'q1-queue', 'q1-tech']));
    expect(readable('saleQ1')).not.toContain('q1-group');
    expect(readable('saleQ1')).not.toContain('q1-other');
    expect(readable('saleQ1')).not.toContain('q3-queue');
    expect(sendable('saleQ1')).toEqual(['q1-mine-saleQ1']);
  });

  it('Sale Q.3 (S1-22): own customers in Q.1 and Q.3, the Q.3 queue only; sends to own customers', () => {
    expect(readable('sale')).toEqual(sorted(['q1-mine-sale', 'q3-mine-sale', 'q3-queue']));
    expect(sendable('sale')).toEqual(sorted(['q1-mine-sale', 'q3-mine-sale']));
  });

  it('technician Q.1: only own customers (any assignee kind), no queue', () => {
    expect(readable('technician')).toEqual(sorted(['q1-mine-technician', 'q1-tech']));
    expect(sendable('technician')).toEqual(sorted(['q1-mine-technician', 'q1-tech']));
  });

  it('multi (manager Q.1 + Sale Q.3): the union of both assignments (§4.2)', () => {
    expect(readable('multi')).toEqual(sorted([...Q1_KEYS, 'q3-queue']));
    expect(sendable('multi')).toEqual(sorted(Q1_KEYS));
  });

  it('the S1-22 custom role (no chat.*) holds nothing and reaches nothing', () => {
    expect(holdsPermission(matrix, actor('custom'), 'chat.view')).toBe(false);
    expect(holdsPermission(matrix, actor('custom'), 'chat.send')).toBe(false);
    expect(readable('custom')).toEqual([]);
    expect(sendable('custom')).toEqual([]);
  });

  it('a Sale without chat.queue sees no queue, only own customers', () => {
    expect(holdsPermission(matrix, actor('saleNoQueue'), 'chat.queue')).toBe(false);
    expect(readable('saleNoQueue')).toEqual(['q1-mine-saleNoQueue']);
    expect(sendable('saleNoQueue')).toEqual(['q1-mine-saleNoQueue']);
  });

  it('a custom role with only chat.view `branch` reads all of Q.1 (queue, groups, others) and sends nothing (§7.1 item 2c, §3 rule 7)', () => {
    const v = actor('viewOnly');
    expect(holdsPermission(matrix, v, 'chat.view')).toBe(true);
    expect(holdsPermission(matrix, v, 'chat.send')).toBe(false);
    expect(holdsPermission(matrix, v, 'chat.queue')).toBe(false);
    expect(reachesBranch(matrix, v, 'chat.view', 'q1')).toBe(true);
    expect(reachesBranch(matrix, v, 'chat.view', 'q3')).toBe(false);
    expect(readable('viewOnly')).toEqual(sorted(Q1_KEYS));
    for (const k of ['q1-other', 'q1-queue', 'q1-tech', 'q1-group', 'q1-mine-sale']) {
      expect(readable('viewOnly')).toContain(k);
    }
    for (const k of ['q3-queue', 'q3-mine-sale', 'b-q1']) {
      expect(readable('viewOnly')).not.toContain(k);
    }
    expect(sendable('viewOnly')).toEqual([]);
    expect(repliable('viewOnly')).toEqual([]);
    expect(BUILT.filter((c) => chatAssignable(matrix, 'a', v, asSeenBy(c, 'viewOnly')))).toEqual(
      [],
    );
    expect((['q1', 'q3'] as const).filter((l) => statusVisible(matrix, v, l))).toEqual(['q1']);
  });

  it('a conversation of another tenant is never reached, whatever the scope', () => {
    for (const a of ACTORS) {
      const foreign = asSeenBy(
        BUILT.find((c) => c.key === 'b-q1')!,
        a.key,
      );
      expect(chatReadable(matrix, 'a', a, foreign)).toBe(false);
      expect(chatSendable(matrix, 'a', a, foreign)).toBe(false);
    }
  });

  it('asSeenBy: the actor is "self" as the sale or as another assignee', () => {
    const tech = BUILT.find((c) => c.key === 'q1-tech')!;
    expect(asSeenBy(tech, 'technician')).toMatchObject({
      saleAssignee: null,
      otherAssignee: 'self',
    });
    expect(asSeenBy(tech, 'saleQ1')).toMatchObject({ saleAssignee: null });
    expect(asSeenBy(tech, 'saleQ1').otherAssignee).toBeUndefined();
    const other = BUILT.find((c) => c.key === 'q1-other')!;
    expect(asSeenBy(other, 'saleQ1').saleAssignee).toBe('other');
  });

  it('a custom assignment without its grants is a fixture error, never "no access"', () => {
    const broken: ChatActor = { key: 'broken', assignments: [{ loc: 'q1', role: 'custom' }] };
    expect(() => holdsPermission(matrix, broken, 'chat.view')).toThrow(/customGrants/);
  });
});

// S3-06a: sending a message also reaches the queue (§7.1 items 2b-2d); written by hand from §2.
describe('reply model (permissions.md §7.1 items 2b-2d; US-INB-09)', () => {
  it.each([
    ['owner', A_KEYS],
    ['manager', Q1_KEYS],
    ['doctor', A_KEYS],
    // The Q.1 queue (q1-tech has only a technician: still the Sale queue), never a group.
    ['saleQ1', ['q1-mine-saleQ1', 'q1-queue', 'q1-tech']],
    ['sale', ['q1-mine-sale', 'q3-mine-sale', 'q3-queue']],
    // No chat.queue and chat.view only `assigned`: the queue stays closed.
    ['technician', ['q1-mine-technician', 'q1-tech']],
    ['multi', [...Q1_KEYS, 'q3-queue']],
    ['custom', []],
    ['saleNoQueue', ['q1-mine-saleNoQueue']],
  ] as const)('%s replies to %j', (key, keys) => {
    expect(repliable(key)).toEqual(sorted(keys));
    // Never narrower than chat.send, never wider than what the actor reads.
    for (const k of sendable(key)) expect(repliable(key)).toContain(k);
    for (const k of repliable(key)) expect(readable(key)).toContain(k);
  });

  it('a queue thread with a sale assignee, or a group, is not opened by the queue', () => {
    const saleQ1 = actor('saleQ1');
    const base = { key: 'x', tenant: 'a', loc: 'q1', thread: 'user' } as const;
    expect(chatRepliable(matrix, 'a', saleQ1, { ...base, saleAssignee: null })).toBe(true);
    expect(chatRepliable(matrix, 'a', saleQ1, { ...base, saleAssignee: 'other' })).toBe(false);
    expect(chatRepliable(matrix, 'a', saleQ1, { ...base, saleAssignee: 'self' })).toBe(true);
    const group = { ...base, thread: 'group', saleAssignee: null } as const;
    expect(chatRepliable(matrix, 'a', saleQ1, group)).toBe(false);
    expect(chatRepliable(matrix, 'a', saleQ1, { ...base, loc: 'q3', saleAssignee: null })).toBe(
      false,
    );
  });

  it('chat.queue without chat.send opens nothing; another tenant is never reached', () => {
    const queueOnly: ChatActor = {
      key: 'queueOnly',
      assignments: [{ loc: 'q1', role: 'custom' }],
      customGrants: { 'chat.view': 'assigned', 'chat.queue': 'branch' },
    };
    const queue = asSeenBy(
      BUILT.find((c) => c.key === 'q1-queue')!,
      'queueOnly',
    );
    expect(chatReadable(matrix, 'a', queueOnly, queue)).toBe(true);
    expect(chatRepliable(matrix, 'a', queueOnly, queue)).toBe(false);
    const foreign = BUILT.find((c) => c.key === 'b-q1')!;
    for (const a of ACTORS)
      expect(chatRepliable(matrix, 'a', a, asSeenBy(foreign, a.key))).toBe(false);
  });
});

describe('assignee writes (S3-06b; permissions.md §2 chat.assign, §7.1 items 2b, 6)', () => {
  const assignable = (key: string) =>
    BUILT.filter((c) => chatAssignable(matrix, 'a', actor(key), asSeenBy(c, key)))
      .map((c) => c.key)
      .sort();
  const Q1_USER = Q1_KEYS.filter((k) => k !== 'q1-group');

  it('reads the chat.assign row from the document', () => {
    expect(matrix['chat.assign']).toEqual(['all', 'branch', undefined, undefined, undefined]);
  });

  it.each([
    // Every 1-1 thread of the tenant, never a group, never tenant B.
    ['owner', A_KEYS.filter((k) => k !== 'q1-group')],
    // The 1-1 threads of Q.1, whoever is assigned (a manager reassigns at any time).
    ['manager', Q1_USER],
    ['multi', Q1_USER],
    // No chat.assign: nothing, not even their own customers.
    ['doctor', []],
    ['sale', []],
    ['technician', []],
    ['custom', []],
    ['saleQ1', []],
    ['saleNoQueue', []],
  ] as const)('%s assigns on %j', (key, keys) => {
    expect(assignable(key)).toEqual(sorted(keys));
    expect(holdsPermission(matrix, actor(key), 'chat.assign')).toBe(keys.length > 0);
  });

  it('a group or another tenant is never assignable, even for chat.assign all', () => {
    const owner = actor('owner');
    const base = { key: 'x', tenant: 'a', loc: 'q3', thread: 'user', saleAssignee: null } as const;
    expect(chatAssignable(matrix, 'a', owner, base)).toBe(true);
    expect(chatAssignable(matrix, 'a', owner, { ...base, thread: 'group' })).toBe(false);
    expect(chatAssignable(matrix, 'a', owner, { ...base, tenant: 'b' })).toBe(false);
    expect(chatAssignable(matrix, 'a', actor('manager'), base)).toBe(false);
  });
});

describe('channel account lists (permissions.md §2 channel.view; US-CH status line)', () => {
  it.each([
    ['owner', ['q1', 'q3']],
    ['manager', ['q1']],
    ['multi', ['q1']],
    ['doctor', []],
    ['sale', []],
    ['technician', []],
    ['saleQ1', []],
  ] as const)('channel.view of %s reaches %j', (key, locs) => {
    expect(
      (['q1', 'q3'] as const).filter((l) => reachesBranch(matrix, actor(key), 'channel.view', l)),
    ).toEqual([...locs]);
  });

  it.each([
    ['owner', ['q1', 'q3']],
    ['manager', ['q1']],
    ['doctor', ['q1', 'q3']],
    ['sale', ['q3']],
    ['technician', ['q1']],
    ['multi', ['q1', 'q3']],
    ['custom', []],
    ['saleQ1', ['q1']],
    ['saleNoQueue', ['q1']],
  ] as const)('the chat availability of %s covers %j', (key, locs) => {
    expect((['q1', 'q3'] as const).filter((l) => statusVisible(matrix, actor(key), l))).toEqual([
      ...locs,
    ]);
  });
});

describe('S2 route coverage helpers', () => {
  const specs = { 'GET /conversations': {} };
  it('reports a mounted chat./channel. route without an entry, and only those', () => {
    const rows = [
      { route: 'GET /conversations', permission: 'chat.view' },
      { route: 'POST /conversations/:id/assign', permission: 'chat.assign' },
      { route: 'GET /channel-accounts/brand-new', permission: 'channel.view' },
      { route: 'GET /users', permission: 'user.manage' },
      { route: 'GET /me', permission: undefined },
    ];
    expect(missingChatSpecs(rows, specs)).toEqual([
      'POST /conversations/:id/assign',
      'GET /channel-accounts/brand-new',
    ]);
  });

  it('reports an entry that names no mounted S2 route', () => {
    expect(staleChatSpecs([{ route: 'GET /users', permission: 'user.manage' }], specs)).toEqual([
      'GET /conversations',
    ]);
    expect(
      staleChatSpecs([{ route: 'GET /conversations', permission: 'chat.view' }], specs),
    ).toEqual([]);
  });
});
