// S5-10b (permissions.md §7.4.5-6; invariants 1, 2, 7): shift / time-off realtime fan-out on a real
// server over the Compose Postgres and Valkey. Events are PUBLISHed on `t:<tenant>:<type>` in the
// relay's shape. Expected recipients are written by hand from the fixture grants:
//   shift.changed    shift.view covering the branch; an `own`-only grant also needs to be in userIds
//   time_off.changed shift.manage covering the branch, or the requester (shift.register + performer)
// "Not received" is proven with a barrier: a marker emitted to each socket's own session after the
// event was handled (frames of one socket arrive in order), never a sleep.
import { REALTIME_EVENTS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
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
} from '../support/realtime-client.js';
import { startRealtime } from '../support/realtime-client.js';
import { config, openSession, type SignedIn } from '../support/session-http.js';

const redis = new Redis(redisOptions(config.redis));
let world: World;
let a: TenantWorld;
let b: TenantWorld;
let h: RealtimeHarness;
const users: Record<string, string> = {};
const sessions = new Map<string, SignedIn>();
type Got = { event: string; payload: Record<string, unknown> };
interface Conn {
  key: string;
  socket: Socket;
  sid: string;
  tenantId: string;
  got: Got[];
}
let conns: Conn[] = [];
let requestId = '';
let requesterId = '';

async function publish(tenantId: string, type: string, data: unknown) {
  const message = { eventId: uuidv7(), tenantId, type, version: 1, data };
  await redis.publish(eventChannel(tenantId, type), JSON.stringify(message));
}
const BARRIER = '1999-01-01';
const realShift = (key: string) =>
  conns
    .find((c) => c.key === key)!
    .got.filter((g) => g.event === REALTIME_EVENTS.shiftChanged && g.payload.fromDate !== BARRIER);
async function settle() {
  // A tenant's events are handled in order by one fan-out: once the barrier event reached the
  // branch manager, everything published before it has been handled.
  const barriers = () =>
    conns
      .find((c) => c.key === 'managerQ1')!
      .got.filter((g) => g.event === REALTIME_EVENTS.shiftChanged && g.payload.fromDate === BARRIER)
      .length;
  const seenBarriers = barriers();
  await publish(a.tenantId, 'shift.changed', {
    branchId: a.q1,
    userIds: [],
    fromDate: BARRIER,
    toDate: BARRIER,
  });
  await vi.waitFor(
    () => {
      if (barriers() <= seenBarriers) throw new Error('fan-out barrier');
    },
    { timeout: 10_000, interval: 5 },
  );
  for (const c of conns) {
    const seen = () => c.got.filter((g) => g.event === REALTIME_EVENTS.resync).length;
    const before = seen();
    h.server.emitToSessions(c.tenantId, [c.sid], REALTIME_EVENTS.resync, {});
    await vi.waitFor(
      () => {
        if (seen() <= before) throw new Error('barrier');
      },
      { timeout: 10_000, interval: 5 },
    );
  }
}
const got = (key: string, event: string) =>
  conns.find((c) => c.key === key)!.got.filter((g) => g.event === event);
const setStatus = (status: string) => {
  const decided = status === 'approved' || status === 'rejected';
  return withTenant(a.tenantId, (tx) =>
    tx.execute(sql`UPDATE time_off_requests SET status = ${status},
      decided_by = ${decided ? users.managerQ1! : null}::uuid,
      decided_at = ${decided ? sql`clock_timestamp()` : sql`NULL`}
      WHERE id = ${requestId}::uuid`),
  );
};

