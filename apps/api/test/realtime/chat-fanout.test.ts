// Scoped fan-out of chat events (S2-15b; US-INB-07; invariants 1, 2, 7; brainstorm H1, D6-D9) on
// real servers (createApp) over the Compose Postgres and Valkey, with the S1-22 world (two
// provisioned tenants, every system role, a custom role). Events are PUBLISHed straight on
// `t:<tenant>:<type>` in the relay's message shape (no relay: not a serial suite; tenants and ids
// are fresh UUID v7). Who receives an event is never written by hand: it is compared with what
// GET /conversations/:id answers the same user. "Not received" is proven with a barrier, never a
// sleep: a conversation.updated of a sentinel conversation, waited for on the tenant's sentinel
// socket of every instance (a tenant's events are handled in order), then a marker the server
// emits straight to each checked socket's session, waited for on that socket (frames of one socket
// arrive in order). The sweep is effectively off (sweepMs 3 600 000).
import {
  REALTIME_EVENTS,
  realtimeConversationAssigneesChangedSchema,
  realtimeConversationSlaOverdueSchema,
  realtimeConversationUpdatedSchema,
  realtimeMessageReceivedSchema,
  realtimeMessageStatusChangedSchema,
  realtimeNoteCreatedSchema,
  realtimeNoteDeletedSchema,
  roleSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONVERSATION_STATUSES,
  MESSAGE_CONTENT_KINDS,
  MESSAGE_SEND_STATUSES,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  CHAT_EVENT_VERSION,
  CONVERSATION_SLA_OVERDUE_EVENT,
  CONVERSATION_UPDATED_EVENT,
  CUSTOMER_ASSIGNEES_CHANGED_EVENT,
  CUSTOMER_MERGED_EVENT,
  conversationUpdatedEventSchema,
  MESSAGE_RECEIVED_EVENT,
  MESSAGE_STATUS_CHANGED_EVENT,
  messageReceivedEventSchema,
  messageStatusChangedEventSchema,
  NOTE_CREATED_EVENT,
  NOTE_DELETED_EVENT,
  NOTIFICATIONS_CHANGED_EVENT,
} from '../../src/modules/chat/chat-events.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { createChatFanout } from '../../src/modules/realtime/chat-fanout.js';
import { RealtimeLifecycle } from '../../src/modules/realtime/realtime.module.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import {
  addRoleHolder,
  addRoleWithGrants,
  addStaff,
  buildWorld,
  nextPhone,
  revokeAllSessions,
  type TenantWorld,
  type World,
} from '../support/permission-world.js';
import {
  bindRealtimeHost,
  connectSocket,
  type RealtimeHarness,
  type Socket,
  startRealtime,
  waitDisconnect,
} from '../support/realtime-client.js';
import { config, json, openSession, type SignedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const OFF = { sweepMs: 3_600_000 };
const NAME = `Nguyen Thi Lan ${uuidv7().slice(-6)}`;
const PHONE = nextPhone();
const TEXT = `Em muon dat lich ${uuidv7().slice(-6)}`;
const redis = new Redis(redisOptions(config.redis));
let one: RealtimeHarness;
let two: RealtimeHarness;
let world: World;
let a: TenantWorld;
let b: TenantWorld;
let ownerA: SignedIn;
let ownerB: SignedIn;
let saleQ1: SignedIn;
type Conv = { id: string; customerId: string | null; messageId: string };
let c1: Conv; // q1, user thread, the Sale of q1 assigned; a named customer with a phone, a text
let c2: Conv; // q1, user thread, unassigned
let c3: Conv; // q3, user thread, unassigned
let g1: Conv; // q1, group thread
let sentinelA: Conv; // barriers only
let cB: Conv; // tenant B
let sentinelB: Conv;
let accA1 = ''; // tenant A, q1
let accA3 = ''; // tenant A, q3

// ---- sockets ----------------------------------------------------------------------------------
type Got = { event: string; payload: Record<string, unknown> };
interface Conn {
  readonly socket: Socket;
  readonly h: RealtimeHarness;
  readonly tenantId: string;
  readonly sid: string;
  readonly got: Got[];
}
let conns: Conn[] = [];
let sentinels: { conn: Conn; conversationId: string }[] = [];

async function connect(h: RealtimeHarness, t: TenantWorld, who: SignedIn): Promise<Conn> {
  const socket = await connectSocket(h.port, t.host, who.token);
  const got: Got[] = [];
  socket.onAny((event: string, payload: Record<string, unknown>) => got.push({ event, payload }));
  const conn = { socket, h, tenantId: t.tenantId, sid: who.sid, got };
  conns.push(conn);
  return conn;
}
const reset = () => {
  for (const c of conns) c.got.length = 0;
};
const copies = (conn: Conn, event: string, conversationId: string) =>
  conn.got.filter((g) => g.event === event && g.payload.conversationId === conversationId);
const resyncs = (conn: Conn) => conn.got.filter((g) => g.event === REALTIME_EVENTS.resync).length;
async function until(check: () => boolean, ms = 5_000): Promise<void> {
  await vi.waitFor(
    () => {
      if (!check()) throw new Error('not yet');
    },
    { timeout: ms, interval: 5 },
  );
}

// ---- events -----------------------------------------------------------------------------------
let tick = 0;
const published: string[] = []; // every message id and instant published (never to be logged)
const instant = () => {
  const at = new Date(Date.UTC(2030, 0, 1, 0, 0, 0, ++tick)).toISOString();
  published.push(at);
  return at;
};
const messageId = (id = uuidv7()) => {
  published.push(id);
  return id;
};
const receivedData = (conversationId: string, id?: string) => ({
  conversationId,
  messageId: messageId(id),
  sentAt: instant(),
  direction: 'inbound',
  origin: 'customer',
  contentKind: 'text',
});
const statusData = (conversationId: string, id?: string, status = 'sent') => ({
  conversationId,
  messageId: messageId(id),
  sentAt: instant(),
  status,
  error: status === 'failed' ? 'temporary' : null,
});
const updatedData = (conversationId: string) => ({
  conversationId,
  status: 'open',
  lastMessageAt: instant(),
});
const EVENTS = [
  [MESSAGE_RECEIVED_EVENT, receivedData],
  [MESSAGE_STATUS_CHANGED_EVENT, statusData],
  [CONVERSATION_UPDATED_EVENT, updatedData],
] as const;

/** Publishes like relay.ts: `{eventId, tenantId, type, version, data}` on `t:<tenant>:<type>`. */
async function publish(
  channelTenant: string,
  type: string,
  data: unknown,
  opts: { eventId?: string; envelope?: string } = {},
): Promise<void> {
  const message = {
    eventId: opts.eventId ?? uuidv7(),
    tenantId: opts.envelope ?? channelTenant,
    type,
    version: CHAT_EVENT_VERSION,
    data,
  };
  await redis.publish(eventChannel(channelTenant, type), JSON.stringify(message));
}

/** Everything published before it has been handled for `checked` (see the header). */
async function settle(checked: readonly Conn[] = conns): Promise<void> {
  for (const s of sentinels) {
    const data = updatedData(s.conversationId);
    await publish(s.conn.tenantId, CONVERSATION_UPDATED_EVENT, data);
    await until(() => s.conn.got.some((g) => g.payload.lastMessageAt === data.lastMessageAt));
  }
  for (const conn of checked) {
    if (!conn.socket.connected) continue;
    const before = resyncs(conn);
    conn.h.server.emitToSessions(conn.tenantId, [conn.sid], REALTIME_EVENTS.resync, {});
    await until(() => resyncs(conn) > before);
  }
}

// ---- fixtures ---------------------------------------------------------------------------------
async function account(t: TenantWorld, branchId: string, createdBy: string): Promise<string> {
  const made = await withTenant(t.tenantId, (tx) =>
    createChannelAccount(
      tx,
      { tenantId: t.tenantId, branchId, kind: 'zalo_personal', createdBy },
      10,
    ),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return made.id;
}
/** Explicit SQL as spa_app (column grants). A group thread has no customer. */
async function conversation(
  t: TenantWorld,
  branchId: string,
  accountId: string,
  opts: { group?: boolean; name?: string; phone?: string; text?: string } = {},
): Promise<Conv> {
  const [id, msgId] = [uuidv7(), uuidv7()];
  const customerId = opts.group ? null : uuidv7();
  await withTenant(t.tenantId, async (tx) => {
    if (customerId !== null) {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source,
          display_name) VALUES (${customerId}, ${t.tenantId}, ${branchId}, 'zalo',
          ${opts.name ?? null})`);
    }
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${t.tenantId}, ${branchId}, ${accountId}, ${customerId},
        ${opts.group ? 'group' : 'user'}, ${`thr-${uuidv7()}`}, 'new', now(), now())`);
    if (opts.text !== undefined) {
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
          received_at)
        VALUES (${msgId}, ${t.tenantId}, now(), ${id}, ${accountId}, 'inbound', 'customer',
          'webchat', 'text', ${opts.text}, ${`z-${uuidv7()}`}, now())`);
    }
    if (opts.phone !== undefined) {
      await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind,
          value, value_bidx) VALUES (${uuidv7()}, ${t.tenantId}, ${customerId}, 'phone',
          ${opts.phone}, decode(md5(random()::text) || md5(random()::text), 'hex'))`);
    }
  });
  return { id, customerId, messageId: msgId };
}
async function staff(t: TenantWorld, role: 'owner' | 'sale', loc: 'chain' | 'q1') {
  return openSession(t.tenantId, await addStaff(t, [{ loc, role }]));
}
const bearer = (who: SignedIn): [string, string][] => [['authorization', `Bearer ${who.token}`]];
/** GET /conversations/:id for `who` on its tenant's host: 200 is "visible". */
async function visibleByApi(t: TenantWorld, who: SignedIn, conversationId: string) {
  const path = `/conversations/${conversationId}`;
  const reply = await send(one.port, 'GET', `${t.host}:${one.port}`, path, { lines: bearer(who) });
  expect([200, 403, 404]).toContain(reply.status);
  return reply.status === 200;
}

