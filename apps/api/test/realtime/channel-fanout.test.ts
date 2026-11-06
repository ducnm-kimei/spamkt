// Scoped fan-out of channel state (S2-15c; US-CH-06/07, US-INB-07; invariants 1, 2, 7; brainstorm
// D6, D7) on a real server (createApp) over the Compose Postgres and Valkey, with the S1-22 world.
// Events are PUBLISHed straight on `t:<tenant>:channel_account.status_changed` in the relay's
// message shape (no relay: not a serial suite; tenants and ids are fresh UUID v7). Who receives
// what is never written by hand: `channel.health_changed` is compared with
// GET /channel-accounts/health and `channel.status_changed` (and its status) with
// GET /channel-accounts/status, for the same user. "Not received" is proven with a barrier, never a
// sleep: a status change of a sentinel account, waited for (one more copy) on each tenant's owner
// socket (a tenant's channel events are handled in order), then a marker the server emits straight
// to each checked socket's session (frames of one socket arrive in order). Availability: the
// server's and the API's clocks are the same process clock; the accounts sit far from every
// threshold (a probe now: ok for 5 minutes; a probe an hour ago: degraded), so both answer the
// same. Payloads come from the account row (the routes' values), never from the event; published
// events are dated 2030 (newer than every row), except a late one (2020: still the row's values).
import { createLogger } from '@spamkt/logger';
import {
  channelHealthListSchema,
  channelStatusListSchema,
  REALTIME_EVENTS,
  realtimeChannelHealthChangedSchema,
  realtimeChannelStatusChangedSchema,
  roleSchema,
  type Permission,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createChannelAccount,
  markChannelAccountRemoved,
} from '../../src/modules/channel/channel-account.repository.js';
import {
  CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT,
  CHAT_EVENT_VERSION,
} from '../../src/modules/chat/chat-events.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { createFanout } from '../../src/modules/realtime/chat-fanout.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { send } from '../support/http.js';
import {
  addRoleHolder,
  addRoleWithGrants,
  addStaff,
  buildWorld,
  type TenantWorld,
  type World,
} from '../support/permission-world.js';
import {
  bindRealtimeHost,
  connectSocket,
  type RealtimeHarness,
  type Socket,
  startRealtime,
} from '../support/realtime-client.js';
import { config, json, openSession, type SignedIn } from '../support/session-http.js';

const HEALTH = REALTIME_EVENTS.channelHealthChanged;
const STATUS = REALTIME_EVENTS.channelStatusChanged;
const redis = new Redis(redisOptions(config.redis));
let one: RealtimeHarness;
let world: World;
let a: TenantWorld;
let b: TenantWorld;
let ownerA: SignedIn;
let ownerB: SignedIn;
let saleQ1: SignedIn;
let acc1: string; // q1, active, connected, probed now: ok
let acc3: string; // q3, active, connected, probed an hour ago: degraded
let removed: string; // q1, removed
let accP: string; // q1, disconnected an hour ago with a reason: payload and late-event checks
let accB: string; // tenant B
let sentinelA: string; // barriers only
let sentinelB: string;

// ---- sockets ----------------------------------------------------------------------------------
type Got = { event: string; payload: Record<string, unknown> };
interface Conn {
  readonly socket: Socket;
  readonly tenantId: string;
  readonly sid: string;
  readonly got: Got[];
}
let conns: Conn[] = [];
let sentinels: { conn: Conn; accountId: string }[] = [];

async function connect(t: TenantWorld, who: SignedIn): Promise<Conn> {
  const socket = await connectSocket(one.port, t.host, who.token);
  const got: Got[] = [];
  socket.onAny((event: string, payload: Record<string, unknown>) => got.push({ event, payload }));
  const conn = { socket, tenantId: t.tenantId, sid: who.sid, got };
  conns.push(conn);
  return conn;
}
const reset = () => {
  for (const c of conns) c.got.length = 0;
};
const copies = (conn: Conn, event: string, accountId: string) =>
  conn.got.filter((g) => g.event === event && g.payload.channelAccountId === accountId);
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
const published: string[] = []; // every instant published (never to be logged)
const changed = (channelAccountId: string, year = 2030) => {
  const at = new Date(Date.UTC(year, 0, 1, 0, 0, 0, ++tick)).toISOString();
  published.push(at);
  return { channelAccountId, state: 'connected', reason: null, at };
};

/** Publishes like relay.ts: `{eventId, tenantId, type, version, data}` on `t:<tenant>:<type>`. */
async function publish(channelTenant: string, data: unknown, eventId = uuidv7()): Promise<void> {
  const type = CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT;
  const message = { eventId, tenantId: channelTenant, type, version: CHAT_EVENT_VERSION, data };
  await redis.publish(eventChannel(channelTenant, type), JSON.stringify(message));
}

