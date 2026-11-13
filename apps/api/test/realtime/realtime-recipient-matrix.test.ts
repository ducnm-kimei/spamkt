// S2-19b (brief §14 gate for S2; permissions.md §2, §7.1, §8 last line; erd.md decision 11;
// US-CH; CLAUDE.md invariants 1, 2, 7): realtime recipients compared with the INDEPENDENT model of
// support/chat-access.ts (documents + fixture assignees), never with production code. Two real
// realtime servers (createApp) on one Valkey over the Compose Postgres, the S2-19a chat world
// (support/chat-world.ts) and one socket per actor (tenant A's actors, `saleQ1`, `saleNoQueue`, `viewOnly` (S3-20a), and
// an owner of tenant B), alternating between the two instances. Events are PUBLISHed straight on
// `t:<tenant>:<type>` in the relay's message shape (no relay: not a serial suite; tenants and ids
// are fresh UUID v7). Expected copies per socket: the chat events from the shared recipient table
// of support/recipient-expectations.ts (S3-20e, brainstorm D2; the push matrix reads the same rows):
//   message.received / message.status_changed / conversation.updated / note.created /
//   note.deleted / conversation.sla_overdue          chatReadable ? 1 : 0 (every thread type)
//   conversation.assignees_changed                    chatReadable on a 1-1 thread
//   conversation.access_revoked                       readable before AND not readable after a
//                                                     real assignee change (fixture copies)
//   notifications.changed                             exactly the listed users of the tenant
// and two channel rules kept here:
//   channel.health_changed  channel.view reaches the account's branch (reachesBranch)
//   channel.status_changed  statusVisible (the rule S2-19a used for the status route, US-CH)
// "Just revoked" (S3-20, US-PUSH-03 / WSM lesson 13): a grant removed between two publications of
// the same events; the second follows the table recomputed with the lowered matrix.
// A tenant never reaches another: the actor's tenant must be the record's. One secondary case
// compares the model with the conversation read route (consistency only, never the expectation).
// Negative proof (brainstorm D4): a widened grant written as the schema owner turns the comparison
// red for exactly the holders of that role. "Not received" is proven with a barrier, never a
// sleep: per tenant and per instance, a conversation.updated of a sentinel conversation and a
// status change of a sentinel account, waited for on that instance's sentinel owner socket (one
// tenant's events are handled in order per fan-out), then a marker the server emits straight to
// each checked socket's session, waited for on that socket (frames of one socket arrive in order).
// REALTIME_MATRIX_OUT=<file> writes the ledger {event, who, conv, expected, actual} (fixture keys
// and counts only, never text). The sweep is effectively off (sweepMs 3 600 000).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { REALTIME_EVENTS } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT,
  CHAT_EVENT_VERSION,
  CONVERSATION_SLA_OVERDUE_EVENT,
  CONVERSATION_UPDATED_EVENT,
  CUSTOMER_ASSIGNEES_CHANGED_EVENT,
  MESSAGE_RECEIVED_EVENT,
  MESSAGE_STATUS_CHANGED_EVENT,
  NOTE_CREATED_EVENT,
  NOTE_DELETED_EVENT,
  NOTIFICATIONS_CHANGED_EVENT,
} from '../../src/modules/chat/chat-events.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase } from '../../src/platform/db/index.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  asSeenBy,
  type BuiltConv,
  CHAT_COLUMNS,
  type ChatLoc,
  chatReadable,
  type DocMatrix,
  reachesBranch,
  statusVisible,
  type TenantKey,
} from '../support/chat-access.js';
import {
  buildChatWorld,
  type ChatActorRef,
  type ChatFixture,
  type ChatWorld,
  freshCopy,
} from '../support/chat-world.js';
import { send } from '../support/http.js';
import {
  addChannelAccount,
  addConversation,
  parsePermissionsDoc,
  type TenantWorld,
} from '../support/permission-world.js';
import {
  bindRealtimeHost,
  connectSocket,
  type RealtimeHarness,
  type Socket,
  startRealtime,
} from '../support/realtime-client.js';
import { expectedCopies } from '../support/recipient-expectations.js';
import { config, openSession, type SignedIn } from '../support/session-http.js';

const matrix = parsePermissionsDoc();
const OFF = { sweepMs: 3_600_000 };
/** How long a barrier step may take before the test fails (real IO under load). */
const BARRIER_MS = 10_000;
const HEALTH = REALTIME_EVENTS.channelHealthChanged;
const STATUS = REALTIME_EVENTS.channelStatusChanged;
const ASSIGNEES = REALTIME_EVENTS.conversationAssigneesChanged;
const REVOKED = REALTIME_EVENTS.conversationAccessRevoked;
const BELL = REALTIME_EVENTS.notificationsChanged;
const redis = new Redis(redisOptions(config.redis));
let one: RealtimeHarness;
let two: RealtimeHarness;
let cw: ChatWorld;
const ledger: Cell[] = [];