beforeAll(async () => {
  world = await buildWorld(bindRealtimeHost);
  ({ a, b } = world);
  const ownerId = world.actors.find((x) => x.key === 'owner')!.userId;
  ownerA = await openSession(a.tenantId, ownerId);
  ownerB = await staff(b, 'owner', 'chain');
  saleQ1 = await staff(a, 'sale', 'q1');
  const [a1, a3, b1] = [
    await account(a, a.q1, ownerId),
    await account(a, a.q3, ownerId),
    await account(b, b.q1, ownerB.userId),
  ];
  [accA1, accA3] = [a1, a3];
  c1 = await conversation(a, a.q1, a1, { name: NAME, phone: PHONE, text: TEXT });
  c2 = await conversation(a, a.q1, a1);
  c3 = await conversation(a, a.q3, a3);
  g1 = await conversation(a, a.q1, a1, { group: true });
  sentinelA = await conversation(a, a.q3, a3);
  cB = await conversation(b, b.q1, b1);
  sentinelB = await conversation(b, b.q1, b1);
  await asOwnerTenant(a.tenantId, (client) =>
    client.query(
      "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
      [a.tenantId, c1.customerId, saleQ1.userId],
    ),
  );
  one = await startRealtime({ realtime: OFF });
  two = await startRealtime({ realtime: OFF });
});
beforeEach(async () => {
  conns = [];
  sentinels = [];
  for (const h of [one, two]) {
    sentinels.push({ conn: await connect(h, a, ownerA), conversationId: sentinelA.id });
    sentinels.push({ conn: await connect(h, b, ownerB), conversationId: sentinelB.id });
  }
});
afterAll(async () => {
  await one?.app.close();
  await two?.app.close();
  redis.disconnect();
  await closeDatabase();
});

