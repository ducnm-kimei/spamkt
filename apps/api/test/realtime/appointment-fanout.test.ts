// S4-11d (US-BKG-13; permissions.md §7.3; invariants 1, 2, 7): appointment realtime fan-out on two
// real servers (createApp) over the Compose Postgres and one Valkey, with the S1-22 permission
// world. Events are PUBLISHed straight on `t:<tenant>:appointment.<status>` in the relay's message
// shape (no relay: not a serial suite; tenants and ids are fresh). Expected recipients are written
// by hand from the fixture, never by calling appointmentScopeWhere or the fan-out:
//   appointment.changed          appointment.view reaches the appointment's branch / the customer
//                                (assigned) / the performer (own), per permissions.md §2
//   appointments.pending_changed appointment.view AND appointment.approve reach it, only for the
//                                events that move the pending count (pending, proposed, confirmed,
//                                rejected, cancelled)
// The status in the payload is the row's CURRENT one, read at fan-out time, never the event's name.
// "Not received" is proven with a barrier, never a sleep: per tenant and per instance, a sentinel
// appointment event, waited for on that instance's sentinel owner socket (a tenant's appointment
// events are handled in order by one fan-out), then a marker the server emits straight to each
// checked socket's session (frames of one socket arrive in order).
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
  startRealtime,
  waitDisconnect,
} from '../support/realtime-client.js';
import { config, openSession, type SignedIn } from '../support/session-http.js';

const OFF = { sweepMs: 3_600_000 };
const BARRIER_MS = 10_000;
const CHANGED = REALTIME_EVENTS.appointmentChanged;
const PENDING = REALTIME_EVENTS.appointmentsPendingChanged;
const VERSION = 1;
const APPROVAL = new Set(['pending', 'proposed', 'confirmed', 'rejected', 'cancelled']);
const TYPES = [
  'pending',
  'proposed',
  'confirmed',
  'rejected',
  'checked_in',
  'in_progress',
  'completed',
  'cancelled',
  'no_show',
  'updated',
] as const;
type EventType = (typeof TYPES)[number];
const STATUS_OF: Record<EventType, string> = {
  pending: 'pending',
  proposed: 'proposed',
  confirmed: 'confirmed',
  rejected: 'rejected',
  checked_in: 'checked_in',
  in_progress: 'in_progress',
  completed: 'completed',
  cancelled: 'cancelled',
  no_show: 'no_show',
  updated: 'confirmed',
};
/** Hand model: can view the appointment (appointment.changed) / can view AND approve it
 * (appointments.pending_changed), from each actor's assignments and permissions.md §2. */
const RECEIVES: Record<string, { readonly changed: boolean; readonly pending: boolean }> = {
  owner: { changed: true, pending: true }, // chain owner: all / all
  manager: { changed: true, pending: true }, // manager q1: branch q1 / branch q1
  multi: { changed: true, pending: true }, // manager q1 (branch) + sale q3
  sale: { changed: true, pending: false }, // sale q3: assigned (assigned to this customer), no approve
  technician: { changed: true, pending: false }, // technician q1: own (the performer), no approve
  managerB: { changed: false, pending: false }, // manager q3: branch q3 only
  custom: { changed: false, pending: false }, // customer.view assigned only: no appointment.view
  foreign: { changed: false, pending: false }, // owner of tenant B
};
const PRIVATE_CUSTOMER = 'PRIVATE-CUSTOMER 0912345678';
const PRIVATE_SERVICE = 'PRIVATE-SERVICE 30m';
const PRIVATE_NOTE = 'PRIVATE-NOTE 0987654321';

const redis = new Redis(redisOptions(config.redis));
let world: World;
let a: TenantWorld;
let b: TenantWorld;
let one: RealtimeHarness;
let two: RealtimeHarness;
const fixture = {
  a: { serviceId: '', customerId: '' },
  b: { serviceId: '', customerId: '' },
};
const appointments = {} as Record<EventType, string>;
let drifted = '';
let repeat = '';
let missing = '';
let tenantB = '';
let sentinelA = '';
let sentinelB = '';
const reviewer = { userId: '', roleId: '' };
const sessions = new Map<string, SignedIn>();