// ---- actors, sockets ---------------------------------------------------------------------------
/** A fixture user with its tenant (the model's `tenant` argument). */
interface Who extends ChatActorRef {
  readonly tenant: TenantKey;
}
type Got = { event: string; payload: Record<string, unknown> };
interface Conn {
  readonly who: Who;
  readonly socket: Socket;
  readonly h: RealtimeHarness;
  readonly tenantId: string;
  readonly sid: string;
  readonly got: Got[];
}
interface Sentinel {
  readonly conn: Conn;
  readonly conversationId: string;
  readonly accountId: string;
}
/** A world made ready for sockets: actors with a session, sentinel records per tenant. */
interface Stage {
  readonly cw: ChatWorld;
  readonly whos: readonly Who[];
  readonly sessions: ReadonlyMap<string, SignedIn>;
  readonly sentinel: Readonly<
    Record<TenantKey, { session: SignedIn; conversationId: string; accountId: string }>
  >;
}
/** The sockets of one test (realtime-client closes every socket after each test). */
interface Env {
  readonly stage: Stage;
  readonly conns: readonly Conn[];
  readonly sentinels: readonly Sentinel[];
}

const tenantOf = (w: ChatWorld, key: TenantKey): TenantWorld => (key === 'a' ? w.a : w.b);
const otherTenant = (key: TenantKey): TenantKey => (key === 'a' ? 'b' : 'a');

async function stageOf(w: ChatWorld): Promise<Stage> {
  const whos: Who[] = [
    ...w.actors.map((x): Who => ({ ...x, tenant: 'a' })),
    // An owner of tenant B (chain-wide owner, the sender of B's fixture messages).
    {
      key: 'ownerB',
      assignments: [{ loc: 'chain', role: 'owner' }],
      userId: w.senders.b,
      tenant: 'b',
    },
  ];
  const sessions = new Map<string, SignedIn>();
  for (const x of whos) {
    sessions.set(x.key, await openSession(tenantOf(w, x.tenant).tenantId, x.userId));
  }
  const ownerA = w.actors.find((x) => x.key === 'owner')!.userId;
  const sentinelOf = async (key: TenantKey, ownerId: string) => {
    const t = tenantOf(w, key);
    // Fresh records on fresh branches: only chain-wide scopes reach them; never a matrix target.
    return {
      session: await openSession(t.tenantId, ownerId),
      conversationId: await addConversation(t),
      accountId: await addChannelAccount(t),
    };
  };
  return {
    cw: w,
    whos,
    sessions,
    sentinel: { a: await sentinelOf('a', ownerA), b: await sentinelOf('b', w.senders.b) },
  };
}

async function open(h: RealtimeHarness, t: TenantWorld, who: Who, s: SignedIn): Promise<Conn> {
  const socket = await connectSocket(h.port, t.host, s.token);
  const got: Got[] = [];
  socket.onAny((event: string, payload: Record<string, unknown>) => got.push({ event, payload }));
  return { who, socket, h, tenantId: t.tenantId, sid: s.sid, got };
}

/** One socket per actor, alternating instances; a sentinel owner socket per tenant and instance. */
async function connectAll(st: Stage): Promise<Env> {
  const instances = [one, two];
  const conns: Conn[] = [];
  for (const [i, who] of st.whos.entries()) {
    const t = tenantOf(st.cw, who.tenant);
    conns.push(await open(instances[i % 2]!, t, who, st.sessions.get(who.key)!));
  }
  const sentinels: Sentinel[] = [];
  for (const h of instances) {
    for (const key of ['a', 'b'] as const) {
      const s = st.sentinel[key];
      const t = tenantOf(st.cw, key);
      const owner: Who = {
        key: `sentinel-${key}`,
        assignments: [{ loc: 'chain', role: 'owner' }],
        userId: s.session.userId,
        tenant: key,
      };
      const conn = await open(h, t, owner, s.session);
      sentinels.push({ conn, conversationId: s.conversationId, accountId: s.accountId });
    }
  }
  return { stage: st, conns, sentinels };
}

const reset = (env: Env) => {
  for (const c of [...env.conns, ...env.sentinels.map((s) => s.conn)]) c.got.length = 0;
};
const chatCopies = (conn: Conn, event: string, conversationId: string) =>
  conn.got.filter((g) => g.event === event && g.payload.conversationId === conversationId).length;
const channelCopies = (conn: Conn, event: string, accountId: string) =>
  conn.got.filter((g) => g.event === event && g.payload.channelAccountId === accountId).length;
const resyncs = (conn: Conn) => conn.got.filter((g) => g.event === REALTIME_EVENTS.resync).length;
async function until(check: () => boolean): Promise<void> {
  await vi.waitFor(
    () => {
      if (!check()) throw new Error('barrier not reached yet');
    },
    { timeout: BARRIER_MS, interval: 5 },
  );
}