/** Everything published before it has been handled for `checked` (see the header). */
async function settle(checked: readonly Conn[] = conns): Promise<void> {
  for (const s of sentinels) {
    const before = copies(s.conn, HEALTH, s.accountId).length;
    await publish(s.conn.tenantId, changed(s.accountId));
    await until(() => copies(s.conn, HEALTH, s.accountId).length > before);
  }
  for (const conn of checked) {
    if (!conn.socket.connected) continue;
    const before = resyncs(conn);
    one.server.emitToSessions(conn.tenantId, [conn.sid], REALTIME_EVENTS.resync, {});
    await until(() => resyncs(conn) > before);
  }
}

// ---- fixtures and API -------------------------------------------------------------------------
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
/** Connected, probed `probedMinutesAgo` minutes ago (explicit SQL as spa_app, as S2-12b). */
async function probed(t: TenantWorld, id: string, probedMinutesAgo: number): Promise<void> {
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_accounts SET session_state = 'connected',
        status_changed_at = now() - make_interval(mins => ${probedMinutesAgo}),
        last_probe_at = now() - make_interval(mins => ${probedMinutesAgo})
      WHERE id = ${id}`),
  );
}
/** The /channel-accounts/health item of `id` for `who` (it must be listed). */
async function healthItem(t: TenantWorld, who: SignedIn, id: string) {
  const path = '/channel-accounts/health?limit=100';
  const reply = await send(one.port, 'GET', `${t.host}:${one.port}`, path, { lines: bearer(who) });
  expect(reply.status).toBe(200);
  const item = channelHealthListSchema.parse(json(reply.text)).items.find((x) => x.id === id);
  expect(item).toBeDefined();
  return item!;
}
const bearer = (who: SignedIn): [string, string][] => [['authorization', `Bearer ${who.token}`]];
/** The account → status ('' for health) map the route lists for `who`; undefined on 403. */
async function listedByApi(
  t: TenantWorld,
  who: SignedIn,
  route: 'health' | 'status',
): Promise<Map<string, string> | undefined> {
  const path = `/channel-accounts/${route}?limit=100`;
  const reply = await send(one.port, 'GET', `${t.host}:${one.port}`, path, { lines: bearer(who) });
  expect([200, 403]).toContain(reply.status);
  if (reply.status === 403) return undefined;
  if (route === 'health') {
    const body = channelHealthListSchema.parse(json(reply.text));
    expect(body.nextCursor).toBeNull();
    return new Map(body.items.map((item) => [item.id, '']));
  }
  const body = channelStatusListSchema.parse(json(reply.text));
  expect(body.nextCursor).toBeNull();
  return new Map(body.items.map((item) => [item.channelAccountId, item.status]));
}

beforeAll(async () => {
  world = await buildWorld(bindRealtimeHost);
  ({ a, b } = world);
  const ownerId = world.actors.find((x) => x.key === 'owner')!.userId;
  ownerA = await openSession(a.tenantId, ownerId);
  ownerB = await openSession(b.tenantId, await addStaff(b, [{ loc: 'chain', role: 'owner' }]));
  saleQ1 = await openSession(a.tenantId, await addStaff(a, [{ loc: 'q1', role: 'sale' }]));
  removed = await account(a, a.q1, ownerId);
  await withTenant(a.tenantId, (tx) => markChannelAccountRemoved(tx, removed));
  acc1 = await account(a, a.q1, ownerId);
  acc3 = await account(a, a.q3, ownerId);
  sentinelA = await account(a, a.q3, ownerId);
  accB = await account(b, b.q1, ownerB.userId);
  sentinelB = await account(b, b.q1, ownerB.userId);
  await probed(a, acc1, 0);
  await probed(a, acc3, 60);
  await probed(b, accB, 0);
  accP = await account(a, a.q1, ownerId);
  await withTenant(a.tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_accounts SET session_state = 'disconnected',
        status_reason = 'listener_closed', status_changed_at = now() - interval '1 hour'
      WHERE id = ${accP}`),
  );
  one = await startRealtime({ realtime: { sweepMs: 3_600_000 } });
});
beforeEach(async () => {
  conns = [];
  sentinels = [
    { conn: await connect(a, ownerA), accountId: sentinelA },
    { conn: await connect(b, ownerB), accountId: sentinelB },
  ];
});
afterAll(async () => {
  await one?.app.close();
  redis.disconnect();
  await closeDatabase();
});