type Got = { event: string; payload: Record<string, unknown> };
interface Conn {
  readonly key: string;
  readonly tenantId: string;
  readonly socket: Socket;
  readonly h: RealtimeHarness;
  readonly sid: string;
  readonly got: Got[];
}
interface Sentinel {
  readonly conn: Conn;
  readonly appointmentId: string;
}

const copies = (conn: Conn, event: string, appointmentId: string) =>
  conn.got.filter((g) => g.event === event && g.payload.appointmentId === appointmentId);
const eventCopies = (conn: Conn, event: string) => conn.got.filter((g) => g.event === event);
const resyncs = (conn: Conn) => conn.got.filter((g) => g.event === REALTIME_EVENTS.resync).length;
async function until(check: () => boolean): Promise<void> {
  await vi.waitFor(
    () => {
      if (!check()) throw new Error('barrier not reached yet');
    },
    { timeout: BARRIER_MS, interval: 5 },
  );
}
/** Publishes like relay.ts: `{eventId, tenantId, type, version, data}` on `t:<tenant>:<type>`. */
async function publish(
  tenantId: string,
  type: string,
  data: unknown,
  eventId = uuidv7(),
): Promise<void> {
  const message = { eventId, tenantId, type, version: VERSION, data };
  await redis.publish(eventChannel(tenantId, type), JSON.stringify(message));
}
const eventData = (appointmentId: string) => ({ appointmentId });

async function connect(
  h: RealtimeHarness,
  t: TenantWorld,
  s: SignedIn,
  key: string,
): Promise<Conn> {
  const socket = await connectSocket(h.port, t.host, s.token);
  const got: Got[] = [];
  socket.onAny((event: string, payload: Record<string, unknown>) => got.push({ event, payload }));
  return { key, tenantId: t.tenantId, socket, h, sid: s.sid, got };
}

let conns: Conn[] = [];
let sentinels: Sentinel[] = [];
const reset = () => {
  for (const c of [...conns, ...sentinels.map((s) => s.conn)]) c.got.length = 0;
};

/** Everything published before it has been handled for every checked socket (see the header). */
async function settle(checked: readonly Conn[] = conns): Promise<void> {
  for (const s of sentinels) {
    const before = copies(s.conn, CHANGED, s.appointmentId).length;
    // Use an event that does not emit pending_changed: that payload intentionally has no id, so
    // barrier traffic must not be indistinguishable from the appointment under test.
    await publish(s.conn.tenantId, 'appointment.updated', eventData(s.appointmentId));
    await until(() => copies(s.conn, CHANGED, s.appointmentId).length > before);
  }
  for (const conn of checked) {
    if (!conn.socket.connected) continue;
    const before = resyncs(conn);
    conn.h.server.emitToSessions(conn.tenantId, [conn.sid], REALTIME_EVENTS.resync, {});
    await until(() => resyncs(conn) > before);
  }
}