// ---- events ------------------------------------------------------------------------------------
let tick = 0;
const instant = () => new Date(Date.UTC(2030, 0, 1, 0, 0, 0, ++tick)).toISOString();
const receivedData = (conversationId: string) => ({
  conversationId,
  messageId: uuidv7(),
  sentAt: instant(),
  direction: 'inbound',
  origin: 'customer',
  contentKind: 'text',
});
const statusData = (conversationId: string) => ({
  conversationId,
  messageId: uuidv7(),
  sentAt: instant(),
  status: 'sent',
  error: null,
});
const updatedData = (conversationId: string) => ({
  conversationId,
  status: 'open',
  lastMessageAt: instant(),
});
// S3-07c: note events reach who reads the conversation, like the message events.
const noteCreatedData = (conversationId: string) => ({
  conversationId,
  noteId: uuidv7(),
  authorUserId: uuidv7(),
  mentionedUserIds: [],
});
const noteDeletedData = (conversationId: string) => ({ conversationId, noteId: uuidv7() });
// S3-16c: conversation.sla_overdue { conversationId, awaitingReplySince } (chat-fanout.test.ts).
const slaData = (conversationId: string) => ({ conversationId, awaitingReplySince: instant() });
const changedData = (channelAccountId: string) => ({
  channelAccountId,
  state: 'connected',
  reason: null,
  at: instant(),
});
/** The chat events: outbox type = socket event name (chat-fanout.ts), and its data. */
const CHAT_EVENTS = [
  [MESSAGE_RECEIVED_EVENT, receivedData],
  [MESSAGE_STATUS_CHANGED_EVENT, statusData],
  [CONVERSATION_UPDATED_EVENT, updatedData],
  [NOTE_CREATED_EVENT, noteCreatedData],
  [NOTE_DELETED_EVENT, noteDeletedData],
  [CONVERSATION_SLA_OVERDUE_EVENT, slaData],
] as const;

/** Publishes like relay.ts: `{eventId, tenantId, type, version, data}` on `t:<tenant>:<type>`. */
async function publish(tenantId: string, type: string, data: unknown): Promise<void> {
  const message = { eventId: uuidv7(), tenantId, type, version: CHAT_EVENT_VERSION, data };
  await redis.publish(eventChannel(tenantId, type), JSON.stringify(message));
}

/** Everything published before it has been handled for every socket of `env` (see the header). */
async function settle(env: Env): Promise<void> {
  for (const s of env.sentinels) {
    const updated = updatedData(s.conversationId);
    await publish(s.conn.tenantId, CONVERSATION_UPDATED_EVENT, updated);
    const before = channelCopies(s.conn, HEALTH, s.accountId);
    await publish(s.conn.tenantId, CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT, changedData(s.accountId));
    await until(() =>
      s.conn.got.some(
        (g) =>
          g.event === CONVERSATION_UPDATED_EVENT &&
          g.payload.lastMessageAt === updated.lastMessageAt,
      ),
    );
    await until(() => channelCopies(s.conn, HEALTH, s.accountId) > before);
  }
  for (const conn of env.conns) {
    if (!conn.socket.connected) throw new Error(`socket of ${conn.who.key} disconnected`);
    const before = resyncs(conn);
    conn.h.server.emitToSessions(conn.tenantId, [conn.sid], REALTIME_EVENTS.resync, {});
    await until(() => resyncs(conn) > before);
  }
}

// ---- comparison --------------------------------------------------------------------------------
interface Cell {
  readonly event: string;
  readonly who: string;
  readonly conv: string;
  readonly expected: number;
  readonly actual: number;
}
const deviations = (cells: readonly Cell[]) =>
  cells
    .filter((c) => c.expected !== c.actual)
    .map((c) => `${c.event} ${c.who} ${c.conv}: expected ${c.expected}, got ${c.actual}`);

/** The shared table's expectation for `who` on `conv` as built (`model`: permissions.md §2 or a
 * copy with a revoked cell). */
const tableCopies = (
  model: DocMatrix,
  event: string,
  who: Who,
  conv: BuiltConv,
  extra: { readonly before?: BuiltConv; readonly listed?: boolean } = {},
) =>
  expectedCopies(model, {
    channel: 'realtime',
    event,
    tenant: who.tenant,
    actor: who,
    conv: asSeenBy(conv, who.key),
    ...(extra.before === undefined ? {} : { before: asSeenBy(extra.before, who.key) }),
    ...(extra.listed === undefined ? {} : { listed: extra.listed }),
  });

/** Every fixture conversation x every chat event, published on its own tenant's channel; per
 * socket, the copies received against the shared table (chatReadable with `model`). */
async function chatCells(env: Env, record: boolean, model: DocMatrix = matrix): Promise<Cell[]> {
  const w = env.stage.cw;
  reset(env);
  for (const conv of w.convs) {
    const tenantId = tenantOf(w, conv.tenant).tenantId;
    for (const [type, make] of CHAT_EVENTS) await publish(tenantId, type, make(conv.id));
  }
  await settle(env);
  const cells: Cell[] = [];
  for (const conn of env.conns) {
    for (const conv of w.convs) {
      for (const [type] of CHAT_EVENTS) {
        cells.push({
          event: type,
          who: conn.who.key,
          conv: conv.key,
          expected: tableCopies(model, type, conn.who, conv),
          actual: chatCopies(conn, type, conv.id),
        });
      }
    }
  }
  if (record) ledger.push(...cells);
  return cells;
}

