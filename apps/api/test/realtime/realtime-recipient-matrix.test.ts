// S2-19b (brief §14 gate for S2; permissions.md §2, §7.1, §8 last line; erd.md decision 11;
// US-CH; CLAUDE.md invariants 1, 2, 7): realtime recipients compared with the INDEPENDENT model of
// support/chat-access.ts (documents + fixture assignees), never with production code. Two real
// realtime servers (createApp) on one Valkey over the Compose Postgres, the S2-19a chat world
// (support/chat-world.ts) and one socket per actor (tenant A's actors, `saleQ1`, `saleNoQueue`, `viewOnly` (S3-20a), and
// an owner of tenant B), alternating between the two instances. Events are PUBLISHed straight on
// `t:<tenant>:<type>` in the relay's message shape (no relay: not a serial suite; tenants and ids
// are fresh UUID v7). Expected copies per socket:
//   message.received / message.status_changed / conversation.updated  chatReadable ? 1 : 0
//   channel.health_changed  channel.view reaches the account's branch (reachesBranch)
//   channel.status_changed  statusVisible (the rule S2-19a used for the status route, US-CH)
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
  CONVERSATION_UPDATED_EVENT,
  CUSTOMER_ASSIGNEES_CHANGED_EVENT,
  MESSAGE_RECEIVED_EVENT,
  MESSAGE_STATUS_CHANGED_EVENT,
  NOTE_CREATED_EVENT,
  NOTE_DELETED_EVENT,
} from '../../src/modules/chat/chat-events.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase } from '../../src/platform/db/index.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  asSeenBy,
  CHAT_COLUMNS,
  type ChatLoc,
  chatReadable,
  type DocMatrix,
  reachesBranch,
  statusVisible,
  type TenantKey,
} from '../support/chat-access.js';
import { buildChatWorld, type ChatActorRef, type ChatWorld } from '../support/chat-world.js';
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
import { config, openSession, type SignedIn } from '../support/session-http.js';

const matrix = parsePermissionsDoc();
const OFF = { sweepMs: 3_600_000 };
/** How long a barrier step may take before the test fails (real IO under load). */
const BARRIER_MS = 10_000;
const HEALTH = REALTIME_EVENTS.channelHealthChanged;
const STATUS = REALTIME_EVENTS.channelStatusChanged;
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

/** Every fixture conversation x every chat event, published on its own tenant's channel; per
 * socket, the copies received against the model (chatReadable with the documents' table). */
async function chatCells(env: Env, record: boolean): Promise<Cell[]> {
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
      const seenBy = asSeenBy(conv, conn.who.key);
      const readable = chatReadable(matrix, conn.who.tenant, conn.who, seenBy);
      for (const [type] of CHAT_EVENTS) {
        cells.push({
          event: type,
          who: conn.who.key,
          conv: conv.key,
          expected: readable ? 1 : 0,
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
        const readable =
          conv.thread === 'user' &&
          chatReadable(matrix, conn.who.tenant, conn.who, asSeenBy(conv, conn.who.key));
        for (const [event, expected] of [
          ['conversation.assignees_changed', readable ? 1 : 0],
          ['conversation.access_revoked', 0],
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