describe('payload schemas', () => {
  it('every DB enum value parses with the client schema, and the outbox shape maps 1:1', () => {
    const id = uuidv7();
    const at = new Date().toISOString();
    for (const contentKind of MESSAGE_CONTENT_KINDS) {
      const data = { ...receivedData(id), contentKind };
      // S3-15a: the outbox adds only `live` (default false), which the fanout never projects.
      const { live, ...client } = messageReceivedEventSchema.parse(data);
      expect(live).toBe(false);
      expect(realtimeMessageReceivedSchema.parse(client)).toEqual(data);
    }
    for (const status of MESSAGE_SEND_STATUSES) {
      const data = { conversationId: id, messageId: id, sentAt: at, status, error: null };
      const parsed = messageStatusChangedEventSchema.parse(data);
      expect(realtimeMessageStatusChangedSchema.parse(parsed)).toEqual(data);
    }
    for (const status of CONVERSATION_STATUSES) {
      const data = { conversationId: id, status, lastMessageAt: at };
      const parsed = conversationUpdatedEventSchema.parse(data);
      expect(realtimeConversationUpdatedSchema.parse(parsed)).toEqual(data);
    }
  });
});

describe('recipients = the API scope', () => {
  it('each event reaches exactly the users GET /conversations/:id answers 200', async () => {
    const actors: { key: string; t: TenantWorld; who: SignedIn }[] = [];
    for (const actor of world.actors) {
      actors.push({ key: actor.key, t: a, who: await openSession(a.tenantId, actor.userId) });
    }
    actors.push({ key: 'saleQ1', t: a, who: saleQ1 }, { key: 'tenantB', t: b, who: ownerB });
    const matrix: { key: string; t: TenantWorld; who: SignedIn; conn: Conn }[] = [];
    for (const x of actors) matrix.push({ ...x, conn: await connect(one, x.t, x.who) });
    const targets = { c1, c2, c3, g1 };
    reset();
    for (const conv of Object.values(targets)) {
      for (const [type, make] of EVENTS) await publish(a.tenantId, type, make(conv.id));
    }
    await settle(matrix.map((m) => m.conn));
    const got: string[] = [];
    const want: string[] = [];
    for (const m of matrix) {
      for (const [key, conv] of Object.entries(targets)) {
        const api = await visibleByApi(m.t, m.who, conv.id);
        for (const [type] of EVENTS) {
          got.push(`${m.key} ${key} ${type} ${copies(m.conn, type, conv.id).length}`);
          want.push(`${m.key} ${key} ${type} ${api ? 1 : 0}`);
        }
      }
    }
    expect(got).toEqual(want);
    // Not vacuous: both outcomes occur, and the anchors of permissions.md §2 hold.
    const row = (key: string, conv: string) => want.find((w) => w.startsWith(`${key} ${conv} `));
    expect(row('owner', 'c3')).toMatch(/ 1$/);
    expect(row('saleQ1', 'c1')).toMatch(/ 1$/); // assigned
    expect(row('saleQ1', 'c2')).toMatch(/ 1$/); // queue of q1, unassigned
    expect(row('saleQ1', 'g1')).toMatch(/ 0$/); // a group is never in the queue
    expect(row('technician', 'c2')).toMatch(/ 0$/);
    expect(row('custom', 'c1')).toMatch(/ 0$/);
    expect(row('tenantB', 'c1')).toMatch(/ 0$/);
  });

  it('a role change applies to the next event; the socket stays connected', async () => {
    const roleId = await addRoleWithGrants(a, [
      { permission: 'chat.view', scope: 'branch' },
      { permission: 'chat.queue', scope: 'branch' },
    ]);
    const who = await openSession(a.tenantId, await addRoleHolder(a, roleId, 'q1'));
    const conn = await connect(one, a, who);
    const regrant = async (grants: { permission: string; scope: string }[]) => {
      const path = `/roles/${roleId}`;
      const host = `${a.host}:${one.port}`;
      const read = await send(one.port, 'GET', host, path, { lines: bearer(ownerA) });
      const { version } = roleSchema.parse(json(read.text));
      const body = JSON.stringify({ version, grants });
      const reply = await send(one.port, 'PATCH', host, path, { body, lines: bearer(ownerA) });
      expect(reply.status).toBe(200);
    };
    /** Whether the user receives a conversation.updated of c2 (q1, unassigned) now. */
    const receives = async () => {
      reset();
      await publish(a.tenantId, CONVERSATION_UPDATED_EVENT, updatedData(c2.id));
      await settle([conn]);
      const received = copies(conn, CONVERSATION_UPDATED_EVENT, c2.id).length;
      expect(received).toBe((await visibleByApi(a, who, c2.id)) ? 1 : 0);
      return received === 1;
    };
    expect(await receives()).toBe(true);
    await regrant([]); // loses chat.view and chat.queue
    expect(await receives()).toBe(false);
    expect(conn.socket.connected).toBe(true);
    await regrant([
      { permission: 'chat.view', scope: 'branch' },
      { permission: 'chat.queue', scope: 'branch' },
    ]);
    expect(await receives()).toBe(true);
    await regrant([{ permission: 'chat.view', scope: 'assigned' }]); // branch → assigned
    expect(await receives()).toBe(false);
    expect(conn.socket.connected).toBe(true);
  });

  it('a session revoked without any event: nothing received, the socket is cut', async () => {
    const who = await staff(a, 'owner', 'chain');
    const conn = await connect(one, a, who);
    await revokeAllSessions(a.tenantId, who.userId); // database only: nothing is published
    reset();
    await publish(a.tenantId, CONVERSATION_UPDATED_EVENT, updatedData(c1.id));
    expect(await waitDisconnect(conn.socket, 2_000)).toBeLessThan(2_000);
    await settle([]);
    expect(conn.got).toEqual([]);
  });

  it('a tenant with no socket here costs no permission read', async () => {
    const tenantC = await createTestTenant('Spa realtime fanout C');
    const permissions = one.app.get(PermissionsService);
    const read = vi.spyOn(permissions, 'effectivePermissions');
    const local = vi.spyOn(one.server, 'localSessions');
    try {
      await publish(tenantC, CONVERSATION_UPDATED_EVENT, updatedData(uuidv7()));
      await until(() => local.mock.calls.some(([t]) => t === tenantC));
      await settle([]);
      expect(read.mock.calls.filter(([t]) => t === tenantC)).toEqual([]);
      expect(read.mock.calls.some(([t]) => t === a.tenantId)).toBe(true); // the spy works
    } finally {
      read.mockRestore();
      local.mockRestore();
    }
  });
});