/** The fixture accounts with their tenant and branch. */
const accountsOf = (w: ChatWorld) =>
  [
    { key: 'a-q1', tenant: 'a', loc: 'q1', id: w.accounts.a.q1 },
    { key: 'a-q3', tenant: 'a', loc: 'q3', id: w.accounts.a.q3 },
    { key: 'b-q1', tenant: 'b', loc: 'q1', id: w.accounts.b.q1 },
  ] as const satisfies readonly { key: string; tenant: TenantKey; loc: ChatLoc; id: string }[];

// ---- fixture changes (as the schema owner, like the negative proof) ----------------------------
/** The customer's assignee rows replaced by `rows` (the state AFTER a change). */
const setAssignees = (
  tenantId: string,
  customerId: string,
  rows: readonly (readonly [string, 'sale' | 'technician'])[],
) =>
  asOwnerTenant(tenantId, async (client) => {
    await client.query('DELETE FROM customer_assignees WHERE tenant_id = $1 AND customer_id = $2', [
      tenantId,
      customerId,
    ]);
    for (const [userId, kind] of rows) {
      await client.query(
        'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
        [tenantId, customerId, userId, kind],
      );
    }
  });
/** permissions.md §2 with the `column` cell of `permission` removed (what a revoked grant gives). */
const withoutCell = (permission: string, column: (typeof CHAT_COLUMNS)[number]): DocMatrix => {
  const copy: DocMatrix = Object.fromEntries(Object.entries(matrix).map(([k, v]) => [k, [...v]]));
  copy[permission]![CHAT_COLUMNS.indexOf(column)] = undefined;
  return copy;
};
/** Deletes the grant of a system role of tenant A (the RBAC revision triggers make the next
 * permission read see it); returns the step that puts it back with its scope. */
async function dropGrant(w: ChatWorld, role: 'sale' | 'technician', permission: string) {
  const roleId = w.a.roleIds[role];
  const scope = await asOwnerTenant(w.a.tenantId, async (client) => {
    const res = await client.query<{ scope: string }>(
      'DELETE FROM role_permissions WHERE tenant_id = $1 AND role_id = $2 AND permission_key = $3 RETURNING scope',
      [w.a.tenantId, roleId, permission],
    );
    if (res.rowCount !== 1) throw new Error(`FIXTURE_GRANT_MISSING ${role} ${permission}`);
    return res.rows[0]!.scope;
  });
  return () =>
    asOwnerTenant(w.a.tenantId, (client) =>
      client.query(
        'INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES ($1, $2, $3, $4)',
        [w.a.tenantId, roleId, permission, scope],
      ),
    );
}

beforeAll(async () => {
  cw = await buildChatWorld(bindRealtimeHost, matrix);
  one = await startRealtime({ realtime: OFF });
  two = await startRealtime({ realtime: OFF });
}, 180_000);
afterAll(async () => {
  const file = process.env.REALTIME_MATRIX_OUT;
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(ledger, null, 1));
  }
  await one?.app.close();
  await two?.app.close();
  redis.disconnect();
  await closeDatabase();
});

let stage: Stage | undefined;
const stageReady = async (): Promise<Stage> => (stage ??= await stageOf(cw));

