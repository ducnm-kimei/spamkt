// S5-16b (permissions.md §7.4.5-6, §7.5; invariants 1, 2): the S5 realtime events against one
// hand-written recipient table (support/shift-recipients.ts), on a real server over the Compose
// Postgres and Valkey. Events are PUBLISHed on `t:<tenant>:<type>` in the relay's shape. The
// expected audience is computed from each actor's hand-written grants, never from production scope
// code. "Not received" is proven with barriers (a marker event per tenant, then a resync frame
// to each socket's own session; frames of one socket arrive in order), never a sleep.
import { REALTIME_EVENTS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
  startRealtime,
  type RealtimeHarness,
  type Socket,
} from '../support/realtime-client.js';
import { config, openSession, type SignedIn } from '../support/session-http.js';
import {
  shiftRecipientMatches,
  SHIFT_RECIPIENT_RULES,
  type ShiftActor,
  type ShiftGrantKey,
  type ShiftGrantScope,
  type ShiftSubject,
} from '../support/shift-recipients.js';

const redis = new Redis(redisOptions(config.redis));
let world: World;
let a: TenantWorld;
let b: TenantWorld;
let h: RealtimeHarness;
const BARRIER = '1999-01-01';

type Grants = Partial<Record<ShiftGrantKey, ShiftGrantScope>>;
interface Member {
  readonly name: string;
  readonly userId: string;
  readonly roleId: string;
  readonly access: ShiftActor;
  readonly session: SignedIn;
}
interface Conn {
  readonly member: Member;
  readonly socket: Socket;
  readonly tenantId: string;
  readonly got: { event: string; payload: Record<string, unknown> }[];
}
const members = new Map<string, Member>();
let conns: Conn[] = [];
let requestA = ''; // pending, filed by technician A
let requestCreated = ''; // approved, created for A by manager Q1
let appointmentId = ''; // pending appointment in Q1

const MANAGER: Grants = {
  'shift.manage': 'branch',
  'shift.view': 'branch',
  'appointment.view': 'branch',
  'appointment.approve': 'branch',
};
const TECHNICIAN: Grants = { 'shift.view': 'own', 'shift.register': 'own' };
const PLAN: readonly [string, 'q1' | 'q3', Grants][] = [
  ['managerQ1', 'q1', MANAGER],
  ['revocable', 'q1', MANAGER],
  ['managerQ3', 'q3', MANAGER],
  ['technicianA', 'q1', TECHNICIAN],
  ['technicianB', 'q1', TECHNICIAN],
  ['viewerQ1', 'q1', { 'shift.view': 'branch' }],
  ['nobody', 'q1', {}],
];

async function publish(tenantId: string, type: string, data: unknown) {
  const message = { eventId: uuidv7(), tenantId, type, version: 1, data };
  await redis.publish(eventChannel(tenantId, type), JSON.stringify(message));
}
const conn = (name: string) => conns.find((c) => c.member.name === name)!;
const frames = (c: Conn, event: string) =>
  c.got.filter((g) => g.event === event && g.payload.fromDate !== BARRIER);

async function settle() {
  // One fan-out handles a tenant's events in order: a barrier that reached a tenant's socket
  // means everything published before it for that tenant was handled. Both tenants get one.
  const barrierSeen = (c: Conn) =>
    c.got.filter((g) => g.event === REALTIME_EVENTS.shiftChanged && g.payload.fromDate === BARRIER)
      .length;
  const ends = [
    { tenant: a, watcher: conn('managerQ1') },
    { tenant: b, watcher: conn('foreignOwner') },
  ];
  const before = ends.map((e) => barrierSeen(e.watcher));
  for (const e of ends)
    await publish(e.tenant.tenantId, 'shift.changed', {
      branchId: e.tenant.q1,
      userIds: [],
      fromDate: BARRIER,
      toDate: BARRIER,
    });
  await vi.waitFor(
    () => {
      ends.forEach((e, i) => {
        if (barrierSeen(e.watcher) <= before[i]!) throw new Error('fan-out barrier');
      });
    },
    { timeout: 10_000, interval: 5 },
  );
  for (const c of conns) {
    const seen = () => c.got.filter((g) => g.event === REALTIME_EVENTS.resync).length;
    const had = seen();
    h.server.emitToSessions(c.tenantId, [c.member.session.sid], REALTIME_EVENTS.resync, {});
    await vi.waitFor(
      () => {
        if (seen() <= had) throw new Error('barrier');
      },
      { timeout: 10_000, interval: 5 },
    );
  }
}

/**
 * appointment.proposed runs on its own fan-out (not the shift one the settle() barrier rides on):
 * wait until managerQ1, who keeps appointment.approve, has the frame before settle() and any
 * negative assertion, so "nobody else got it" is not green just because it had not arrived yet.
 */