beforeAll(async () => {
  world = await buildWorld(bindRealtimeHost);
  ({ a, b } = world);
  const ownerId = world.actors.find((x) => x.key === 'owner')!.userId;
  const saleId = world.actors.find((x) => x.key === 'sale')!.userId;
  const technicianId = world.actors.find((x) => x.key === 'technician')!.userId;
  const foreignId = await addStaff(b, [{ loc: 'chain', role: 'owner' }]);
  fixture.a = { serviceId: uuidv7(), customerId: uuidv7() };
  fixture.b = { serviceId: uuidv7(), customerId: uuidv7() };
  await withTenant(a.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
      VALUES (${fixture.a.serviceId},${a.tenantId},${PRIVATE_SERVICE},30)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${a.tenantId},${a.q1},${fixture.a.serviceId})`);
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${fixture.a.customerId},${a.tenantId},'manual',${PRIVATE_CUSTOMER})`);
    await tx.execute(sql`INSERT INTO customer_assignees(tenant_id,customer_id,user_id,kind)
      VALUES (${a.tenantId},${fixture.a.customerId},${saleId},'sale')`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${a.tenantId},${a.q1},${technicianId})`);
  });
  for (const type of TYPES)
    appointments[type] = await makeAppointment(a, STATUS_OF[type], technicianId, ownerId);
  drifted = await makeAppointment(a, 'confirmed', technicianId, ownerId);
  repeat = await makeAppointment(a, 'pending', technicianId, ownerId);
  missing = uuidv7();
  sentinelA = await makeAppointment(a, 'pending', technicianId, ownerId);
  await withTenant(b.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
      VALUES (${fixture.b.serviceId},${b.tenantId},${PRIVATE_SERVICE},30)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${b.tenantId},${b.q1},${fixture.b.serviceId})`);
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${fixture.b.customerId},${b.tenantId},'manual',${PRIVATE_CUSTOMER})`);
  });
  tenantB = await makeAppointment(b, 'cancelled', null, foreignId);
  sentinelB = await makeAppointment(b, 'cancelled', null, foreignId);
  // A fresh role whose appointment.view can be revoked between two events ("just revoked").
  reviewer.roleId = await addRoleWithGrants(a, [
    { permission: 'appointment.view', scope: 'branch' },
    { permission: 'appointment.approve', scope: 'branch' },
  ]);
  reviewer.userId = await addRoleHolder(a, reviewer.roleId, 'q1');
  for (const x of world.actors) sessions.set(x.key, await openSession(a.tenantId, x.userId));
  sessions.set(
    'managerB',
    await openSession(a.tenantId, await addStaff(a, [{ loc: 'q3', role: 'manager' }])),
  );
  sessions.set('foreign', await openSession(b.tenantId, foreignId));
  sessions.set('revoker', await openSession(a.tenantId, reviewer.userId));
  one = await startRealtime({ realtime: OFF });
  two = await startRealtime({ realtime: OFF });
}, 120_000);
beforeEach(async () => {
  conns = [];
  const instances = [one, two];
  const keys = ['owner', 'manager', 'multi', 'sale', 'technician', 'managerB', 'custom', 'foreign'];
  for (const [i, key] of keys.entries()) {
    const t = key === 'foreign' ? b : a;
    conns.push(await connect(instances[i % 2]!, t, sessions.get(key)!, key));
  }
  sentinels = [];
  for (const h of instances) {
    sentinels.push({
      conn: await connect(h, a, sessions.get('owner')!, 'sentinel-a'),
      appointmentId: sentinelA,
    });
    // A second socket of the owner session is fine; tenant B's owner is the foreign actor.
    sentinels.push({
      conn: await connect(h, b, sessions.get('foreign')!, 'sentinel-b'),
      appointmentId: sentinelB,
    });
  }
});
afterAll(async () => {
  await one?.app.close();
  await two?.app.close();
  redis.disconnect();
  await closeDatabase();
});

async function makeAppointment(
  t: TenantWorld,
  status: string,
  performer: string | null,
  createdBy: string,
  source: 'staff' | 'walk_in' = 'staff',
): Promise<string> {
  const { serviceId, customerId } = t === a ? fixture.a : fixture.b;
  const id = uuidv7();
  const proposal =
    status === 'proposed'
      ? {
          startsAt: sql`'2030-01-02T03:04:05Z'::timestamptz`,
          endsAt: sql`'2030-01-02T03:34:05Z'::timestamptz`,
          expiresAt: sql`'2030-01-03T03:04:05Z'::timestamptz`,
        }
      : { startsAt: sql`NULL`, endsAt: sql`NULL`, expiresAt: sql`NULL` };
  await withTenant(t.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO appointments
    (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,
      starts_at,ends_at,blocked_until,internal_note,
      proposed_starts_at,proposed_ends_at,proposed_expires_at)
    VALUES (${id},${t.tenantId},${customerId},${t.q1},${serviceId},${performer},${status},${source},
      ${createdBy},'2030-01-02T03:04:05Z'::timestamptz,'2030-01-02T03:34:05Z'::timestamptz,
      '2030-01-02T03:39:05Z'::timestamptz,${PRIVATE_NOTE},
      ${proposal.startsAt},${proposal.endsAt},${proposal.expiresAt})`),
  );
  return id;
}