describe('delivery', () => {
  it('each socket gets one copy: two sockets of a session, one of another session', async () => {
    const first = await staff(a, 'owner', 'chain');
    const second = await openSession(a.tenantId, first.userId);
    const sockets = [
      await connect(one, a, first),
      await connect(one, a, first),
      await connect(one, a, second),
    ];
    reset();
    await publish(a.tenantId, MESSAGE_RECEIVED_EVENT, receivedData(c1.id));
    await settle(sockets);
    for (const s of sockets) expect(copies(s, MESSAGE_RECEIVED_EVENT, c1.id)).toHaveLength(1);
    // Only sessions of the local registry count: two sockets of `first`, none for an unknown id.
    const sids = [first.sid, uuidv7()];
    expect(one.server.emitToSessions(a.tenantId, sids, REALTIME_EVENTS.resync, {})).toBe(2);
  });

  it('two instances on one Valkey: each recipient gets exactly one copy', async () => {
    const [p, q] = [await staff(a, 'owner', 'chain'), await staff(a, 'owner', 'chain')];
    const onOne = await connect(one, a, p);
    const onTwo = await connect(two, a, q);
    reset();
    await publish(a.tenantId, MESSAGE_RECEIVED_EVENT, receivedData(c1.id));
    await settle([onOne, onTwo]);
    expect(copies(onOne, MESSAGE_RECEIVED_EVENT, c1.id)).toHaveLength(1);
    expect(copies(onTwo, MESSAGE_RECEIVED_EVENT, c1.id)).toHaveLength(1);
  });

  it('tenants never cross; a message naming another tenant than its channel: ignored', async () => {
    const [sa, sb] = [sentinels[0]!.conn, sentinels[1]!.conn]; // owners of A and B on instance one
    reset();
    await publish(a.tenantId, CONVERSATION_UPDATED_EVENT, updatedData(c1.id));
    await publish(b.tenantId, CONVERSATION_UPDATED_EVENT, updatedData(cB.id));
    // An envelope naming B on A's channel (EventSubscriber refuses it), B's conversation on A's
    // channel and A's on B's channel (the scope query under the channel's tenant finds nothing).
    await publish(a.tenantId, CONVERSATION_UPDATED_EVENT, updatedData(c2.id), {
      envelope: b.tenantId,
    });
    await publish(a.tenantId, CONVERSATION_UPDATED_EVENT, updatedData(cB.id));
    await publish(b.tenantId, CONVERSATION_UPDATED_EVENT, updatedData(c3.id));
    await settle();
    const seen = (conn: Conn) =>
      conn.got
        .filter((g) => g.event === CONVERSATION_UPDATED_EVENT)
        .map((g) => g.payload.conversationId)
        .filter((id) => id !== sentinelA.id && id !== sentinelB.id);
    expect(seen(sa)).toEqual([c1.id]);
    expect(seen(sb)).toEqual([cB.id]);
    expect(seen(sentinels[2]!.conn)).toEqual([c1.id]); // the same on instance two
    expect(seen(sentinels[3]!.conn)).toEqual([cB.id]);
  });

  it('payloads carry exactly the schema keys: no text, phone, name or customer', async () => {
    const owner = sentinels[0]!.conn;
    reset();
    await publish(a.tenantId, MESSAGE_RECEIVED_EVENT, receivedData(c1.id, c1.messageId));
    const failed = statusData(c1.id, c1.messageId, 'failed');
    await publish(a.tenantId, MESSAGE_STATUS_CHANGED_EVENT, failed);
    await publish(a.tenantId, CONVERSATION_UPDATED_EVENT, updatedData(c1.id));
    await settle([owner]);
    const shapes: [string, { shape: Record<string, unknown> }][] = [
      [MESSAGE_RECEIVED_EVENT, realtimeMessageReceivedSchema],
      [MESSAGE_STATUS_CHANGED_EVENT, realtimeMessageStatusChangedSchema],
      [CONVERSATION_UPDATED_EVENT, realtimeConversationUpdatedSchema],
    ];
    for (const [event, schema] of shapes) {
      const [only] = copies(owner, event, c1.id);
      expect(Object.keys(only!.payload).sort()).toEqual(Object.keys(schema.shape).sort());
    }
    const raw = JSON.stringify(owner.got);
    for (const secret of [NAME, PHONE, PHONE.slice(-9), TEXT, c1.customerId!]) {
      expect(raw).not.toContain(secret);
    }
  });

  // S3-15a (US-PUSH-03, brainstorm §3.1): `live` is for the push producer only; the Socket.IO
  // payload keeps exactly its six keys.
  it('a live message.received reaches the client without the live flag', async () => {
    const owner = sentinels[0]!.conn;
    reset();
    await publish(a.tenantId, MESSAGE_RECEIVED_EVENT, {
      ...receivedData(c1.id, c1.messageId),
      live: true,
    });
    await settle([owner]);
    const [only] = copies(owner, MESSAGE_RECEIVED_EVENT, c1.id);
    expect(Object.keys(only!.payload).sort()).toEqual([
      'contentKind',
      'conversationId',
      'direction',
      'messageId',
      'origin',
      'sentAt',
    ]);
    expect(only!.payload).not.toHaveProperty('live');
  });

  it('a repeated eventId is delivered once; one message keeps its status order', async () => {
    const owner = sentinels[0]!.conn;
    reset();
    const eventId = uuidv7();
    const data = updatedData(c2.id);
    await publish(a.tenantId, CONVERSATION_UPDATED_EVENT, data, { eventId });
    await publish(a.tenantId, CONVERSATION_UPDATED_EVENT, data, { eventId });
    const id = uuidv7();
    await publish(a.tenantId, MESSAGE_STATUS_CHANGED_EVENT, statusData(c2.id, id, 'queued'));
    await publish(a.tenantId, MESSAGE_STATUS_CHANGED_EVENT, statusData(c2.id, id, 'sent'));
    await settle([owner]);
    expect(copies(owner, CONVERSATION_UPDATED_EVENT, c2.id)).toHaveLength(1);
    const order = copies(owner, MESSAGE_STATUS_CHANGED_EVENT, c2.id).map((g) => g.payload.status);
    expect(order).toEqual(['queued', 'sent']);
  });

  it('logs no payload value', () => {
    expect(published.length).toBeGreaterThan(0);
    for (const h of [one, two]) {
      const raw = h.logs();
      for (const value of [...published, NAME, PHONE, TEXT]) expect(raw).not.toContain(value);
    }
  });
});