async function awaitPendingFrame() {
  await vi.waitFor(
    () => {
      if (frames(conn('managerQ1'), REALTIME_EVENTS.appointmentsPendingChanged).length === 0)
        throw new Error('appointments.pending_changed not yet at managerQ1');
    },
    { timeout: 10_000, interval: 5 },
  );
}

const ruleOf = (name: string) =>
  SHIFT_RECIPIENT_RULES.find((r) => r.channel === 'realtime' && r.name === name)!;
/** Every socket gets the event exactly as often as the hand-written table says (0 or 1). */
function expectAudience(
  event: string,
  name: string,
  subject: ShiftSubject,
  currentAccess: (m: Member) => ShiftActor = (m) => m.access,
) {
  const received: string[] = [];
  for (const c of conns) {
    const want = shiftRecipientMatches(ruleOf(name), currentAccess(c.member), subject);
    const count = frames(c, event).length;
    expect(count, `${name} -> ${c.member.name}`).toBe(want ? 1 : 0);
    if (count === 1) received.push(c.member.name);
  }
  return received.sort();
}

beforeAll(async () => {
  world = await buildWorld(bindRealtimeHost);
  ({ a, b } = world);
  for (const [name, loc, grants] of PLAN) {
    const roleId = await addRoleWithGrants(
      a,
      Object.entries(grants).map(([permission, scope]) => ({
        permission: permission as ShiftGrantKey,
        scope,
      })) as never,
    );
    const userId = await addRoleHolder(a, roleId, loc);
    members.set(name, {
      name,
      userId,
      roleId,
      access: { key: name, branches: [loc], grants },
      session: await openSession(a.tenantId, userId),
    });
  }
  const foreignId = await addStaff(b, [{ loc: 'chain', role: 'owner' }]);
  members.set('foreignOwner', {
    name: 'foreignOwner',
    userId: foreignId,
    roleId: '',
    access: {
      key: 'foreignOwner',
      tenant: 'foreign',
      branches: ['q1', 'q3'],
      grants: {
        'shift.manage': 'all',
        'shift.view': 'all',
        'appointment.view': 'all',
        'appointment.approve': 'all',
      },
    },
    session: await openSession(b.tenantId, foreignId),
  });

  const id = (name: string) => members.get(name)!.userId;
  requestA = uuidv7();
  requestCreated = uuidv7();
  appointmentId = uuidv7();
  const serviceId = uuidv7();
  const customerId = uuidv7();
  await withTenant(a.tenantId, async (tx) => {
    for (const key of ['technicianA', 'technicianB'])
      await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
        VALUES (${a.tenantId},${a.q1},${id(key)})`);
    await tx.execute(sql`INSERT INTO time_off_requests
      (id,tenant_id,branch_id,user_id,starts_at,ends_at,all_day,reason,status,requested_by)
      VALUES (${requestA},${a.tenantId},${a.q1},${id('technicianA')},'2030-01-02T00:00:00Z',
        '2030-01-03T00:00:00Z',true,'PRIVATE-REASON','pending',${id('technicianA')})`);
    await tx.execute(sql`INSERT INTO time_off_requests
      (id,tenant_id,branch_id,user_id,starts_at,ends_at,all_day,reason,status,requested_by,
       decided_by,decided_at)
      VALUES (${requestCreated},${a.tenantId},${a.q1},${id('technicianA')},'2030-02-02T00:00:00Z',
        '2030-02-03T00:00:00Z',true,'PRIVATE-REASON','approved',${id('managerQ1')},
        ${id('managerQ1')},now())`);
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
      VALUES (${serviceId},${a.tenantId},${`Shift matrix service ${serviceId}`},30)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${a.tenantId},${a.q1},${serviceId})`);
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,primary_branch_id,source,full_name)
      VALUES (${customerId},${a.tenantId},${a.q1},'manual','Private shift matrix customer')`);
    await tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,
       starts_at,ends_at,blocked_until)
      VALUES (${appointmentId},${a.tenantId},${customerId},${a.q1},${serviceId},
        ${id('technicianA')},'pending','staff',${id('managerQ1')},now()+interval '2 days',
        now()+interval '2 days 30 minutes',now()+interval '2 days 35 minutes')`);
  });
  h = await startRealtime({ realtime: { sweepMs: 3_600_000 } });
}, 180_000);

