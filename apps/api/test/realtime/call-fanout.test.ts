// S36-02c (permissions.md §7.15; invariants 1, 2, 7): call.changed on a real server over the Compose
// Postgres and Valkey. Events are PUBLISHed on `t:<tenant>:call.changed` in the relay's shape.
// Expected recipients are written by hand from the fixture: call.answer covering the call's branch.
// "Not received" is proven with a barrier, never a sleep: a sentinel call of the same tenant, waited
// for on its owner's socket (one fan-out handles a tenant's events in order), then a marker emitted
// to each socket's own session (frames of one socket arrive in order).
import { REALTIME_EVENTS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_CHANGED_EVENT, CALL_EVENT_VERSION } from '../../src/modules/call/call-events.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import {
  addRoleHolder,
  addRoleWithGrants,
  addStaff,
  buildWorld,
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

/** Who gets call.changed for a call of branch Q1. */
const RECEIVES: Record<string, boolean> = {
  owner: true, // all
  manager: true, // manager of Q1
  multi: true, // manager of Q1, sale of Q3
  holder: true, // custom role with call.answer at Q1
  managerQ3: false, // manager of another branch
  sale: false,
  technician: false,
  doctor: false,
  custom: false, // custom role without call.answer
  foreign: false, // owner of tenant B
};
const CUSTOMER_NAME = 'PRIVATE-CUSTOMER 0912345678';

interface Conn {
  readonly key: string;
  readonly tenantId: string;
  readonly sid: string;
  readonly socket: Socket;
  readonly got: { event: string; payload: Record<string, unknown> }[];
}

const redis = new Redis(redisOptions(config.redis));
const sessions = new Map<string, SignedIn>();
let a: TenantWorld;
let b: TenantWorld;
let h: RealtimeHarness;
let holderRoleId = '';
let callId = '';
let sentinelA = '';
let sentinelB = '';
let conns: Conn[] = [];