// S3-06c: customer.assignees_changed fans out per 1-1 conversation of the customer, to two
// audiences: who sees it NOW (conversation.assignees_changed) and who no longer does but saw it
// before, as a removed assignee or through the queue it left (conversation.access_revoked).
describe('customer.assignees_changed', () => {
  const CHANGED = 'conversation.assignees_changed';
  const REVOKED = 'conversation.access_revoked';
  let saleB1: SignedIn; // Sale of q1 (chat.queue q1, chat.view assigned)
  let saleB2: SignedIn; // another Sale of q1
  let manager: SignedIn; // Manager of q1 (chat.view branch)
  let technician: SignedIn; // Technician of q1 (chat.view assigned, no queue)
  let saleQ3: SignedIn; // Sale of q3: another branch's queue
  beforeAll(async () => {
    const actor = (key: string) => world.actors.find((x) => x.key === key)!.userId;
    saleB1 = await staff(a, 'sale', 'q1');
    saleB2 = await staff(a, 'sale', 'q1');
    manager = await openSession(a.tenantId, actor('manager'));
    technician = await openSession(a.tenantId, actor('technician'));
    saleQ3 = await openSession(a.tenantId, actor('sale'));
  });
  /** Assignee rows as the schema owner (fixture): the state AFTER the change. */
  const setAssignees = (customerId: string, rows: [SignedIn, string][]) =>
    asOwnerTenant(a.tenantId, async (client) => {
      await client.query(
        'DELETE FROM customer_assignees WHERE tenant_id = $1 AND customer_id = $2',
        [a.tenantId, customerId],
      );
      for (const [who, kind] of rows) {
        await client.query(
          'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
          [a.tenantId, customerId, who.userId, kind],
        );
      }
    });
  const changeData = (conv: Conv, over: Record<string, unknown>) => ({
    customerId: conv.customerId,
    conversationId: conv.id,
    addedUserIds: [],
    removedUserIds: [],
    queueBefore: false,
    queueAfter: false,
    ...over,
  });
  async function sockets() {
    return {
      b1: await connect(one, a, saleB1),
      b2: await connect(two, a, saleB2),
      mgr: await connect(one, a, manager),
      tech: await connect(two, a, technician),
      q3: await connect(one, a, saleQ3),
    };
  }
  const counts = (conn: Conn, id: string) =>
    `${copies(conn, CHANGED, id).length}/${copies(conn, REVOKED, id).length}`;

  it('first reply into the queue: viewers get changed, the other Sales of the queue revoked', async () => {
    const q = await conversation(a, a.q1, accA1);
    await setAssignees(q.customerId!, [[saleB1, 'sale']]);
    const s = await sockets();
    reset();
    const data = changeData(q, { addedUserIds: [saleB1.userId], queueBefore: true });
    await publish(a.tenantId, CUSTOMER_ASSIGNEES_CHANGED_EVENT, data);
    await settle();
    expect({
      b1: counts(s.b1, q.id),
      mgr: counts(s.mgr, q.id),
      b2: counts(s.b2, q.id),
      tech: counts(s.tech, q.id),
      q3: counts(s.q3, q.id),
      ownerA: counts(sentinels[0]!.conn, q.id),
      ownerB: counts(sentinels[1]!.conn, q.id),
    }).toEqual({
      b1: '1/0',
      mgr: '1/0',
      b2: '0/1',
      tech: '0/0',
      q3: '0/0',
      ownerA: '1/0',
      ownerB: '0/0',
    });
    // Changed = exactly what the API answers each of them now.
    for (const [who, conn] of [
      [saleB1, s.b1],
      [saleB2, s.b2],
      [manager, s.mgr],
      [technician, s.tech],
      [saleQ3, s.q3],
    ] as const) {
      expect(copies(conn, CHANGED, q.id).length).toBe((await visibleByApi(a, who, q.id)) ? 1 : 0);
    }
  });

  it('removing the last Sale: the removed one without queue reach is revoked, the queue gets changed', async () => {
    const q = await conversation(a, a.q1, accA1);
    await setAssignees(q.customerId!, []);
    const s = await sockets();
    reset();
    const data = changeData(q, { removedUserIds: [saleQ3.userId], queueAfter: true });
    await publish(a.tenantId, CUSTOMER_ASSIGNEES_CHANGED_EVENT, data);
    await settle();
    expect({
      q3: counts(s.q3, q.id),
      b1: counts(s.b1, q.id),
      b2: counts(s.b2, q.id),
      mgr: counts(s.mgr, q.id),
      tech: counts(s.tech, q.id),
    }).toEqual({ q3: '0/1', b1: '1/0', b2: '1/0', mgr: '1/0', tech: '0/0' });
  });

  it('a removed assignee who still sees it (branch scope) gets changed, never revoked', async () => {
    const q = await conversation(a, a.q1, accA1);
    await setAssignees(q.customerId!, [[saleB1, 'sale']]);
    const s = await sockets();
    reset();
    await publish(
      a.tenantId,
      CUSTOMER_ASSIGNEES_CHANGED_EVENT,
      changeData(q, { removedUserIds: [manager.userId] }),
    );
    await settle();
    expect({
      mgr: counts(s.mgr, q.id),
      b1: counts(s.b1, q.id),
      b2: counts(s.b2, q.id), // neither removed nor did the thread leave the queue
      q3: counts(s.q3, q.id),
    }).toEqual({ mgr: '1/0', b1: '1/0', b2: '0/0', q3: '0/0' });
  });

  it('every 1-1 thread of the customer, payload { conversationId } only, a repeated eventId once', async () => {
    const q = await conversation(a, a.q1, accA1, { name: NAME, phone: PHONE, text: TEXT });
    const other = { id: uuidv7(), customerId: q.customerId, messageId: uuidv7() };
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${other.id}, ${a.tenantId}, ${a.q3}, ${accA3}, ${q.customerId}, 'user',
          ${`thr-${uuidv7()}`}, 'new', now(), now())`),
    );
    await setAssignees(q.customerId!, [[saleB1, 'sale']]);
    const s = await sockets();
    const owner = sentinels[0]!.conn;
    reset();
    const eventId = uuidv7();
    const data = changeData(q, { addedUserIds: [saleB1.userId], queueBefore: true });
    await publish(a.tenantId, CUSTOMER_ASSIGNEES_CHANGED_EVENT, data, { eventId });
    await publish(a.tenantId, CUSTOMER_ASSIGNEES_CHANGED_EVENT, data, { eventId });
    await settle();
    expect([counts(owner, q.id), counts(owner, other.id)]).toEqual(['1/0', '1/0']);
    expect([counts(s.b1, q.id), counts(s.b1, other.id)]).toEqual(['1/0', '1/0']); // assigned
    expect([counts(s.mgr, q.id), counts(s.mgr, other.id)]).toEqual(['1/0', '0/0']); // q1 only
    expect([counts(s.q3, q.id), counts(s.q3, other.id)]).toEqual(['0/0', '0/1']); // q3 queue left
    for (const got of owner.got.filter((g) => g.event === CHANGED)) {
      expect(Object.keys(got.payload)).toEqual(['conversationId']);
      expect(realtimeConversationAssigneesChangedSchema.parse(got.payload)).toEqual(got.payload);
    }
    const raw = JSON.stringify([...owner.got, ...s.b1.got, ...s.q3.got]);
    for (const secret of [NAME, PHONE, TEXT, q.customerId!, saleB1.userId]) {
      expect(raw).not.toContain(secret);
    }
  });
});

// S3-07c: note.created / note.deleted to who sees the conversation NOW, { conversationId, noteId }
// only; notifications.changed { } to exactly the listed users, whatever they see.
describe('notes and notifications', () => {
  const CREATED = REALTIME_EVENTS.noteCreated;
  const DELETED = REALTIME_EVENTS.noteDeleted;
  const BELL = REALTIME_EVENTS.notificationsChanged;
  let saleB1: SignedIn; // Sale of q1, assigned (sale) to the thread
  let saleB2: SignedIn; // another Sale of q1 (chat.queue q1)
  let manager: SignedIn; // Manager of q1
  let techC: SignedIn; // Technician of q3
  beforeAll(async () => {
    const actor = (key: string) => world.actors.find((x) => x.key === key)!.userId;
    saleB1 = await staff(a, 'sale', 'q1');
    saleB2 = await staff(a, 'sale', 'q1');
    manager = await openSession(a.tenantId, actor('manager'));
    techC = await openSession(a.tenantId, await addStaff(a, [{ loc: 'q3', role: 'technician' }]));
  });
  const noteData = (conversationId: string, noteId = uuidv7()) => ({
    conversationId,
    noteId,
    authorUserId: saleB1.userId,
    mentionedUserIds: [manager.userId],
  });
  async function sockets() {
    return {
      b1: await connect(one, a, saleB1),
      b2: await connect(two, a, saleB2),
      mgr: await connect(one, a, manager),
      tech: await connect(two, a, techC),
      other: sentinels[1]!.conn, // owner of tenant B
    };
  }
  const notes = (conn: Conn, id: string) =>
    `${copies(conn, CREATED, id).length}/${copies(conn, DELETED, id).length}`;
  const bells = (conn: Conn) => conn.got.filter((g) => g.event === BELL);

  it('an assigned thread: its Sale and the manager get both, the queue and others nothing', async () => {
    const q = await conversation(a, a.q1, accA1, { name: NAME, phone: PHONE, text: TEXT });
    await asOwnerTenant(a.tenantId, (client) =>
      client.query(
        "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
        [a.tenantId, q.customerId, saleB1.userId],
      ),
    );
    const s = await sockets();
    reset();
    const data = noteData(q.id);
    await publish(a.tenantId, NOTE_CREATED_EVENT, data);
    await publish(a.tenantId, NOTE_DELETED_EVENT, { conversationId: q.id, noteId: data.noteId });
    // The same conversation id on tenant B's channel reaches nobody (RLS of the channel's tenant).
    await publish(b.tenantId, NOTE_CREATED_EVENT, noteData(q.id));
    await settle();
    expect({
      b1: notes(s.b1, q.id),
      mgr: notes(s.mgr, q.id),
      b2: notes(s.b2, q.id),
      tech: notes(s.tech, q.id),
      other: notes(s.other, q.id),
      ownerA: notes(sentinels[0]!.conn, q.id),
    }).toEqual({ b1: '1/1', mgr: '1/1', b2: '0/0', tech: '0/0', other: '0/0', ownerA: '1/1' });
    for (const [who, conn] of [
      [saleB1, s.b1],
      [saleB2, s.b2],
      [manager, s.mgr],
      [techC, s.tech],
    ] as const) {
      expect(copies(conn, CREATED, q.id).length).toBe((await visibleByApi(a, who, q.id)) ? 1 : 0);
    }
    const [created] = copies(s.mgr, CREATED, q.id);
    const [deleted] = copies(s.mgr, DELETED, q.id);
    expect(created!.payload).toEqual({ conversationId: q.id, noteId: data.noteId });
    expect(deleted!.payload).toEqual({ conversationId: q.id, noteId: data.noteId });
    expect(realtimeNoteCreatedSchema.parse(created!.payload)).toEqual(created!.payload);
    expect(realtimeNoteDeletedSchema.parse(deleted!.payload)).toEqual(deleted!.payload);
    const raw = JSON.stringify([...s.b1.got, ...s.mgr.got]);
    for (const secret of [NAME, PHONE, TEXT, q.customerId!, saleB1.userId, manager.userId]) {
      expect(raw).not.toContain(secret);
    }
  });

  it('a queue thread: every Sale of the queue gets the note events', async () => {
    const q = await conversation(a, a.q1, accA1);
    const s = await sockets();
    reset();
    await publish(a.tenantId, NOTE_CREATED_EVENT, noteData(q.id));
    await settle();
    expect({
      b1: notes(s.b1, q.id),
      b2: notes(s.b2, q.id),
      mgr: notes(s.mgr, q.id),
      tech: notes(s.tech, q.id),
    }).toEqual({ b1: '1/0', b2: '1/0', mgr: '1/0', tech: '0/0' });
  });

  it('notifications.changed: {} to exactly the listed users; a repeated eventId once', async () => {
    const s = await sockets();
    reset();
    const eventId = uuidv7();
    const data = { userIds: [saleB1.userId] };
    await publish(a.tenantId, NOTIFICATIONS_CHANGED_EVENT, data, { eventId });
    await publish(a.tenantId, NOTIFICATIONS_CHANGED_EVENT, data, { eventId });
    // A listed user of tenant A on tenant B's channel: B has no such socket user.
    await publish(b.tenantId, NOTIFICATIONS_CHANGED_EVENT, { userIds: [manager.userId] });
    await settle();
    expect(bells(s.b1)).toEqual([{ event: BELL, payload: {} }]);
    for (const conn of [s.b2, s.mgr, s.tech, s.other, sentinels[0]!.conn]) {
      expect(bells(conn)).toEqual([]);
    }
    reset();
    await publish(a.tenantId, NOTIFICATIONS_CHANGED_EVENT, {
      userIds: [manager.userId, techC.userId],
    });
    await settle();
    expect([s.b1, s.b2, s.mgr, s.tech].map((c) => bells(c).length)).toEqual([0, 0, 1, 1]);
  });

  // S3-16c (US-INB-14; brainstorm §3.6; invariants 2, 7): conversation.sla_overdue to who sees the
  // conversation now (conversationVisible), { conversationId, awaitingReplySince } only.
  it('conversation.sla_overdue: to who sees it, two keys only; no other tenant', async () => {
    const SLA = REALTIME_EVENTS.conversationSlaOverdue;
    const q = await conversation(a, a.q1, accA1, { name: NAME, phone: PHONE, text: TEXT });
    await asOwnerTenant(a.tenantId, (client) =>
      client.query(
        "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
        [a.tenantId, q.customerId, saleB1.userId],
      ),
    );
    const s = await sockets();
    reset();
    const data = { conversationId: q.id, awaitingReplySince: instant() };
    await publish(a.tenantId, CONVERSATION_SLA_OVERDUE_EVENT, data);
    // The same conversation id on tenant B's channel reaches nobody (RLS of the channel's tenant).
    await publish(b.tenantId, CONVERSATION_SLA_OVERDUE_EVENT, data);
    // A malformed payload (an extra key) reaches nobody.
    await publish(a.tenantId, CONVERSATION_SLA_OVERDUE_EVENT, { ...data, userIds: [] });
    await settle();
    const count = (conn: Conn) => copies(conn, SLA, q.id).length;
    expect({
      b1: count(s.b1),
      mgr: count(s.mgr),
      b2: count(s.b2),
      tech: count(s.tech),
      other: count(s.other),
      ownerA: count(sentinels[0]!.conn),
    }).toEqual({ b1: 1, mgr: 1, b2: 0, tech: 0, other: 0, ownerA: 1 });
    for (const [who, conn] of [
      [saleB1, s.b1],
      [saleB2, s.b2],
      [manager, s.mgr],
      [techC, s.tech],
    ] as const) {
      expect(count(conn)).toBe((await visibleByApi(a, who, q.id)) ? 1 : 0);
    }
    const [got] = copies(s.mgr, SLA, q.id);
    expect(got!.payload).toEqual(data);
    expect(Object.keys(got!.payload).sort()).toEqual(['awaitingReplySince', 'conversationId']);
    expect(realtimeConversationSlaOverdueSchema.parse(got!.payload)).toEqual(data);
    const raw = JSON.stringify([...s.b1.got, ...s.mgr.got]);
    for (const secret of [NAME, PHONE, TEXT, q.customerId!, saleB1.userId, manager.userId]) {
      expect(raw).not.toContain(secret);
    }
  });

  it('a repeated note eventId is delivered once; a malformed note event reaches nobody', async () => {
    const q = await conversation(a, a.q1, accA1);
    const s = await sockets();
    reset();
    const eventId = uuidv7();
    const data = noteData(q.id);
    await publish(a.tenantId, NOTE_CREATED_EVENT, data, { eventId });
    await publish(a.tenantId, NOTE_CREATED_EVENT, data, { eventId });
    await publish(a.tenantId, NOTE_CREATED_EVENT, { ...noteData(q.id), body: 'Ghi chu' });
    await publish(a.tenantId, NOTIFICATIONS_CHANGED_EVENT, { userIds: [saleB1.userId], n: 1 });
    await settle();
    expect(notes(s.mgr, q.id)).toBe('1/0');
    expect(copies(s.mgr, CREATED, q.id)[0]!.payload.noteId).toBe(data.noteId);
    expect(bells(s.b1)).toEqual([]);
  });
});

// S3-11f: customer.merged fans out conversation.assignees_changed { conversationId } per 1-1 thread
// of the kept customer to who sees that thread NOW (assignees were unioned: nobody lost access).
describe('customer.merged', () => {
  const CHANGED = 'conversation.assignees_changed';
  const REVOKED = 'conversation.access_revoked';
  let saleB1: SignedIn; // Sale of q1, assigned (sale) to the kept customer after the merge
  let saleB2: SignedIn; // another Sale of q1: the threads are assigned, not in its queue
  let manager: SignedIn; // Manager of q1
  let technician: SignedIn; // Technician of q1, not assigned
  let saleQ3: SignedIn; // Sale of q3
  beforeAll(async () => {
    const actor = (key: string) => world.actors.find((x) => x.key === key)!.userId;
    saleB1 = await staff(a, 'sale', 'q1');
    saleB2 = await staff(a, 'sale', 'q1');
    manager = await openSession(a.tenantId, actor('manager'));
    technician = await openSession(a.tenantId, actor('technician'));
    saleQ3 = await openSession(a.tenantId, actor('sale'));
  });
  const counts = (conn: Conn, id: string) =>
    `${copies(conn, CHANGED, id).length}/${copies(conn, REVOKED, id).length}`;

  it('each 1-1 thread of the kept customer reaches exactly who sees it, { conversationId } only', async () => {
    const q = await conversation(a, a.q1, accA1, { name: NAME, phone: PHONE, text: TEXT });
    const other = uuidv7();
    const group = await conversation(a, a.q1, accA1, { group: true });
    const merged = uuidv7();
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${other}, ${a.tenantId}, ${a.q3}, ${accA3}, ${q.customerId}, 'user',
          ${`thr-${uuidv7()}`}, 'new', now(), now())`),
    );
    await asOwnerTenant(a.tenantId, (client) =>
      client.query(
        "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
        [a.tenantId, q.customerId, saleB1.userId],
      ),
    );
    const s = {
      b1: await connect(one, a, saleB1),
      b2: await connect(two, a, saleB2),
      mgr: await connect(one, a, manager),
      tech: await connect(two, a, technician),
      q3: await connect(one, a, saleQ3),
    };
    const [ownerA, ownerOfB] = [sentinels[0]!.conn, sentinels[1]!.conn];
    reset();
    const eventId = uuidv7();
    const data = { keptCustomerId: q.customerId, mergedCustomerId: merged };
    await publish(a.tenantId, CUSTOMER_MERGED_EVENT, data, { eventId });
    await publish(a.tenantId, CUSTOMER_MERGED_EVENT, data, { eventId });
    // The same ids on tenant B's channel reach nobody (RLS of the channel's tenant).
    await publish(b.tenantId, CUSTOMER_MERGED_EVENT, data);
    await settle();
    expect({
      ownerA: [counts(ownerA, q.id), counts(ownerA, other)],
      b1: [counts(s.b1, q.id), counts(s.b1, other)],
      mgr: [counts(s.mgr, q.id), counts(s.mgr, other)],
      b2: [counts(s.b2, q.id), counts(s.b2, other)],
      tech: [counts(s.tech, q.id), counts(s.tech, other)],
      q3: [counts(s.q3, q.id), counts(s.q3, other)],
      ownerB: [counts(ownerOfB, q.id), counts(ownerOfB, other)],
    }).toEqual({
      ownerA: ['1/0', '1/0'],
      b1: ['1/0', '1/0'],
      mgr: ['1/0', '0/0'],
      b2: ['0/0', '0/0'],
      tech: ['0/0', '0/0'],
      q3: ['0/0', '0/0'],
      ownerB: ['0/0', '0/0'],
    });
    for (const [who, conn] of [
      [saleB1, s.b1],
      [saleB2, s.b2],
      [manager, s.mgr],
      [technician, s.tech],
      [saleQ3, s.q3],
    ] as const) {
      for (const id of [q.id, other])
        expect(copies(conn, CHANGED, id).length).toBe((await visibleByApi(a, who, id)) ? 1 : 0);
    }
    expect(copies(ownerA, CHANGED, group.id)).toEqual([]);
    for (const got of ownerA.got.filter((g) => g.event === CHANGED)) {
      expect(Object.keys(got.payload)).toEqual(['conversationId']);
      expect(realtimeConversationAssigneesChangedSchema.parse(got.payload)).toEqual(got.payload);
    }
    const raw = JSON.stringify([...ownerA.got, ...s.b1.got, ...s.mgr.got]);
    for (const secret of [NAME, PHONE, TEXT, q.customerId!, merged, saleB1.userId])
      expect(raw).not.toContain(secret);
  });

  it('a malformed payload fails the handler before any read and reaches nobody', async () => {
    const q = await conversation(a, a.q1, accA1);
    reset();
    await publish(a.tenantId, CUSTOMER_MERGED_EVENT, {
      keptCustomerId: q.customerId,
      mergedCustomerId: uuidv7(),
      name: NAME,
    });
    await settle();
    expect(copies(sentinels[0]!.conn, CHANGED, q.id)).toEqual([]);

    const reads: string[] = [];
    const { subscriptions } = createChatFanout({
      server: {
        localSessions: () => {
          reads.push('sessions');
          return new Map();
        },
      } as never,
      permissions: {
        effectivePermissions: async () => {
          reads.push('permissions');
          return undefined;
        },
      },
      logger: { warn: () => undefined } as never,
    });
    const merged = subscriptions.find((x) => x.type === CUSTOMER_MERGED_EVENT)!;
    expect(merged.version).toBe(CHAT_EVENT_VERSION);
    for (const data of [{}, { keptCustomerId: 'x', mergedCustomerId: uuidv7() }, null])
      await expect(
        merged.handle({ eventId: uuidv7(), tenantId: a.tenantId, data: data as never }),
      ).rejects.toThrow();
    expect(reads).toEqual([]);
  });
});

// Last: closing a third app releases shared resources the others still use.
describe('subscriber loss', () => {
  it('after the subscriber loses Redis and is back, every local socket gets a resync', async () => {
    const three = await startRealtime({ realtime: OFF });
    try {
      const sockets = [await connect(three, a, ownerA), await connect(three, b, ownerB)];
      const connection = three.app.get(RealtimeLifecycle).subscriberConnection!;
      expect(connection.status).toBe('ready');
      reset();
      connection.disconnect(true); // dropped, then reconnected by ioredis
      for (const s of sockets) await until(() => resyncs(s) > 0, 10_000);
      for (const s of sockets) expect(s.got).toEqual([{ event: 'realtime.resync', payload: {} }]);
      // Subscribed again: the next event arrives.
      const data = updatedData(c1.id);
      await publish(a.tenantId, CONVERSATION_UPDATED_EVENT, data);
      await until(() => copies(sockets[0]!, CONVERSATION_UPDATED_EVENT, c1.id).length === 1);
    } finally {
      await three.app.close();
    }
  });
});