beforeEach(async () => {
  conns = [];
  for (const member of members.values()) {
    const t = member.name === 'foreignOwner' ? b : a;
    const socket = await connectSocket(h.port, t.host, member.session.token);
    const c: Conn = { member, socket, tenantId: t.tenantId, got: [] };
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

const shiftData = (userIds: string[]) => ({
  branchId: a.q1,
  userIds,
  fromDate: '2030-01-02',
  toDate: '2030-01-04',
});
const uid = (name: string) => members.get(name)!.userId;

describe('shift.changed: shift.view covering the branch, own only when listed', () => {
  it('a change for technician A reaches manager, viewer and A; nobody else', async () => {
    await publish(a.tenantId, 'shift.changed', shiftData([uid('technicianA')]));
    await settle();
    const received = expectAudience(REALTIME_EVENTS.shiftChanged, 'shift.changed', {
      tenant: 'main',
      branchId: 'q1',
      peopleKeys: ['technicianA'],
    });
    expect(received).toEqual(['managerQ1', 'revocable', 'technicianA', 'viewerQ1']);
    for (const name of received)
      expect(frames(conn(name), REALTIME_EVENTS.shiftChanged)[0]!.payload).toEqual({
        branchId: a.q1,
        fromDate: '2030-01-02',
        toDate: '2030-01-04',
      });
  });

  it('A (own scope) does not receive a change that lists only B', async () => {
    await publish(a.tenantId, 'shift.changed', shiftData([uid('technicianB')]));
    await settle();
    const received = expectAudience(REALTIME_EVENTS.shiftChanged, 'shift.changed', {
      tenant: 'main',
      branchId: 'q1',
      peopleKeys: ['technicianB'],
    });
    expect(received).toContain('technicianB');
    expect(received).not.toContain('technicianA');
  });

  it('an event of tenant B with the same ids reaches no socket of tenant A', async () => {
    await publish(b.tenantId, 'shift.changed', shiftData([uid('technicianA')]));
    await publish(b.tenantId, 'time_off.requested', {
      requestId: requestA,
      userId: uid('technicianA'),
    });
    await settle();
    for (const c of conns.filter((x) => x.tenantId === a.tenantId))
      expect(
        c.got.filter(
          (g) =>
            [REALTIME_EVENTS.shiftChanged, REALTIME_EVENTS.timeOffChanged].includes(
              g.event as never,
            ) && g.payload.fromDate !== BARRIER,
        ),
        c.member.name,
      ).toEqual([]);
  });
});

describe('time_off.changed and appointments.pending_changed', () => {
  it('a request filed by A reaches manager Q1 and A, not manager Q3 or others', async () => {
    await publish(a.tenantId, 'time_off.requested', {
      requestId: requestA,
      userId: uid('technicianA'),
    });
    await settle();
    const received = expectAudience(REALTIME_EVENTS.timeOffChanged, 'time_off.changed', {
      tenant: 'main',
      branchId: 'q1',
      personKey: 'technicianA',
      requesterKey: 'technicianA',
    });
    expect(received).toEqual(['managerQ1', 'revocable', 'technicianA']);
    for (const name of received)
      expect(frames(conn(name), REALTIME_EVENTS.timeOffChanged)[0]!.payload).toEqual({
        requestId: requestA,
        branchId: a.q1,
        status: 'pending',
      });
    expect(JSON.stringify(conns.map((c) => c.got))).not.toContain('PRIVATE-REASON');
  });

  it('leave created by manager Q1 for A reaches A as the person, and the manager', async () => {
    await publish(a.tenantId, 'time_off.decided', {
      requestId: requestCreated,
      userId: uid('technicianA'),
    });
    await settle();
    const received = expectAudience(REALTIME_EVENTS.timeOffChanged, 'time_off.changed', {
      tenant: 'main',
      branchId: 'q1',
      personKey: 'technicianA',
      requesterKey: 'managerQ1',
      deciderKey: 'managerQ1',
    });
    expect(received).toEqual(['managerQ1', 'revocable', 'technicianA']);
    expect(frames(conn('technicianA'), REALTIME_EVENTS.timeOffChanged)[0]!.payload).toEqual({
      requestId: requestCreated,
      branchId: a.q1,
      status: 'approved',
    });
  });

  it('approval with an affected appointment also moves the pending count of approvers only', async () => {
    await publish(a.tenantId, 'time_off.decided', {
      requestId: requestCreated,
      userId: uid('technicianA'),
    });
    await publish(a.tenantId, 'appointment.proposed', { appointmentId });
    await awaitPendingFrame();
    await settle();
    const received = expectAudience(
      REALTIME_EVENTS.appointmentsPendingChanged,
      'appointments.pending_changed',
      { tenant: 'main', branchId: 'q1' },
    );
    expect(received).toEqual(['managerQ1', 'revocable']);
    for (const name of received)
      expect(frames(conn(name), REALTIME_EVENTS.appointmentsPendingChanged)[0]!.payload).toEqual(
        {},
      );
    expectAudience(REALTIME_EVENTS.timeOffChanged, 'time_off.changed', {
      tenant: 'main',
      branchId: 'q1',
      personKey: 'technicianA',
    });
  });

  it('a request that is gone reaches nobody', async () => {
    await publish(a.tenantId, 'time_off.decided', { requestId: uuidv7() });
    await settle();
    for (const c of conns)
      expect(frames(c, REALTIME_EVENTS.timeOffChanged), c.member.name).toEqual([]);
  });
});

describe('a user who just lost the permission', () => {
  it('gets no time_off.changed and no pending count after losing shift.manage and approve', async () => {
    const revocable = members.get('revocable')!;
    const dropped = ['shift.manage', 'appointment.approve'] as const;
    const removed = await withTenant(a.tenantId, async (tx) => {
      const rows: { key: string; scope: string }[] = [];
      for (const key of dropped) {
        const res = await tx.execute<{ scope: string }>(sql`DELETE FROM role_permissions
          WHERE tenant_id=${a.tenantId} AND role_id=${revocable.roleId}::uuid
            AND permission_key=${key} RETURNING scope`);
        if (res.rows[0] === undefined) throw new Error(`SHIFT_GRANT_MISSING ${key}`);
        rows.push({ key, scope: res.rows[0].scope });
      }
      return rows;
    });
    try {
      await publish(a.tenantId, 'time_off.requested', {
        requestId: requestA,
        userId: uid('technicianA'),
      });
      await publish(a.tenantId, 'appointment.proposed', { appointmentId });
      await awaitPendingFrame();
      await settle();
      const now = (m: Member): ShiftActor =>
        m.name === 'revocable'
          ? {
              ...m.access,
              grants: { 'shift.view': 'branch', 'appointment.view': 'branch' },
            }
          : m.access;
      expectAudience(
        REALTIME_EVENTS.timeOffChanged,
        'time_off.changed',
        { tenant: 'main', branchId: 'q1', personKey: 'technicianA', requesterKey: 'technicianA' },
        now,
      );
      expectAudience(
        REALTIME_EVENTS.appointmentsPendingChanged,
        'appointments.pending_changed',
        { tenant: 'main', branchId: 'q1' },
        now,
      );
      expect(frames(conn('revocable'), REALTIME_EVENTS.timeOffChanged)).toEqual([]);
      expect(frames(conn('revocable'), REALTIME_EVENTS.appointmentsPendingChanged)).toEqual([]);
      expect(frames(conn('managerQ1'), REALTIME_EVENTS.timeOffChanged)).toHaveLength(1);
    } finally {
      await withTenant(a.tenantId, async (tx) => {
        for (const { key, scope } of removed)
          await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
            VALUES (${a.tenantId},${revocable.roleId}::uuid,${key},${scope})`);
      });
    }
  });
});

describe('opening the target of a time-off notification', () => {
  const open = (member: Member, tenant: TenantWorld, branchId: string, id: string) =>
    send(h.port, 'GET', `${tenant.host}:${h.port}`, `/branches/${branchId}/time-off/${id}`, {
      lines: [['authorization', `Bearer ${member.session.token}`]],
    });

  it('works in scope, is 404 outside the scope, and 404 once the branch is no longer covered', async () => {
    expect((await open(members.get('managerQ1')!, a, a.q1, requestA)).status).toBe(200);
    // Manager Q3 holds shift.manage, but not for the branch of the request.
    expect((await open(members.get('managerQ3')!, a, a.q1, requestA)).status).toBe(404);
    // Tenant B's owner cannot see the request at all.
    expect((await open(members.get('foreignOwner')!, b, a.q1, requestA)).status).toBe(404);

    // A manager who held shift.manage for Q1 and was moved to Q3 loses the target.
    const roleId = await addRoleWithGrants(a, [
      { permission: 'shift.manage', scope: 'branch' },
      { permission: 'shift.view', scope: 'branch' },
    ]);
    const userId = await addRoleHolder(a, roleId, 'q1');
    const mover: Member = {
      name: 'mover',
      userId,
      roleId,
      access: { key: 'mover', branches: ['q1'], grants: {} },
      session: await openSession(a.tenantId, userId),
    };
    expect((await open(mover, a, a.q1, requestA)).status).toBe(200);
    await withTenant(a.tenantId, async (tx) => {
      await tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id=${userId}::uuid`);
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuidv7()},${a.tenantId},${userId},${roleId}::uuid,${a.q3})`);
    });
    expect((await open(mover, a, a.q1, requestA)).status).toBe(404);

    // Losing the function permission altogether is the shared 403 (no shift.manage at all).
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions WHERE role_id=${roleId}::uuid
        AND permission_key='shift.manage'`),
    );
    expect((await open(mover, a, a.q3, requestA)).status).toBe(403);
  });
});
