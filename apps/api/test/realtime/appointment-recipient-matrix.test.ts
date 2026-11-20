// S4-16c: realtime and in-app appointment notifications share one handwritten recipient table.
// Realtime runs through two real API servers and Valkey; job notifications run through the real
// appointment.notify runner. Expectations come from appointment-access.ts, not API scope SQL.
import { REALTIME_EVENTS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppointmentActor,
  AppointmentActorKey,
  BuiltAppointment,
} from '../support/appointment-access.js';
import {
  APPOINTMENT_RECIPIENT_RULES,
  appointmentRecipientMatches,
} from '../support/appointment-recipients.js';
import { buildAppointmentWorld } from '../support/appointment-world.js';
import { buildCustomerWorld } from '../support/customer-world.js';
import { parsePermissionsDoc } from '../support/permission-world.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import {
  bindRealtimeHost,
  connectSocket,
  type RealtimeHarness,
  type Socket,
  startRealtime,
} from '../support/realtime-client.js';
import { config, openSession, type SignedIn } from '../support/session-http.js';

const OFF = { sweepMs: 3_600_000 };
const BARRIER_MS = 10_000;
type TenantKey = 'main' | 'foreign';
interface ActorRef {
  readonly name: string;
  readonly tenant: TenantKey;
  readonly userId: string;
  readonly access: AppointmentActor;
}
interface Got {
  readonly event: string;
  readonly payload: Record<string, unknown>;
}
interface Conn {
  readonly actor: ActorRef;
  readonly h: RealtimeHarness;
  readonly sid: string;
  readonly socket: Socket;
  readonly got: Got[];
}
interface Sentinel {
  readonly conn: Conn;
  readonly appointment: BuiltAppointment;
}

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
let customerWorld: Awaited<ReturnType<typeof buildCustomerWorld>>;
let appointments: BuiltAppointment[];
let barrierAppointments: BuiltAppointment[] = [];
let actors: ActorRef[] = [];
const sessions = new Map<string, SignedIn>();
let one: RealtimeHarness;
let two: RealtimeHarness;
let conns: Conn[] = [];
let sentinels: Sentinel[] = [];

const tenantId = (key: TenantKey) =>
  key === 'main' ? customerWorld.cw.a.tenantId : customerWorld.cw.b.tenantId;
const built = (tenant: TenantKey, status: string) => {
  const row = appointments.find((a) => a.tenant === tenant && a.status === status);
  if (row === undefined) throw new Error(`APPOINTMENT_FIXTURE_MISSING ${tenant} ${status}`);
  return row;
};
const actorSession = (actor: ActorRef) => {
  const session = sessions.get(actor.name);
  if (session === undefined) throw new Error(`APPOINTMENT_SESSION_MISSING ${actor.name}`);
  return session;
};
const countEvent = (conn: Conn, event: string) =>
  conn.got.filter((got) => got.event === event).length;
const changedCopies = (conn: Conn, appointmentId: string) =>
  conn.got.filter(
    (got) =>
      got.event === REALTIME_EVENTS.appointmentChanged &&
      got.payload.appointmentId === appointmentId,
  );
async function until(check: () => boolean): Promise<void> {
  await vi.waitFor(
    () => {
      if (!check()) throw new Error('realtime barrier has not reached the checked socket');
    },
    { timeout: BARRIER_MS, interval: 5 },
  );
}
async function publish(appointment: BuiltAppointment): Promise<void> {
  const type = `appointment.${appointment.status}`;
  const message = {
    eventId: uuidv7(),
    tenantId: tenantId(appointment.tenant),
    type,
    version: 1,
    data: { appointmentId: appointment.id },
  };
  await redis.publish(eventChannel(message.tenantId, type), JSON.stringify(message));
}
async function settle(checked: readonly Conn[] = conns): Promise<void> {
  for (const sentinel of sentinels) {
    const before = changedCopies(sentinel.conn, sentinel.appointment.id).length;
    const type = 'appointment.updated';
    const message = {
      eventId: uuidv7(),
      tenantId: tenantId(sentinel.appointment.tenant),
      type,
      version: 1,
      data: { appointmentId: sentinel.appointment.id },
    };
    await redis.publish(eventChannel(message.tenantId, type), JSON.stringify(message));
    await until(() => changedCopies(sentinel.conn, sentinel.appointment.id).length > before);
  }
  for (const conn of checked) {
    if (!conn.socket.connected) continue;
    const before = countEvent(conn, REALTIME_EVENTS.resync);
    conn.h.server.emitToSessions(
      tenantId(conn.actor.tenant),
      [conn.sid],
      REALTIME_EVENTS.resync,
      {},
    );
    await until(() => countEvent(conn, REALTIME_EVENTS.resync) > before);
  }
}