describe('realtime recipients = the model (chatReadable, reachesBranch, statusVisible)', () => {
  it('chat events: socket x fixture conversation x event gets chatReadable ? 1 : 0', async () => {
    const env = await connectAll(await stageReady());
    const cells = await chatCells(env, true);
    expect(deviations(cells)).toEqual([]);
    // Not vacuous: every socket is on one of two instances, both outcomes occur, and the anchors
    // of permissions.md §2 / §7.1 hold in the model.
    expect(env.conns.some((c) => c.h === one) && env.conns.some((c) => c.h === two)).toBe(true);
    expect(cells.some((c) => c.expected === 1)).toBe(true);
    expect(cells.some((c) => c.expected === 0)).toBe(true);
    const want = (who: string, conv: string) =>
      cells.find((c) => c.who === who && c.conv === conv)?.expected;
    expect(want('owner', 'q3-queue')).toBe(1);
    expect(want('owner', 'b-q1')).toBe(0); // another tenant
    expect(want('saleQ1', 'q1-queue')).toBe(1); // chat.queue branch of q1
    expect(want('saleQ1', 'q1-tech')).toBe(1); // a technician alone keeps it in the queue
    expect(want('saleQ1', 'q1-other')).toBe(0); // assigned to another sale
    expect(want('saleQ1', 'q1-group')).toBe(0); // a group is never in the queue
    expect(want('saleQ1', 'q3-queue')).toBe(0); // another branch's queue
    expect(want('saleNoQueue', 'q1-queue')).toBe(0); // no chat.queue
    expect(want('saleNoQueue', 'q1-mine-saleNoQueue')).toBe(1);
    expect(want('viewOnly', 'q1-other')).toBe(1); // chat.view branch of q1
    expect(want('viewOnly', 'q1-group')).toBe(1);
    expect(want('viewOnly', 'q3-queue')).toBe(0);
    expect(want('technician', 'q1-tech')).toBe(1);
    expect(want('technician', 'q1-queue')).toBe(0);
    expect(want('ownerB', 'b-q1')).toBe(1);
    expect(want('ownerB', 'q1-queue')).toBe(0);
  }, 180_000);

  // S3-06c: customer.assignees_changed reaches as conversation.assignees_changed exactly who reads
  // the thread, never anyone else; with nobody removed and the queue unchanged, no access_revoked.
  // A group has no customer: an event naming one (with an unknown customer) reaches nobody.
  it('assignee changes: conversation.assignees_changed = chatReadable, no access_revoked', async () => {
    const env = await connectAll(await stageReady());
    const w = env.stage.cw;
    reset(env);
    for (const conv of w.convs) {
      const tenantId = tenantOf(w, conv.tenant).tenantId;
      await publish(tenantId, CUSTOMER_ASSIGNEES_CHANGED_EVENT, {
        customerId: conv.customerId ?? uuidv7(),
        conversationId: conv.id,
        addedUserIds: [],
        removedUserIds: [],
        queueBefore: false,
        queueAfter: false,
      });
    }
    await settle(env);
    const cells: Cell[] = [];
    for (const conn of env.conns) {
      for (const conv of w.convs) {
        // Nobody removed and the queue unchanged: the state before is the state after.
        for (const [event, expected] of [
          [ASSIGNEES, tableCopies(matrix, ASSIGNEES, conn.who, conv)],
          [REVOKED, tableCopies(matrix, REVOKED, conn.who, conv, { before: conv })],
        ] as const) {
          const actual = chatCopies(conn, event, conv.id);
          cells.push({ event, who: conn.who.key, conv: conv.key, expected, actual });
        }
      }
    }
    ledger.push(...cells);
    expect(deviations(cells)).toEqual([]);
    expect(cells.some((c) => c.expected === 1)).toBe(true);
    const want = (who: string, conv: string) =>
      cells.find((c) => c.who === who && c.conv === conv)?.expected;
    expect(want('saleQ1', 'q1-queue')).toBe(1);
    expect(want('saleQ1', 'q1-other')).toBe(0);
    expect(want('owner', 'q1-group')).toBe(0);
    expect(want('ownerB', 'q1-queue')).toBe(0);
  }, 180_000);

  // S3-20e (c): a REAL assignee change on fixture copies (rows rewritten as the schema owner, the
  // event published like the relay with flags that match the change); the shared table gets the
  // state before and after: access_revoked = read before AND not read after.
  it('a real assignee change: access_revoked = read before and not after; changed = readable', async () => {
    const env = await connectAll(await stageReady());
    const w = env.stage.cw;
    const fixture = (key: string): ChatFixture => w.convs.find((c) => c.key === key)!;
    const otherSale = fixture('q1-other').assignees.find((x) => x.kind === 'sale')!.userId;
    const noQueue = w.actors.find((x) => x.key === 'saleNoQueue')!.userId;
    // (1) A queue thread of Q.1 gets a Sale (otherSale, not an actor): it leaves the queue.
    const taken = await freshCopy(w, fixture('q1-queue'));
    await setAssignees(w.a.tenantId, taken.customerId!, [[otherSale, 'sale']]);
    // (2) saleNoQueue's own thread loses its Sale: it enters the queue of Q.1.
    const released = await freshCopy(w, fixture('q1-mine-saleNoQueue'));
    await setAssignees(w.a.tenantId, released.customerId!, []);
    const changes = [
      {
        label: 'q1-queue:taken',
        before: taken,
        after: { ...taken, sale: 'otherSale' },
        flags: {
          addedUserIds: [otherSale],
          removedUserIds: [],
          queueBefore: true,
          queueAfter: false,
        },
      },
      {
        label: 'q1-mine-saleNoQueue:released',
        before: released,
        after: { ...released, sale: null },
        flags: {
          addedUserIds: [],
          removedUserIds: [noQueue],
          queueBefore: false,
          queueAfter: true,
        },
      },
    ] as const;
    reset(env);
    for (const c of changes) {
      await publish(w.a.tenantId, CUSTOMER_ASSIGNEES_CHANGED_EVENT, {
        customerId: c.before.customerId,
        conversationId: c.before.id,
        ...c.flags,
      });
    }
    await settle(env);
    const cells: Cell[] = [];
    for (const conn of env.conns) {
      for (const c of changes) {
        for (const [event, expected] of [
          [ASSIGNEES, tableCopies(matrix, ASSIGNEES, conn.who, c.after)],
          [REVOKED, tableCopies(matrix, REVOKED, conn.who, c.after, { before: c.before })],
        ] as const) {
          const actual = chatCopies(conn, event, c.before.id);
          cells.push({ event, who: conn.who.key, conv: c.label, expected, actual });
        }
      }
    }
    ledger.push(...cells);
    expect(deviations(cells)).toEqual([]);
    const want = (who: string, conv: string, event: string) =>
      cells.find((c) => c.who === who && c.conv === conv && c.event === event)?.expected;
    expect(want('saleQ1', 'q1-queue:taken', REVOKED)).toBe(1); // saw it through chat.queue only
    expect(want('saleQ1', 'q1-queue:taken', ASSIGNEES)).toBe(0);
    expect(want('viewOnly', 'q1-queue:taken', REVOKED)).toBe(0); // chat.view branch still reads
    expect(want('viewOnly', 'q1-queue:taken', ASSIGNEES)).toBe(1);
    expect(want('manager', 'q1-queue:taken', REVOKED)).toBe(0);
    expect(want('saleNoQueue', 'q1-mine-saleNoQueue:released', REVOKED)).toBe(1); // removed
    expect(want('saleQ1', 'q1-mine-saleNoQueue:released', ASSIGNEES)).toBe(1); // now in its queue
    expect(want('saleQ1', 'q1-mine-saleNoQueue:released', REVOKED)).toBe(0);
    expect(want('ownerB', 'q1-queue:taken', REVOKED)).toBe(0);
  }, 180_000);

  // S3-20e (d): notifications.changed reaches exactly the listed users of the channel's tenant,
  // whatever they read; a listed user of the other tenant gets nothing.
  it('notifications.changed: exactly the listed users of the tenant', async () => {
    const env = await connectAll(await stageReady());
    const w = env.stage.cw;
    const idOf = (key: string) => env.stage.whos.find((x) => x.key === key)!.userId;
    const lists = [
      { tenant: 'a', userIds: [idOf('saleQ1'), idOf('viewOnly'), idOf('ownerB')] },
      { tenant: 'b', userIds: [idOf('ownerB'), idOf('owner')] },
    ] as const satisfies readonly { tenant: TenantKey; userIds: readonly string[] }[];
    reset(env);
    for (const l of lists) {
      await publish(tenantOf(w, l.tenant).tenantId, NOTIFICATIONS_CHANGED_EVENT, {
        userIds: [...l.userIds],
      });
    }
    await settle(env);
    // The rule reads no conversation: any fixture conversation fills the model's argument.
    const anyConv = w.convs[0]!;
    const cells: Cell[] = env.conns.map((conn) => ({
      event: BELL,
      who: conn.who.key,
      conv: 'bell',
      expected: lists.reduce<number>(
        (sum, l) =>
          sum +
          tableCopies(matrix, BELL, conn.who, anyConv, {
            listed: l.tenant === conn.who.tenant && l.userIds.includes(conn.who.userId),
          }),
        0,
      ),
      actual: conn.got.filter((g) => g.event === BELL).length,
    }));
    ledger.push(...cells);
    expect(deviations(cells)).toEqual([]);
    const want = (who: string) => cells.find((c) => c.who === who)?.expected;
    expect([
      want('saleQ1'),
      want('viewOnly'),
      want('ownerB'),
      want('owner'),
      want('manager'),
    ]).toEqual([1, 1, 1, 0, 0]);
  }, 120_000);

  // S3-20e (e), US-PUSH-03 ("ca vừa bị thu hồi"): the Sale role loses chat.queue between two
  // publications of the same events; the second follows the table recomputed without that cell.
  it('just revoked: Sale chat.queue removed between two publications', async () => {
    const env = await connectAll(await stageReady());
    expect(deviations(await chatCells(env, false))).toEqual([]);
    const lowered = withoutCell('chat.queue', 'sale');
    const restore = await dropGrant(cw, 'sale', 'chat.queue');
    try {
      const after = await chatCells(env, false, lowered);
      expect(deviations(after)).toEqual([]);
      const now = (who: string, conv: string) =>
        after.find((c) => c.who === who && c.conv === conv && c.event === MESSAGE_RECEIVED_EVENT)
          ?.expected;
      expect(now('saleQ1', 'q1-queue')).toBe(0); // was 1 through chat.queue
      expect(now('saleQ1', 'q1-tech')).toBe(0);
      expect(now('sale', 'q3-queue')).toBe(0);
      expect(now('saleQ1', 'q1-mine-saleQ1')).toBe(1); // `assigned` stays
      expect(now('viewOnly', 'q1-queue')).toBe(1); // chat.view branch, not the Sale role
    } finally {
      await restore();
    }
    expect(deviations(await chatCells(env, false))).toEqual([]);
  }, 180_000);

  it('channel events: health = channel.view on the branch; status = statusVisible', async () => {
    const env = await connectAll(await stageReady());
    reset(env);
    const accounts = accountsOf(cw);
    for (const acc of accounts) {
      const tenantId = tenantOf(cw, acc.tenant).tenantId;
      await publish(tenantId, CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT, changedData(acc.id));
    }
    await settle(env);
    const cells: Cell[] = [];
    for (const conn of env.conns) {
      const who = conn.who;
      for (const acc of accounts) {
        const same = who.tenant === acc.tenant;
        const health = same && reachesBranch(matrix, who, 'channel.view', acc.loc);
        const status = same && statusVisible(matrix, who, acc.loc);
        cells.push(
          {
            event: HEALTH,
            who: who.key,
            conv: acc.key,
            expected: health ? 1 : 0,
            actual: channelCopies(conn, HEALTH, acc.id),
          },
          {
            event: STATUS,
            who: who.key,
            conv: acc.key,
            expected: status ? 1 : 0,
            actual: channelCopies(conn, STATUS, acc.id),
          },
        );
      }
    }
    ledger.push(...cells);
    expect(deviations(cells)).toEqual([]);
    const want = (who: string, acc: string, event: string) =>
      cells.find((c) => c.who === who && c.conv === acc && c.event === event)?.expected;
    expect(want('owner', 'a-q3', HEALTH)).toBe(1);
    expect(want('manager', 'a-q1', HEALTH)).toBe(1);
    expect(want('manager', 'a-q3', HEALTH)).toBe(0); // branch q1 only
    expect(want('saleQ1', 'a-q1', HEALTH)).toBe(0); // no channel.view
    expect(want('saleQ1', 'a-q1', STATUS)).toBe(1); // chat.view at q1 (assigned)
    expect(want('saleQ1', 'a-q3', STATUS)).toBe(0);
    expect(want('ownerB', 'b-q1', HEALTH)).toBe(1);
    expect(want('owner', 'b-q1', STATUS)).toBe(0); // another tenant
  }, 120_000);

  it('tenants never cross: a record on the other tenant channel reaches nobody', async () => {
    const env = await connectAll(await stageReady());
    reset(env);
    // Every fixture conversation and account on the OTHER tenant's channel: the scope query runs
    // under the channel's tenant (RLS) and finds nothing.
    for (const conv of cw.convs) {
      const tenantId = tenantOf(cw, otherTenant(conv.tenant)).tenantId;
      for (const [type, make] of CHAT_EVENTS) await publish(tenantId, type, make(conv.id));
    }
    for (const acc of accountsOf(cw)) {
      const tenantId = tenantOf(cw, otherTenant(acc.tenant)).tenantId;
      await publish(tenantId, CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT, changedData(acc.id));
    }
    // Positive control on the right channels, after the crossed ones.
    const queue = cw.convs.find((c) => c.key === 'q1-queue')!;
    const foreign = cw.convs.find((c) => c.key === 'b-q1')!;
    await publish(cw.a.tenantId, CONVERSATION_UPDATED_EVENT, updatedData(queue.id));
    await publish(cw.b.tenantId, CONVERSATION_UPDATED_EVENT, updatedData(foreign.id));
    await settle(env);
    const fixtureIds = new Set([...cw.convs.map((c) => c.id), ...accountsOf(cw).map((x) => x.id)]);
    const seen = (conn: Conn) =>
      conn.got
        .filter((g) => g.event !== REALTIME_EVENTS.resync)
        .map((g) => String(g.payload.conversationId ?? g.payload.channelAccountId))
        .filter((id) => fixtureIds.has(id));
    // Per socket: exactly the controls the model lets it read (one copy each), nothing crossed.
    const got = env.conns.map((c) => `${c.who.key} ${seen(c).join(',')}`);
    const want = env.conns.map((c) => {
      const ids = [queue, foreign]
        .filter((x) => chatReadable(matrix, c.who.tenant, c.who, asSeenBy(x, c.who.key)))
        .map((x) => x.id);
      return `${c.who.key} ${ids.join(',')}`;
    });
    expect(got).toEqual(want);
    const byKey = (key: string) => env.conns.find((c) => c.who.key === key)!;
    expect(seen(byKey('owner'))).toEqual([queue.id]);
    expect(seen(byKey('ownerB'))).toEqual([foreign.id]);
  }, 120_000);
});