describe('recipients = the API scope', () => {
  it('changed ⇔ appointment.view; pending_changed ⇔ view + approve', async () => {
    reset();
    const deviations: string[] = [];
    for (const type of TYPES) {
      const pendingBefore = new Map(
        conns.map((conn) => [conn.key, eventCopies(conn, PENDING).length] as const),
      );
      await publish(
        a.tenantId,
        `appointment.${type}`,
        type === 'completed'
          ? {
              appointmentId: appointments[type],
              customerId: fixture.a.customerId,
              serviceId: fixture.a.serviceId,
              branchId: a.q1,
            }
          : eventData(appointments[type]),
      );
      await settle();
      for (const conn of conns) {
        const id = appointments[type];
        const want = RECEIVES[conn.key]!;
        const changed = copies(conn, CHANGED, id);
        const pending = eventCopies(conn, PENDING).slice(pendingBefore.get(conn.key)!);
        const wanted = {
          changed: want.changed ? 1 : 0,
          pending: want.pending && APPROVAL.has(type) ? 1 : 0,
        };
        if (changed.length !== wanted.changed || pending.length !== wanted.pending)
          deviations.push(
            `${type} ${conn.key}: changed ${changed.length}/${wanted.changed}, pending ${pending.length}/${wanted.pending}`,
          );
        for (const frame of changed)
          expect(frame.payload).toEqual({ appointmentId: id, status: STATUS_OF[type] });
        for (const frame of pending) expect(frame.payload).toEqual({});
      }
    }
    expect(deviations).toEqual([]);
    // Not vacuous: both outcomes occur on the anchors of permissions.md §2.
    const connOf = (key: string) => conns.find((c) => c.key === key)!;
    for (const type of TYPES) {
      expect(copies(connOf('owner'), CHANGED, appointments[type])).toHaveLength(1);
      expect(copies(connOf('managerB'), CHANGED, appointments[type])).toHaveLength(0);
      expect(copies(connOf('sale'), CHANGED, appointments[type])).toHaveLength(1);
    }
    expect(eventCopies(connOf('sale'), PENDING)).toEqual([]);
    expect(eventCopies(connOf('manager'), PENDING)).toHaveLength(APPROVAL.size);
  });

  it('a walk-in reaches the same people, with id and status only', async () => {
    const walkIn = await makeAppointment(
      a,
      'completed',
      world.actors.find((x) => x.key === 'technician')!.userId,
      world.actors.find((x) => x.key === 'owner')!.userId,
      'walk_in',
    );
    reset();
    await publish(a.tenantId, 'appointment.completed', {
      appointmentId: walkIn,
      customerId: fixture.a.customerId,
      serviceId: fixture.a.serviceId,
      branchId: a.q1,
    });
    await settle();
    for (const conn of conns) {
      const got = copies(conn, CHANGED, walkIn);
      expect(got, conn.key).toHaveLength(RECEIVES[conn.key]!.changed ? 1 : 0);
      for (const frame of got)
        expect(frame.payload).toEqual({ appointmentId: walkIn, status: 'completed' });
    }
  });

  it('carries the current status, not the event name, and no name, phone, service or time', async () => {
    reset();
    await publish(a.tenantId, 'appointment.pending', eventData(drifted));
    await settle();
    for (const conn of conns.filter((c) => RECEIVES[c.key]!.changed))
      expect(copies(conn, CHANGED, drifted).map((g) => g.payload)).toEqual([
        { appointmentId: drifted, status: 'confirmed' },
      ]);
    for (const key of ['sale', 'technician'])
      expect(
        eventCopies(
          conns.find((c) => c.key === key)!,
          PENDING,
        ),
      ).toEqual([]);
    const raw = JSON.stringify(conns.flatMap((c) => c.got));
    for (const secret of [
      PRIVATE_CUSTOMER,
      '0912345678',
      PRIVATE_SERVICE,
      PRIVATE_NOTE,
      '2030-01-02',
    ])
      expect(raw).not.toContain(secret);
  });

  it('a repeated eventId is delivered once', async () => {
    reset();
    const eventId = uuidv7();
    await publish(a.tenantId, 'appointment.pending', eventData(repeat), eventId);
    await publish(a.tenantId, 'appointment.pending', eventData(repeat), eventId);
    await settle();
    expect(
      copies(
        conns.find((c) => c.key === 'owner')!,
        CHANGED,
        repeat,
      ),
    ).toHaveLength(1);
    expect(
      eventCopies(
        conns.find((c) => c.key === 'manager')!,
        PENDING,
      ),
    ).toHaveLength(1);
  });

  it('a missing or other-tenant appointment reaches nobody', async () => {
    reset();
    await publish(a.tenantId, 'appointment.pending', eventData(missing));
    await publish(b.tenantId, 'appointment.pending', eventData(appointments.pending)); // A's id on B
    await publish(a.tenantId, 'appointment.pending', eventData(tenantB)); // B's id on A
    await publish(b.tenantId, 'appointment.pending', eventData(tenantB)); // Valid B appointment
    await settle();
    for (const conn of conns.filter((c) => c.key !== 'foreign'))
      for (const id of [missing, appointments.pending, tenantB])
        expect(copies(conn, CHANGED, id), `${conn.key} ${id}`).toEqual([]);
    const foreign = conns.find((c) => c.key === 'foreign')!;
    expect(copies(foreign, CHANGED, appointments.pending)).toEqual([]);
    expect(copies(foreign, CHANGED, tenantB)).toHaveLength(1);
  });

  it('a revoked session is cut and receives nothing after', async () => {
    const technician = conns.find((c) => c.key === 'technician')!;
    const before = technician.got.length;
    await publish(a.tenantId, 'user.sessions_revoked', {
      userId: sessions.get('technician')!.userId,
      reason: 'manager',
      mode: 'selected',
      keptSessionId: null,
      sessionIds: [technician.sid],
      sessionCount: 1,
    });
    await waitDisconnect(technician.socket, 5_000);
    await publish(a.tenantId, 'appointment.pending', eventData(repeat));
    await settle();
    expect(technician.socket.connected).toBe(false);
    expect(technician.got.length).toBe(before);
  });

  it('a just-revoked appointment.view applies to the next event', async () => {
    const revoker = await connect(one, a, sessions.get('revoker')!, 'revoker');
    const receives = async () => {
      reset();
      revoker.got.length = 0;
      await publish(a.tenantId, 'appointment.pending', eventData(appointments.pending));
      await settle();
      return `${copies(revoker, CHANGED, appointments.pending).length} ${eventCopies(revoker, PENDING).length}`;
    };
    expect(await receives()).toBe('1 1');
    const viewScope = await withTenant(a.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ scope: string }>(
        sql`DELETE FROM role_permissions WHERE tenant_id=${a.tenantId}
          AND role_id=${reviewer.roleId} AND permission_key='appointment.view' RETURNING scope`,
      );
      return rows[0]!.scope;
    });
    expect(await receives()).toBe('0 0');
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
        VALUES (${a.tenantId},${reviewer.roleId},'appointment.view',${viewScope})`),
    );
    expect(await receives()).toBe('1 1');
  });
});