async function resolveActors(previousUsers: readonly string[]): Promise<ActorRef[]> {
  const { cw, customers } = customerWorld;
  const baseId = (key: string) => {
    const found = cw.actors.find((actor) => actor.key === key);
    if (found === undefined) throw new Error(`APPOINTMENT_ACTOR_MISSING ${key}`);
    return found.userId;
  };
  const q3Manager = await withTenant(cw.a.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ userId: string }>(sql`SELECT user_id::text AS "userId"
      FROM user_branch_roles WHERE role_id=${cw.a.roleIds.manager} AND branch_id=${cw.a.q3}`);
    if (rows.length !== 1) throw new Error('APPOINTMENT_MANAGER_Q3_MISSING');
    return rows[0]!.userId;
  });
  // buildAppointmentWorld creates the three focused custom holders. Resolve fixture wiring only;
  // permission expectations below remain the literal appointment-access model.
  const customRows = await withTenant(cw.a.tenantId, async (tx) =>
    tx.execute<{ userId: string; permission: string }>(sql`SELECT ubr.user_id::text AS "userId",
        rp.permission_key AS permission
      FROM user_branch_roles ubr JOIN role_permissions rp
        ON rp.tenant_id=ubr.tenant_id AND rp.role_id=ubr.role_id
      WHERE NOT (ubr.user_id = ANY(${sql.param(previousUsers)}::uuid[]))
        AND rp.permission_key IN ('appointment.view','appointment.approve',
          'appointment.create','booking.settings')`),
  );
  const keysByUser = new Map<string, string[]>();
  for (const row of customRows.rows) {
    const keys = keysByUser.get(row.userId) ?? [];
    keys.push(row.permission);
    keysByUser.set(row.userId, keys);
  }
  const holder = (permission: string) => {
    const found = [...keysByUser].filter(([, keys]) => keys.length === 1 && keys[0] === permission);
    if (found.length !== 1) throw new Error(`APPOINTMENT_CUSTOM_HOLDER_AMBIGUOUS ${permission}`);
    return found[0]![0];
  };
  const viewOnly = holder('appointment.view');
  const settingsOnly = holder('booking.settings');
  const createOnly = holder('appointment.create');
  const assignedCustomerKeys = (userId: string) =>
    customers
      .filter((customer) => customer.assigneeRows.some((row) => row.userId === userId))
      .map((customer) => customer.key);
  const make = (
    name: string,
    key: AppointmentActorKey,
    userId: string,
    branches: readonly ('q1' | 'q3')[],
    options: { tenant?: TenantKey; grants?: AppointmentActor['grants'] } = {},
  ): ActorRef => ({
    name,
    tenant: options.tenant ?? 'main',
    userId,
    access: {
      key,
      userId,
      branches,
      assignedCustomerKeys: assignedCustomerKeys(userId),
      ...(options.tenant === undefined ? {} : { tenant: options.tenant }),
      ...(options.grants === undefined ? {} : { grants: options.grants }),
    },
  });
  return [
    make('owner', 'owner', baseId('owner'), ['q1', 'q3']),
    make('managerQ1', 'managerQ1', baseId('manager'), ['q1']),
    make('multi', 'managerQ1', baseId('multi'), ['q1'], {
      grants: { 'appointment.view': 'branch', 'appointment.approve': 'branch' },
    }),
    make('managerQ3', 'managerQ3', q3Manager, ['q3']),
    make('doctor', 'doctor', baseId('doctor'), ['q1', 'q3']),
    make('sale', 'sale', baseId('saleQ1'), ['q1']),
    make('technician', 'technician', baseId('technician'), ['q1']),
    make('viewOnly', 'viewOnly', viewOnly, ['q1'], {
      grants: { 'appointment.view': 'branch' },
    }),
    make('settingsOnly', 'settingsOnly', settingsOnly, ['q1'], {
      grants: { 'booking.settings': 'branch' },
    }),
    make('createOnly', 'createOnly', createOnly, ['q1'], {
      grants: { 'appointment.create': 'branch' },
    }),
    make('foreignOwner', 'owner', cw.senders.b, ['q1', 'q3'], { tenant: 'foreign' }),
  ];
}