beforeAll(async () => {
  world = await buildWorld(bindRealtimeHost);
  ({ a, b } = world);
  const roles = {
    viewQ1: [{ permission: 'shift.view', scope: 'branch' }],
    viewQ3: [{ permission: 'shift.view', scope: 'branch' }],
    ownView: [{ permission: 'shift.view', scope: 'own' }],
    none: [{ permission: 'customer.view', scope: 'assigned' }],
    requester: [
      { permission: 'shift.view', scope: 'own' },
      { permission: 'shift.register', scope: 'own' },
    ],
    colleague: [
      { permission: 'shift.view', scope: 'own' },
      { permission: 'shift.register', scope: 'own' },
    ],
    managerQ1: [
      { permission: 'shift.view', scope: 'branch' },
      { permission: 'shift.manage', scope: 'branch' },
    ],
    managerQ3: [
      { permission: 'shift.view', scope: 'branch' },
      { permission: 'shift.manage', scope: 'branch' },
    ],
  } as const;
  const loc = { viewQ3: 'q3', managerQ3: 'q3' } as Record<string, 'q1' | 'q3'>;
  for (const [key, grants] of Object.entries(roles)) {
    const roleId = await addRoleWithGrants(a, [...grants]);
    users[key] = await addRoleHolder(a, roleId, loc[key] ?? 'q1');
  }
  users.foreign = await addStaff(b, [{ loc: 'chain', role: 'owner' }]);
  requesterId = users.requester!;
  requestId = uuidv7();
  await withTenant(a.tenantId, async (tx) => {
    for (const key of ['requester', 'colleague'])
      await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
        VALUES (${a.tenantId},${a.q1},${users[key]})`);
    await tx.execute(sql`INSERT INTO time_off_requests
      (id,tenant_id,branch_id,user_id,starts_at,ends_at,all_day,reason,status,requested_by)
      VALUES (${requestId},${a.tenantId},${a.q1},${requesterId},'2030-01-02T00:00:00Z',
        '2030-01-03T00:00:00Z',true,'PRIVATE-REASON','pending',${requesterId})`);
  });
  for (const [key, id] of Object.entries(users))
    sessions.set(key, await openSession(key === 'foreign' ? b.tenantId : a.tenantId, id));
  h = await startRealtime({ realtime: { sweepMs: 3_600_000 } });
}, 120_000);
beforeEach(async () => {
  conns = [];
  for (const [key, s] of sessions) {
    const t = key === 'foreign' ? b : a;
    const socket = await connectSocket(h.port, t.host, s.token);
    const c: Conn = { key, socket, sid: s.sid, tenantId: t.tenantId, got: [] };
    socket.onAny((event: string, payload: Record<string, unknown>) =>
      c.got.push({ event, payload }),
    );
    conns.push(c);
  }
});
afterAll(async () => {
  await h?.app.close();
  redis.disconnect();
  await closeDatabase();
});

describe('shift.changed', () => {
  it('reaches shift.view of the branch; own-only only when listed; nobody else', async () => {
    const data = (userIds: string[]) => ({
      branchId: a.q1,
      userIds,
      fromDate: '2030-01-02',
      toDate: '2030-01-08',
    });
    await publish(a.tenantId, 'shift.changed', data([users.ownView!]));
    await settle();
    const want = realShift;
    expect(want('viewQ1')).toHaveLength(1);
    expect(want('managerQ1')).toHaveLength(1);
    expect(want('ownView')).toHaveLength(1);
    expect(want('requester')).toHaveLength(0); // own grant, not listed
    expect(want('viewQ3')).toHaveLength(0); // other branch
    expect(want('managerQ3')).toHaveLength(0);
    expect(want('none')).toHaveLength(0); // no shift.view
    expect(want('foreign')).toHaveLength(0); // other tenant
    for (const key of ['viewQ1', 'managerQ1', 'ownView'])
      expect(want(key)[0]!.payload).toEqual({
        branchId: a.q1,
        fromDate: '2030-01-02',
        toDate: '2030-01-08',
      });
  });
});

describe('time_off.changed', () => {
  it.each(['requested', 'decided', 'cancelled'])(
    'time_off.%s reaches the branch manager and the requester with the current status',
    async (type) => {
      const status =
        type === 'requested' ? 'pending' : type === 'decided' ? 'approved' : 'cancelled';
      await setStatus(status);
      await publish(a.tenantId, `time_off.${type}`, { requestId, userId: requesterId });
      await settle();
      const want = (key: string) => got(key, REALTIME_EVENTS.timeOffChanged);
      for (const key of ['managerQ1', 'requester'])
        expect(
          want(key).map((g) => g.payload),
          key,
        ).toEqual([{ requestId, branchId: a.q1, status }]);
      for (const key of ['colleague', 'viewQ1', 'managerQ3', 'none', 'foreign'])
        expect(want(key), key).toHaveLength(0);
      expect(JSON.stringify(conns.map((c) => c.got))).not.toContain('PRIVATE-REASON');
    },
  );

  it('a request that is gone reaches nobody', async () => {
    await publish(a.tenantId, 'time_off.decided', { requestId: uuidv7() });
    await settle();
    for (const c of conns)
      expect(c.got.filter((g) => g.event === REALTIME_EVENTS.timeOffChanged)).toEqual([]);
  });
});