describe('secondary consistency: the model agrees with the conversation read route', () => {
  /** GET /conversations/:id for `who` on its tenant's host: 200 is "visible" (consistency only). */
  async function visibleByApi(w: ChatWorld, who: Who, s: SignedIn, conversationId: string) {
    const t = tenantOf(w, who.tenant);
    const lines: [string, string][] = [['authorization', `Bearer ${s.token}`]];
    const path = `/conversations/${conversationId}`;
    const reply = await send(one.port, 'GET', `${t.host}:${one.port}`, path, { lines });
    expect([200, 403, 404]).toContain(reply.status);
    return reply.status === 200;
  }

  it('GET /conversations/:id answers 200 exactly where chatReadable is true', async () => {
    const s = await stageReady();
    const bad: string[] = [];
    for (const who of s.whos) {
      for (const conv of cw.convs) {
        const model = chatReadable(matrix, who.tenant, who, asSeenBy(conv, who.key));
        const api = await visibleByApi(cw, who, s.sessions.get(who.key)!, conv.id);
        if (api !== model) bad.push(`${who.key} ${conv.key}: model ${model}, api ${api}`);
      }
    }
    expect(bad).toEqual([]);
  }, 120_000);
});

describe('negative proof: a widened grant is reported for exactly its role holders', () => {
  /** permissions.md §2 with one cell changed (what a careless seed or migration would write). */
  const widened = (
    permission: string,
    column: (typeof CHAT_COLUMNS)[number],
    scope: 'branch' | 'all',
  ) => {
    const copy: DocMatrix = Object.fromEntries(Object.entries(matrix).map(([k, v]) => [k, [...v]]));
    copy[permission]![CHAT_COLUMNS.indexOf(column)] = scope;
    return copy;
  };
  /** "who conv" where the widened table reaches and the documents' table does not. */
  const newlyReached = (s: Stage, wide: DocMatrix) =>
    s.whos
      .flatMap((who) =>
        s.cw.convs
          .filter(
            (c) =>
              chatReadable(wide, who.tenant, who, asSeenBy(c, who.key)) &&
              !chatReadable(matrix, who.tenant, who, asSeenBy(c, who.key)),
          )
          .map((c) => `${who.key} ${c.key}`),
      )
      .sort();
  /** The distinct "who conv" of the deviations; each must deviate on every chat event. */
  const pairsOf = (cells: readonly Cell[]) => {
    const bad = cells.filter((c) => c.expected !== c.actual);
    const pairs = [...new Set(bad.map((c) => `${c.who} ${c.conv}`))].sort();
    for (const p of pairs) {
      expect(bad.filter((c) => `${c.who} ${c.conv}` === p)).toHaveLength(CHAT_EVENTS.length);
    }
    return pairs;
  };
  const setScope = (w: ChatWorld, role: 'technician' | 'sale', permission: string, scope: string) =>
    asOwnerTenant(w.a.tenantId, async (client) => {
      const res = await client.query(
        'UPDATE role_permissions SET scope = $1 WHERE tenant_id = $2 AND role_id = $3 AND permission_key = $4',
        [scope, w.a.tenantId, w.a.roleIds[role], permission],
      );
      if (res.rowCount !== 1) throw new Error(`FIXTURE_GRANT_MISSING ${role} ${permission}`);
    });

  it('technician chat.view -> branch, then Sale chat.queue -> all', async () => {
    const scratch = await stageOf(await buildChatWorld(bindRealtimeHost, matrix));
    const env = await connectAll(scratch);
    // The world as built conforms to the documents...
    expect(deviations(await chatCells(env, false))).toEqual([]);

    // ...until one cell is widened: technician chat.view assigned -> branch.
    await setScope(scratch.cw, 'technician', 'chat.view', 'branch');
    const tech = await chatCells(env, false);
    const techBad = deviations(tech);
    expect(techBad.length).toBeGreaterThan(0);
    expect(techBad.every((l) => l.endsWith('expected 0, got 1'))).toBe(true);
    const techPairs = pairsOf(tech);
    const techHolders = scratch.whos
      .filter((x) => x.assignments.some((a) => a.role === 'technician'))
      .map((x) => x.key);
    expect([...new Set(techPairs.map((p) => p.split(' ')[0]))]).toEqual(techHolders);
    // Only Q.1 conversations the technician is not assigned to (the model keeps `assigned`).
    const q1Keys = new Set(
      scratch.cw.convs.filter((c) => c.tenant === 'a' && c.loc === 'q1').map((c) => c.key),
    );
    expect(techPairs.every((p) => q1Keys.has(p.split(' ')[1]!))).toBe(true);
    expect(techPairs).not.toContain('technician q1-tech');
    expect(techPairs).toContain('technician q1-queue');
    expect(techPairs).toEqual(newlyReached(scratch, widened('chat.view', 'technician', 'branch')));

    // Back to the document: no deviation again.
    await setScope(scratch.cw, 'technician', 'chat.view', 'assigned');
    expect(deviations(await chatCells(env, false))).toEqual([]);

    // Sale chat.queue branch -> all: only Sale holders, only on unassigned user threads.
    await setScope(scratch.cw, 'sale', 'chat.queue', 'all');
    const queue = await chatCells(env, false);
    const queueBad = deviations(queue);
    expect(queueBad.length).toBeGreaterThan(0);
    expect(queueBad.every((l) => l.endsWith('expected 0, got 1'))).toBe(true);
    const queuePairs = pairsOf(queue);
    const saleHolders = new Set(
      scratch.whos.filter((x) => x.assignments.some((a) => a.role === 'sale')).map((x) => x.key),
    );
    expect(queuePairs.every((p) => saleHolders.has(p.split(' ')[0]!))).toBe(true);
    expect(queuePairs).toContain('saleQ1 q3-queue');
    const queueKeys = new Set(
      scratch.cw.convs
        .filter((c) => c.tenant === 'a' && c.thread === 'user' && c.sale === null)
        .map((c) => c.key),
    );
    expect(queuePairs.every((p) => queueKeys.has(p.split(' ')[1]!))).toBe(true);
    expect(queuePairs).toEqual(newlyReached(scratch, widened('chat.queue', 'sale', 'all')));
  }, 300_000);
});