async function makeBarrierAppointment(source: BuiltAppointment): Promise<BuiltAppointment> {
  const id = uuidv7();
  await withTenant(tenantId(source.tenant), (tx) =>
    tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,
       starts_at,ends_at,blocked_until)
      SELECT ${id},tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,
        now()+interval '30 days',now()+interval '30 days 30 minutes',now()+interval '30 days 35 minutes'
      FROM appointments WHERE id=${source.id}::uuid`),
  );
  return { ...source, id };
}

beforeAll(async () => {
  customerWorld = await buildCustomerWorld(bindRealtimeHost, parsePermissionsDoc());
  const existing = await withTenant(customerWorld.cw.a.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM users`);
    return rows.map((row) => row.id);
  });
  appointments = await buildAppointmentWorld(customerWorld);
  barrierAppointments = await Promise.all([
    makeBarrierAppointment(built('main', 'pending')),
    makeBarrierAppointment(built('foreign', 'cancelled')),
  ]);
  actors = await resolveActors(existing);
  for (const actor of actors)
    sessions.set(actor.name, await openSession(tenantId(actor.tenant), actor.userId));
  // The main fixture contains all statuses, branch and performer cases; the foreign appointment
  // anchors tenant isolation. The variable is kept to make an empty fixture fail early.
  if (existing.length === 0 || appointments.length < 10)
    throw new Error('APPOINTMENT_WORLD_INCOMPLETE');
  one = await startRealtime({ realtime: OFF });
  two = await startRealtime({ realtime: OFF });
}, 180_000);

beforeEach(async () => {
  conns = [];
  const harnesses = [one, two];
  for (const [index, actor] of actors.entries()) {
    const session = actorSession(actor);
    const h = harnesses[index % harnesses.length]!;
    const host = actor.tenant === 'main' ? customerWorld.cw.a.host : customerWorld.cw.b.host;
    const socket = await connectSocket(h.port, host, session.token);
    const got: Got[] = [];
    socket.onAny((event: string, payload: Record<string, unknown>) => got.push({ event, payload }));
    conns.push({ actor, h, sid: session.sid, socket, got });
  }
  sentinels = [];
  for (const h of harnesses)
    for (const appointment of barrierAppointments) {
      const actor = actors.find((candidate) => candidate.tenant === appointment.tenant)!;
      const session = actorSession(actor);
      const host =
        appointment.tenant === 'main' ? customerWorld.cw.a.host : customerWorld.cw.b.host;
      const socket = await connectSocket(h.port, host, session.token);
      const got: Got[] = [];
      socket.onAny((event: string, payload: Record<string, unknown>) =>
        got.push({ event, payload }),
      );
      sentinels.push({ conn: { actor, h, sid: session.sid, socket, got }, appointment });
    }
});

afterAll(async () => {
  await one?.app.close();
  await two?.app.close();
  redis.disconnect();
  await closeDatabase();
});