describe('recipients = the API scope', () => {
  it('health ⇔ GET /channel-accounts/health; status ⇔ GET .../status', async () => {
    const actors: { key: string; t: TenantWorld; who: SignedIn }[] = [];
    for (const actor of world.actors) {
      actors.push({ key: actor.key, t: a, who: await openSession(a.tenantId, actor.userId) });
    }
    actors.push({ key: 'saleQ1', t: a, who: saleQ1 }, { key: 'tenantB', t: b, who: ownerB });
    const matrix: { key: string; t: TenantWorld; who: SignedIn; conn: Conn }[] = [];
    for (const x of actors) matrix.push({ ...x, conn: await connect(x.t, x.who) });
    const targets = { acc1, acc3, removed };
    reset();
    for (const id of Object.values(targets)) await publish(a.tenantId, changed(id));
    await settle(matrix.map((m) => m.conn));
    const got: string[] = [];
    const want: string[] = [];
    for (const m of matrix) {
      const health = await listedByApi(m.t, m.who, 'health');
      const status = await listedByApi(m.t, m.who, 'status');
      for (const [key, id] of Object.entries(targets)) {
        const h = copies(m.conn, HEALTH, id);
        const s = copies(m.conn, STATUS, id).map((g) => g.payload.status);
        got.push(`${m.key} ${key} health ${h.length}`, `${m.key} ${key} status ${s.join(',')}`);
        want.push(
          `${m.key} ${key} health ${health?.has(id) ? 1 : 0}`,
          `${m.key} ${key} status ${status?.get(id) ?? ''}`,
        );
      }
    }
    expect(got).toEqual(want);
    // Not vacuous: both outcomes occur, and the anchors of permissions.md §2 hold.
    const row = (who: string, acc: string, kind: string) =>
      want.find((w) => w.startsWith(`${who} ${acc} ${kind} `));
    expect(row('owner', 'acc1', 'health')).toMatch(/ 1$/);
    expect(row('owner', 'acc1', 'status')).toMatch(/ ok$/); // both audiences: both events
    expect(row('owner', 'acc3', 'status')).toMatch(/ degraded$/);
    expect(row('manager', 'acc1', 'health')).toMatch(/ 1$/);
    expect(row('manager', 'acc3', 'health')).toMatch(/ 0$/); // branch q1 only
    expect(row('saleQ1', 'acc1', 'health')).toMatch(/ 0$/); // no channel.view
    expect(row('saleQ1', 'acc1', 'status')).toMatch(/ ok$/); // assigned widened to q1
    expect(row('saleQ1', 'acc3', 'status')).toMatch(/ $/);
    expect(row('owner', 'removed', 'health')).toMatch(/ 0$/);
    expect(row('owner', 'removed', 'status')).toMatch(/ $/);
    expect(row('tenantB', 'acc1', 'health')).toMatch(/ 0$/);
  });

  it('a role change applies to the next event: health is lost, status stays', async () => {
    const both: { permission: Permission; scope: 'branch' }[] = [
      { permission: 'channel.view', scope: 'branch' },
      { permission: 'chat.view', scope: 'branch' },
    ];
    const roleId = await addRoleWithGrants(a, both);
    const who = await openSession(a.tenantId, await addRoleHolder(a, roleId, 'q1'));
    const conn = await connect(a, who);
    const regrant = async (grants: { permission: string; scope: string }[]) => {
      const path = `/roles/${roleId}`;
      const host = `${a.host}:${one.port}`;
      const read = await send(one.port, 'GET', host, path, { lines: bearer(ownerA) });
      const { version } = roleSchema.parse(json(read.text));
      const body = JSON.stringify({ version, grants });
      const reply = await send(one.port, 'PATCH', host, path, { body, lines: bearer(ownerA) });
      expect(reply.status).toBe(200);
    };
    const receives = async () => {
      reset();
      await publish(a.tenantId, changed(acc1));
      await settle([conn]);
      const health = copies(conn, HEALTH, acc1).length;
      const status = copies(conn, STATUS, acc1).length;
      expect(health).toBe((await listedByApi(a, who, 'health'))?.has(acc1) ? 1 : 0);
      expect(status).toBe((await listedByApi(a, who, 'status'))?.has(acc1) ? 1 : 0);
      return `${health} ${status}`;
    };
    expect(await receives()).toBe('1 1');
    await regrant([{ permission: 'chat.view', scope: 'branch' }]); // loses channel.view
    expect(await receives()).toBe('0 1');
    await regrant([]);
    expect(await receives()).toBe('0 0');
    expect(conn.socket.connected).toBe(true);
  });
});