/** A ringing inbound call of a fresh customer (one open call per customer). */
async function addCall(t: TenantWorld): Promise<string> {
  const [customerId, id] = [uuidv7(), uuidv7()];
  await withTenant(t.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${customerId}, ${t.tenantId}, 'manual', ${CUSTOMER_NAME})`);
    await tx.execute(sql`INSERT INTO calls (id, tenant_id, branch_id, customer_id, direction, status)
      VALUES (${id}, ${t.tenantId}, ${t.q1}, ${customerId}, 'inbound', 'ringing')`);
  });
  return id;
}

/** Publishes like relay.ts: `{eventId, tenantId, type, version, data}` on `t:<tenant>:<type>`. */
async function publish(t: TenantWorld, id: string, status = 'ringing'): Promise<void> {
  const message = {
    eventId: uuidv7(),
    tenantId: t.tenantId,
    type: CALL_CHANGED_EVENT,
    version: CALL_EVENT_VERSION,
    data: { callId: id, status },
  };
  await redis.publish(eventChannel(t.tenantId, CALL_CHANGED_EVENT), JSON.stringify(message));
}

const connOf = (key: string) => conns.find((conn) => conn.key === key)!;
const frames = (conn: Conn, id: string) =>
  conn.got
    .filter((g) => g.event === REALTIME_EVENTS.callChanged && g.payload.callId === id)
    .map((g) => g.payload);
const resyncs = (conn: Conn) => conn.got.filter((g) => g.event === REALTIME_EVENTS.resync).length;
const until = (check: () => boolean) =>
  vi.waitFor(
    () => {
      if (!check()) throw new Error('barrier not reached yet');
    },
    { timeout: 10_000, interval: 5 },
  );

/** Everything published before it has been handled and delivered (see the header). */
async function settle(): Promise<void> {
  for (const [t, key, id] of [
    [a, 'owner', sentinelA],
    [b, 'foreign', sentinelB],
  ] as const) {
    const before = frames(connOf(key), id).length;
    await publish(t, id);
    await until(() => frames(connOf(key), id).length > before);
  }
  for (const conn of conns) {
    const before = resyncs(conn);
    h.server.emitToSessions(conn.tenantId, [conn.sid], REALTIME_EVENTS.resync, {});
    await until(() => resyncs(conn) > before);
  }
}

beforeAll(async () => {
  const world = await buildWorld(bindRealtimeHost);
  ({ a, b } = world);
  for (const actor of world.actors) {
    sessions.set(actor.key, await openSession(a.tenantId, actor.userId));
  }
  const managerQ3 = await addStaff(a, [{ loc: 'q3', role: 'manager' }]);
  sessions.set('managerQ3', await openSession(a.tenantId, managerQ3));
  holderRoleId = await addRoleWithGrants(a, [{ permission: 'call.answer', scope: 'branch' }]);
  const holder = await addRoleHolder(a, holderRoleId, 'q1');
  sessions.set('holder', await openSession(a.tenantId, holder));
  const foreign = await addStaff(b, [{ loc: 'chain', role: 'owner' }]);
  sessions.set('foreign', await openSession(b.tenantId, foreign));
  callId = await addCall(a);
  sentinelA = await addCall(a);
  sentinelB = await addCall(b);
  h = await startRealtime({ realtime: { sweepMs: 3_600_000 } });
}, 120_000);
beforeEach(async () => {
  conns = [];
  for (const key of Object.keys(RECEIVES)) {
    const t = key === 'foreign' ? b : a;
    const session = sessions.get(key)!;
    const socket = await connectSocket(h.port, t.host, session.token);
    const got: Conn['got'] = [];
    socket.onAny((event: string, payload: Record<string, unknown>) => got.push({ event, payload }));
    conns.push({ key, tenantId: t.tenantId, sid: session.sid, socket, got });
  }
});
afterAll(async () => {
  await h?.app.close();
  redis.disconnect();
  await closeDatabase();
});

describe('call.changed', () => {
  it('reaches exactly the staff whose call.answer covers the branch, with id and status only', async () => {
    await publish(a, callId);
    await settle();
    for (const conn of conns) {
      expect(frames(conn, callId), conn.key).toEqual(
        RECEIVES[conn.key] ? [{ callId, status: 'ringing' }] : [],
      );
    }
    const raw = JSON.stringify(conns.flatMap((conn) => conn.got));
    expect(raw).not.toContain('PRIVATE-CUSTOMER');
    expect(raw).not.toContain('0912345678');
  });

  it("carries the row's current status, not the event's", async () => {
    const id = await addCall(a);
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`UPDATE calls SET status = 'cancelled', ended_at = now() WHERE id = ${id}`),
    );
    await publish(a, id, 'ringing');
    await settle();
    for (const key of ['owner', 'manager', 'multi']) {
      expect(frames(connOf(key), id), key).toEqual([{ callId: id, status: 'cancelled' }]);
    }
    expect(frames(connOf('managerQ3'), id)).toEqual([]);
  });

  it('an unknown call, or a call of tenant A published for tenant B, reaches nobody', async () => {
    const unknown = uuidv7();
    await publish(a, unknown);
    await publish(b, callId);
    await settle();
    for (const conn of conns) {
      expect(frames(conn, unknown), conn.key).toEqual([]);
      expect(frames(conn, callId), conn.key).toEqual([]);
    }
  });

  // Removes the grant of `holder`: keep it last.
  it('stops at the next event once the grant is removed', async () => {
    await publish(a, callId);
    await settle();
    expect(frames(connOf('holder'), callId)).toHaveLength(1);
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE tenant_id = ${a.tenantId}
        AND role_id = ${holderRoleId} AND permission_key = 'call.answer'`),
    );
    await publish(a, callId);
    await settle();
    expect(frames(connOf('holder'), callId)).toHaveLength(1);
    expect(frames(connOf('manager'), callId)).toHaveLength(2);
  });
});