describe('appointment recipient table: realtime and notifications', () => {
  it('matches both realtime audiences for every appointment and every actor', async () => {
    const changedRule = APPOINTMENT_RECIPIENT_RULES.find(
      (rule) => rule.channel === 'realtime' && rule.name === 'appointment.changed',
    )!;
    const pendingRule = APPOINTMENT_RECIPIENT_RULES.find(
      (rule) => rule.channel === 'realtime' && rule.name === 'appointments.pending_changed',
    )!;
    for (const appointment of appointments) {
      const pendingBefore = new Map(
        conns.map((conn) => [
          conn.actor.name,
          countEvent(conn, REALTIME_EVENTS.appointmentsPendingChanged),
        ]),
      );
      await publish(appointment);
      await settle();
      for (const conn of conns) {
        const changed = changedCopies(conn, appointment.id);
        const wantChanged = appointmentRecipientMatches(
          changedRule,
          conn.actor.access,
          appointment,
        );
        expect(
          changed,
          `${appointment.tenant}/${appointment.status} ${conn.actor.name} changed`,
        ).toHaveLength(wantChanged ? 1 : 0);
        if (wantChanged)
          expect(changed[0]!.payload).toEqual({
            appointmentId: appointment.id,
            status: appointment.status,
          });
        const pendingCount =
          countEvent(conn, REALTIME_EVENTS.appointmentsPendingChanged) -
          pendingBefore.get(conn.actor.name)!;
        const wantPending = appointmentRecipientMatches(
          pendingRule,
          conn.actor.access,
          appointment,
        );
        expect(
          pendingCount,
          `${appointment.tenant}/${appointment.status} ${conn.actor.name} pending_changed`,
        ).toBe(wantPending ? 1 : 0);
        if (wantPending) {
          const pendingFrames = conn.got.filter(
            (got) => got.event === REALTIME_EVENTS.appointmentsPendingChanged,
          );
          const frame = pendingFrames[pendingFrames.length - 1];
          expect(frame?.payload).toEqual({});
        }
      }
    }
  }, 180_000);

  it('runs appointment.notify and writes exactly the table recipients for all four kinds', async () => {
    const notify = WORKER_REGISTRATIONS.filter((registration) => registration.queue === 'reminder')
      .flatMap((registration) => Object.entries(registration.handlers))
      .find(([key]) => key === 'appointment.notify')?.[1]?.[1] as JobRunner | undefined;
    expect(notify).toBeDefined();
    const cases = [
      ['appointment_pending', built('main', 'pending')],
      ['appointment_pending_overdue', built('main', 'pending')],
      ['appointment_proposal_failed', built('main', 'proposed')],
      ['appointment_assigned', built('main', 'confirmed')],
    ] as const;
    for (const [kind, appointment] of cases) {
      await notify!.run(
        { appointmentId: appointment.id, kind },
        {
          tenantId: customerWorld.cw.a.tenantId,
          jobId: uuidv7(),
          inTenant: (fn) => withTenant(customerWorld.cw.a.tenantId, fn),
          delay: async () => {
            throw new Error('UNEXPECTED_DELAY');
          },
          rateLimit: async () => {
            throw new Error('UNEXPECTED_RATE_LIMIT');
          },
        },
      );
      const rule = APPOINTMENT_RECIPIENT_RULES.find(
        (candidate) => candidate.channel === 'notification' && candidate.name === kind,
      )!;
      const expected = actors
        .filter((actor) => appointmentRecipientMatches(rule, actor.access, appointment))
        .map((actor) => actor.userId)
        .sort();
      const { rows } = await withTenant(customerWorld.cw.a.tenantId, (tx) =>
        tx.execute<{
          userId: string;
          kind: string;
          conversationId: string | null;
          refId: string;
        }>(sql`SELECT user_id::text AS "userId",kind,conversation_id::text AS "conversationId",
            ref_id::text AS "refId" FROM notifications WHERE ref_id=${appointment.id}::uuid AND kind=${kind}`),
      );
      expect(rows.map((row) => row.userId).sort(), `${kind} notification recipient set`).toEqual(
        expected,
      );
      for (const row of rows) {
        expect(row.kind).toBe(kind);
        expect(row.conversationId).toBeNull();
        expect(row.refId).toBe(appointment.id);
      }
    }
  }, 180_000);
});