describe('delivery', () => {
  it('tenants never cross', async () => {
    const [sa, sb] = [sentinels[0]!.conn, sentinels[1]!.conn];
    reset();
    await publish(a.tenantId, changed(acc1));
    await publish(b.tenantId, changed(accB));
    await publish(a.tenantId, changed(accB)); // B's account on A's channel: RLS finds nothing
    await publish(b.tenantId, changed(acc3)); // and the other way round
    await settle();
    const seen = (conn: Conn, event: string) =>
      conn.got
        .filter((g) => g.event === event)
        .map((g) => g.payload.channelAccountId)
        .filter((id) => id !== sentinelA && id !== sentinelB);
    expect(seen(sa, HEALTH)).toEqual([acc1]);
    expect(seen(sa, STATUS)).toEqual([acc1]);
    expect(seen(sb, HEALTH)).toEqual([accB]);
    expect(seen(sb, STATUS)).toEqual([accB]);
  });

  it('payloads carry exactly the schema keys and the values the routes list', async () => {
    const owner = sentinels[0]!.conn;
    reset();
    await publish(a.tenantId, changed(accP));
    await settle([owner]);
    const [health] = copies(owner, HEALTH, accP);
    const [status] = copies(owner, STATUS, accP);
    expect(Object.keys(health!.payload).sort()).toEqual(
      Object.keys(realtimeChannelHealthChangedSchema.shape).sort(),
    );
    expect(Object.keys(status!.payload).sort()).toEqual(
      Object.keys(realtimeChannelStatusChangedSchema.shape).sort(),
    );
    const item = await healthItem(a, ownerA, accP);
    expect(health!.payload).toEqual({
      channelAccountId: accP,
      sessionState: item.sessionState,
      statusReason: item.statusReason,
      statusChangedAt: item.statusChangedAt,
    });
    expect(health!.payload).toMatchObject({
      sessionState: 'disconnected',
      statusReason: 'listener_closed',
    });
    const listed = await listedByApi(a, ownerA, 'status');
    expect(status!.payload).toEqual({ channelAccountId: accP, status: listed!.get(accP) });
    expect(status!.payload.status).toBe('degraded'); // disconnected for an hour
    const raw = JSON.stringify(owner.got);
    for (const secret of [a.q1, a.q3, 'displayName', 'selfUid', 'branch', 'session_enc']) {
      expect(raw).not.toContain(secret);
    }
  });

  it('a late event is delivered with the current state; a replayed eventId is not', async () => {
    const owner = sentinels[0]!.conn;
    reset();
    const eventId = uuidv7();
    const late = changed(accP, 2020); // before the row's statusChangedAt
    await publish(a.tenantId, late, eventId);
    await settle([owner]);
    const [health] = copies(owner, HEALTH, accP);
    const item = await healthItem(a, ownerA, accP);
    expect(health!.payload).toEqual({
      channelAccountId: accP,
      sessionState: item.sessionState,
      statusReason: item.statusReason,
      statusChangedAt: item.statusChangedAt,
    });
    // Not rolled back to the event's instant.
    expect(Date.parse(item.statusChangedAt)).toBeGreaterThan(Date.parse(late.at));
    const listed = await listedByApi(a, ownerA, 'status');
    expect(copies(owner, STATUS, accP).map((g) => g.payload)).toEqual([
      { channelAccountId: accP, status: listed!.get(accP) },
    ]);
    await publish(a.tenantId, late, eventId); // the same eventId again: the LRU stops it
    await settle([owner]);
    expect(copies(owner, HEALTH, accP)).toHaveLength(1);
    expect(copies(owner, STATUS, accP)).toHaveLength(1);
  });

  it('a repeated eventId is delivered once', async () => {
    const owner = sentinels[0]!.conn;
    reset();
    const eventId = uuidv7();
    const data = changed(acc1);
    await publish(a.tenantId, data, eventId);
    await publish(a.tenantId, data, eventId);
    await settle([owner]);
    expect(copies(owner, HEALTH, acc1)).toHaveLength(1);
    expect(copies(owner, STATUS, acc1)).toHaveLength(1);
  });

  it('a payload that fails to build skips its audience only, with a fixed code', async () => {
    const owner = sentinels[0]!.conn;
    let raw = '';
    const logger = createLogger('debug', { write: (line: string) => void (raw += line) });
    const permissions = one.app.get(PermissionsService);
    const fanOut = createFanout({ server: one.server, permissions, logger });
    const everyone = async () => true;
    reset();
    await fanOut(uuidv7(), a.tenantId, async () => [
      {
        visible: everyone,
        event: HEALTH,
        payload: () => realtimeChannelHealthChangedSchema.parse({ channelAccountId: 'x' }),
      },
      { visible: everyone, event: REALTIME_EVENTS.resync, payload: () => ({}) },
    ]);
    await until(() => resyncs(owner) > 0);
    expect(owner.got).toEqual([{ event: REALTIME_EVENTS.resync, payload: {} }]);
    expect(raw).toContain('REALTIME_PAYLOAD_INVALID');
  });

  it('logs no payload value', () => {
    expect(published.length).toBeGreaterThan(0);
    const raw = one.logs();
    for (const value of published) expect(raw).not.toContain(value);
  });
});
