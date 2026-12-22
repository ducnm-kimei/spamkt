// S4-16b: expectations are handwritten from permissions.md and appointment-access.ts.
// Route metadata is used only to enumerate mounted routes, never to choose an expected result.
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AppointmentStatus } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { BookingModule } from '../../src/modules/booking/booking.module.js';
import { BrandingStorage } from '../../src/platform/storage/branding-storage.js';
import {
  APPOINTMENT_ROLE_GRANTS,
  appointmentReach,
  transitionAllowed,
  type AppointmentActor,
  type AppointmentActorKey,
  type AppointmentPermission,
  type AppointmentTransition,
  type BuiltAppointment,
} from '../support/appointment-access.js';
import {
  APPOINTMENT_ROUTE_TABLE,
  isAppointmentRoute,
  missingRows,
  staleRows,
  type AppointmentBodyContext,
  type AppointmentRouteRow,
} from '../support/appointment-route-specs.js';
import { buildAppointmentWorld } from '../support/appointment-world.js';
import { buildCustomerWorld, type CustomerWorld } from '../support/customer-world.js';
import { callRoute, discover, type Out, type Row } from '../support/permission-driver.js';
import { addBranch, addRoleHolder, parsePermissionsDoc } from '../support/permission-world.js';
import { send } from '../support/http.js';
import { bindHost, codeOf, json, openSession, startServer } from '../support/session-http.js';

const server = await startServer();
const mounted = discover(server.app);
const rows = mounted.filter(isAppointmentRoute);
const tableRows = Object.entries(APPOINTMENT_ROUTE_TABLE);
const appointmentRoutes = tableRows.filter(
  ([route, spec]) =>
    (spec.kind === 'appointment' || spec.kind === 'transition') &&
    !['GET /appointments', 'GET /appointments/pending-count'].includes(route),
);
const publicRoutes = tableRows.filter(([, spec]) => spec.kind === 'public');
const settingsRoutes = tableRows.filter(([, spec]) => spec.kind === 'settings');
const spaRoutes = ['check-in', 'no-show', 'cancel', 'start', 'complete'] as const;
const ledger: Record<string, unknown>[] = [];
let world: CustomerWorld;
let appointments: BuiltAppointment[];
const copies: BuiltAppointment[] = [];
let public404: Record<string, unknown> | undefined;
interface Actor extends AppointmentActor {
  readonly userId: string;
}
let actors: Actor[];
const tokens = new Map<string, string>();
const services = new Map<string, string>();
const resources = new Map<string, string>();
const day = 86400000;
const future = new Date(Date.now() + 10 * day);
future.setUTCHours(5, 0, 0, 0);
const listingStart = new Date(Date.now() + day).toISOString();
const listingEnd = new Date(Date.parse(listingStart) + 7 * day).toISOString();
const branchId = (a: BuiltAppointment) => tenant(a)[a.branchId];
const tenant = (a: Pick<BuiltAppointment, 'tenant'>) =>
  a.tenant === 'main' ? world.cw.a : world.cw.b;
const customer = (a: BuiltAppointment) => world.customers.find((c) => c.key === a.customerKey)!;
const grants = (a: AppointmentActor) => a.grants ?? APPOINTMENT_ROLE_GRANTS[a.key];
const holds = (a: AppointmentActor, p: AppointmentPermission) => grants(a)[p] !== undefined;
const systemKey = (a: AppointmentActor) => (a.key.startsWith('manager') ? 'manager' : a.key);
// Extra prerequisites from §2: custom actors intentionally hold no customer.view or chat.send.
const hasCustomer = (a: AppointmentActor) =>
  ['owner', 'manager', 'doctor', 'sale', 'technician'].includes(systemKey(a));
const hasChatSend = hasCustomer;
const ok = (status = 200) => ({ status, code: '' });
const denied = { status: 403, code: 'PERMISSION_DENIED' };
const notFound = { status: 404, code: 'NOT_FOUND' };
type Expected = ReturnType<typeof ok>;
const conflict = (code: string): Expected => ({ status: 409, code });
const fromAccess = (access: ReturnType<typeof appointmentReach>): Expected =>
  access === 'ok' ? ok() : access === 'forbidden' ? denied : notFound;

async function tokenOf(actor: Actor) {
  let token = tokens.get(actor.userId);
  if (token === undefined) {
    token = (await openSession(world.cw.a.tenantId, actor.userId)).token;
    tokens.set(actor.userId, token);
  }
  return token;
}

const routeOf = (route: string) => {
  const found = rows.find((r) => r.route === route);
  if (!found) throw new Error(`S4_ROUTE_NOT_MOUNTED ${route}`);
  return found;
};
// callRoute accepts the discovered Row, but only verb/path are used to make the request.
const withPath = (row: Row, path: string): Row => ({ ...row, r: { ...row.r, path } });
const queryPath = (row: Row, query: Record<string, string>) =>
  `${row.r.path}?${new URLSearchParams(query)}`;
const request = async (row: Row, actor: Actor, id?: string, body?: unknown, path = row.r.path) =>
  callRoute(
    server,
    withPath(row, path),
    world.cw.a.host,
    await tokenOf(actor),
    id === undefined ? undefined : { id },
    body,
  );
const context = (a: BuiltAppointment): AppointmentBodyContext => ({
  customerId: customer(a).id,
  branchId: branchId(a),
  serviceId: services.get(a.tenant)!,
  startsAt: future.toISOString(),
  version: 1,
});

function check(route: string, who: string, fixture: string, expected: Expected, actual: Out) {
  ledger.push({
    route,
    who,
    fixture,
    expected,
    actual: { status: actual.status, code: actual.code },
  });
  // Continue the cross-product even when a cell disagrees, so the ledger contains every actor.
  expect
    .soft({ status: actual.status, code: actual.code }, `${route} ${who} ${fixture}`)
    .toEqual(expected);
}

function reachesBranch(actor: Actor, a: BuiltAppointment, p: AppointmentPermission): boolean {
  const scope = grants(actor)[p];
  return (
    a.tenant === 'main' &&
    (scope === 'all' || (scope !== undefined && actor.branches.includes(a.branchId)))
  );
}

function customerReached(actor: Actor, a: BuiltAppointment): boolean {
  if (a.tenant !== 'main') return false;
  if (actor.key === 'owner' || actor.key === 'doctor') return true;
  // S15-06a: the manager holds customer.view at all, so every customer of the tenant is visible.
  if (actor.key.startsWith('manager')) return true;
  return customer(a).assigneeRows.some((r) => r.userId === actor.userId);
}

function createExpected(actor: Actor, a: BuiltAppointment): Expected {
  if (!holds(actor, 'appointment.create')) return denied;
  if (!reachesBranch(actor, a, 'appointment.create')) return notFound;
  if (!hasCustomer(actor)) return denied;
  if (!customerReached(actor, a)) return notFound;
  const scope = grants(actor)['appointment.create'];
  // S15-06b, ADR 0003 M7: `branch` covering the appointment's branch reaches every customer the
  // actor sees through customer.view (whatever the customer's own branches); `assigned` only the
  // actor's assigned customers.
  const inCreate =
    scope === 'all' ||
    (scope === 'branch'
      ? actor.branches.includes(a.branchId)
      : actor.assignedCustomerKeys.includes(a.customerKey));
  return inCreate ? ok() : notFound;
}

// The eight edges are written from brief §8/Q-37, not shared.canTransition or TRANSITION_POLICY.
const sources: Record<AppointmentTransition, readonly AppointmentStatus[]> = {
  confirm: ['pending', 'proposed'],
  propose: ['pending'],
  reject: ['pending'],
  'check-in': ['confirmed'],
  'no-show': ['confirmed'],
  cancel: ['confirmed', 'proposed'],
  start: ['checked_in'],
  complete: ['in_progress'],
};
function appointmentExpected(
  row: Row,
  spec: AppointmentRouteRow,
  actor: Actor,
  a: BuiltAppointment,
): Expected {
  if (row.route === 'POST /appointments') return createExpected(actor, a);
  if (spec.transition) {
    // §5: the functional gate precedes the record lookup, including a foreign id.
    // The cancel function gate is the desk grant; proposal approval is checked only after reach.
    const functional = transitionAllowed(actor, spec.transition, {
      ...a,
      tenant: 'main',
      status: spec.transition === 'cancel' ? 'confirmed' : a.status,
    });
    if (functional === 'forbidden') return denied;
    const access = transitionAllowed(actor, spec.transition, a);
    if (access !== 'ok') return fromAccess(access);
    if (!sources[spec.transition].includes(a.status)) return conflict('INVALID_TRANSITION');
    if (spec.transition === 'confirm' && a.status === 'proposed') return conflict('INVALID_STATE');
    return ok();
  }
  if (row.verb === 'PATCH') {
    const access = transitionAllowed(actor, 'confirm', { ...a, tenant: 'main' });
    if (access === 'forbidden') return denied;
    if (a.tenant !== 'main' || access !== 'ok') return notFound;
    return ['pending', 'confirmed'].includes(a.status) ? ok() : conflict('INVALID_STATE');
  }
  if (!holds(actor, 'appointment.view')) return denied;
  if (row.route === 'POST /appointments/:id/ack') {
    const access = appointmentReach(actor, a);
    if (access !== 'ok') return fromAccess(access);
    if (a.performerKey !== actor.key && a.performerKey !== actor.userId) return notFound;
    return a.status === 'confirmed' ? ok() : conflict('INVALID_STATE');
  }
  return fromAccess(appointmentReach(actor, a));
}

async function release(a: BuiltAppointment, id: string) {
  await withTenant(tenant(a).tenantId, async (tx) => {
    await tx.execute(sql`UPDATE appointment_holds SET released_at=clock_timestamp()
      WHERE appointment_id=${id} AND released_at IS NULL`);
    await tx.execute(sql`UPDATE appointments SET status='cancelled' WHERE id=${id}`);
  });
}

/** Fresh target per cell, same customer/branch/performer/status as the independent fixture.
 * Releasing its occupancy after each cell keeps confirmation/proposal checks independent. */
async function fresh(
  a: BuiltAppointment,
  route: string,
  status = a.status,
): Promise<BuiltAppointment> {
  const id = uuid();
  const start = route.endsWith('/no-show') ? new Date(Date.now() - 3600000) : future;
  const end = new Date(+start + 1800000);
  await withTenant(tenant(a).tenantId, (tx) =>
    tx.execute(sql`INSERT INTO appointments
    (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,
     blocked_until,status,source,created_by,proposed_starts_at,proposed_ends_at,proposed_expires_at)
    SELECT ${id},tenant_id,customer_id,branch_id,service_id,performer_user_id,
      ${resources.get(`${a.tenant}-${a.branchId}`)},${start},${end},${new Date(+end + 300000)},
      ${status},source,created_by,${status === 'proposed' ? start : null},
      ${status === 'proposed' ? end : null},${status === 'proposed' ? new Date(+start + day) : null}
    FROM appointments WHERE id=${a.id}`),
  );
  const built = { ...a, id, status };
  copies.push(built);
  return built;
}

async function appointmentCell(
  row: Row,
  spec: AppointmentRouteRow,
  actor: Actor,
  a: BuiltAppointment,
) {
  const expected = appointmentExpected(row, spec, actor, a);
  const target =
    row.verb === 'GET' || row.route === 'POST /appointments' ? a : await fresh(a, row.route);
  let created: string | undefined;
  try {
    let out: Out;
    if (row.route === 'POST /appointments') {
      // The shared driver has no header argument. Creation requires a real Idempotency-Key;
      // using raw loopback HTTP here prevents a validation error from masquerading as access OK.
      const performer =
        a.performerKey === null
          ? undefined
          : actors.find((actor) => actor.key === a.performerKey)?.userId;
      const reply = await send(
        server.port,
        'POST',
        `${world.cw.a.host}:${server.port}`,
        row.r.path,
        {
          body: JSON.stringify({
            ...(spec.body!(context(a)) as object),
            performerUserId: performer,
          }),
          headers: { authorization: `Bearer ${await tokenOf(actor)}`, 'idempotency-key': uuid() },
        },
      );
      out = {
        status: reply.status,
        code: reply.status >= 400 ? codeOf(reply).slice(4) : '',
        text: reply.text,
      };
      if (out.status === 200) {
        created = String(json(out.text).id);
        copies.push({ ...a, id: created, status: 'pending', tenant: 'main' });
      }
    } else {
      out = await request(row, actor, target.id, spec.body?.(context(target)));
    }
    check(
      row.route,
      actor.key,
      `${a.tenant}/${a.branchId}/${a.customerKey}/${a.performerKey}/${a.status}`,
      expected,
      out,
    );
  } finally {
    if (target !== a) await release(target, target.id);
    if (created) await release({ ...a, tenant: 'main' }, created);
  }
}

beforeAll(async () => {
  // S28-05: STORAGE_* is unset on the test host, so an unmocked createPortalUpload would 503
  // (STORAGE_UNAVAILABLE) on POST /services/image-uploads. With the spy the cell is a
  // deterministic 200; only createPortalUpload is reached (`:id/image` fails the key check first).
  const storage = server.app.select(BookingModule).get(BrandingStorage, { strict: true });
  vi.spyOn(storage, 'available', 'get').mockReturnValue(true);
  vi.spyOn(storage, 'createPortalUpload').mockImplementation(async (tenantId) => ({
    url: 'https://upload.invalid/',
    fields: {},
    uploadKey: `tenants/${tenantId}/portal/uploads/${uuid()}`,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  }));
  world = await buildCustomerWorld(bindHost, parsePermissionsDoc());
  const previous = await withTenant(world.cw.a.tenantId, (tx) =>
    tx.execute<{ id: string }>(sql`SELECT id FROM users`),
  );
  appointments = await buildAppointmentWorld(world);
  // S4-16a does not return custom actor ids. Resolve only the NEW holders' fixture wiring;
  // no permission read here supplies any expected scope or status.
  const added = await withTenant(world.cw.a.tenantId, (tx) =>
    tx.execute<{
      userId: string;
      permission: string;
    }>(sql`SELECT u.user_id::text AS "userId", p.permission_key AS permission
    FROM user_branch_roles u JOIN role_permissions p ON p.tenant_id=u.tenant_id AND p.role_id=u.role_id
    WHERE NOT (u.user_id = ANY(${sql.param(previous.rows.map((r) => r.id))}::uuid[]))`),
  );
  const customId = (p: string) => {
    const ids = [...new Set(added.rows.filter((r) => r.permission === p).map((r) => r.userId))];
    // Exclude the new manager, who holds multiple grants.
    const single = ids.filter((id) => added.rows.filter((r) => r.userId === id).length === 1);
    if (single.length !== 1) throw new Error(`APPOINTMENT_ACTOR_AMBIGUOUS ${p}`);
    return single[0]!;
  };
  const managerIds = [
    ...new Set(
      added.rows.filter((r) => r.permission === 'appointment.approve').map((r) => r.userId),
    ),
  ];
  if (managerIds.length !== 1) throw new Error('APPOINTMENT_MANAGER_AMBIGUOUS');
  const base = (key: string) => world.cw.actors.find((a) => a.key === key)!.userId;
  const ids: Record<AppointmentActorKey, string> = {
    owner: base('owner'),
    managerQ1: base('manager'),
    managerQ3: managerIds[0]!,
    doctor: base('doctor'),
    sale: base('saleQ1'),
    technician: base('technician'),
    viewOnly: customId('appointment.view'),
    settingsOnly: customId('booking.settings'),
    createOnly: customId('appointment.create'),
  };
  actors = (Object.keys(ids) as AppointmentActorKey[]).map((key): Actor => ({
    key,
    userId: ids[key],
    branches:
      key === 'owner' || key === 'doctor' ? ['q1', 'q3'] : key === 'managerQ3' ? ['q3'] : ['q1'],
    assignedCustomerKeys: world.customers
      .filter((c) => c.assigneeRows.some((r) => r.userId === ids[key]))
      .map((c) => c.key),
  }));
  for (const which of ['main', 'foreign'] as const) {
    const t = tenant({ tenant: which });
    await withTenant(t.tenantId, async (tx) => {
      const service = (
        await tx.execute<{ id: string }>(
          sql`SELECT service_id::text AS id FROM appointments LIMIT 1`,
        )
      ).rows[0]!.id;
      services.set(which, service);
      for (const loc of (which === 'main' ? ['q1', 'q3'] : ['q1']) as ('q1' | 'q3')[]) {
        const resource = uuid();
        resources.set(`${which}-${loc}`, resource);
        await tx.execute(
          sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind) VALUES (${resource},${t.tenantId},${t[loc]},'Matrix room','room')`,
        );
        // q1 is the provisioned first branch: it already has the default frame (S16-02a, 0088).
        await tx.execute(sql`INSERT INTO branch_booking_settings(tenant_id,branch_id,min_lead_minutes,max_advance_days,slot_step_minutes)
          VALUES (${t.tenantId},${t[loc]},0,90,15) ON CONFLICT (tenant_id,branch_id)
          DO UPDATE SET min_lead_minutes = 0, max_advance_days = 90, slot_step_minutes = 15`);
        await tx.execute(sql`DELETE FROM branch_opening_hours WHERE branch_id = ${t[loc]}`);
        for (let weekday = 1; weekday <= 7; weekday++) {
          await tx.execute(sql`INSERT INTO branch_opening_hours(tenant_id,branch_id,weekday,opens_at,closes_at)
            VALUES (${t.tenantId},${t[loc]},${weekday},'00:00','23:00')`);
        }
      }
    });
  }
}, 180000);

afterAll(async () => {
  const file = process.env.APPOINTMENT_MATRIX_OUT;
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(ledger, null, 2));
  }
  await server.app.close();
  await closeDatabase();
});

describe('S4 route coverage checker', () => {
  it('every mounted S4 route has a row, and every row is mounted', () => {
    expect(missingRows(mounted)).toEqual([]);
    expect(staleRows(mounted)).toEqual([]);
    expect(rows.length).toBe(Object.keys(APPOINTMENT_ROUTE_TABLE).length);
  });
  it('reports a newly mounted appointment route by name', () => {
    expect(missingRows([{ route: 'GET /appointments/new-thing', access: 'permission' }])).toEqual([
      'GET /appointments/new-thing',
    ]);
  });

  it('reports a stale row and ignores routes outside S4', () => {
    expect(missingRows([{ route: 'GET /customers', access: 'permission' }])).toEqual([]);
    expect(staleRows([], { 'GET /appointments/gone': {} })).toEqual(['GET /appointments/gone']);
  });
});

describe.each(appointmentRoutes)('%s', (route, spec) => {
  it('every actor × fixture: function permission, branch, assignee, performer and tenant', async () => {
    for (const actor of actors) {
      for (const a of appointments) await appointmentCell(routeOf(route), spec, actor, a);
    }
  }, 300000);
});

describe('Q-40 spa transitions (valid source states)', () => {
  it('proposed cancellation requires approval: create-only grants cannot cancel a proposal', async () => {
    const route = 'POST /appointments/:id/cancel';
    const spec = APPOINTMENT_ROUTE_TABLE[route]!;
    for (const actor of actors) {
      for (const a of places()) {
        if (a.tenant === 'foreign') {
          // The foreign fixture has no performer, so cannot be copied into proposed status.
          // Its UUID remains hidden before the source-state policy can be inspected.
          const proposed = { ...a, status: 'proposed' as const };
          check(
            route,
            actor.key,
            'foreign/proposed',
            appointmentExpected(routeOf(route), spec, actor, proposed),
            await request(routeOf(route), actor, a.id, spec.body!(context(a))),
          );
          continue;
        }
        await appointmentCell(routeOf(route), spec, actor, { ...a, status: 'proposed' });
      }
    }
  }, 120000);
  it.each(spaRoutes)(
    '%s',
    async (transition) => {
      const route = `POST /appointments/:id/${transition}`;
      const spec = APPOINTMENT_ROUTE_TABLE[route]!;
      const assigned = appointments.find(
        (a) =>
          a.tenant === 'main' &&
          a.customerKey === 'c-q1-mine-saleQ1' &&
          a.performerKey === 'technician',
      )!;
      const other = appointments.find(
        (a) =>
          a.tenant === 'main' &&
          a.customerKey === assigned.customerKey &&
          a.performerKey === 'owner',
      )!;
      const source = sources[transition][0]!;
      for (const key of ['sale', 'technician', 'createOnly'] as const) {
        const actor = actors.find((a) => a.key === key)!;
        await appointmentCell(routeOf(route), spec, actor, { ...assigned, status: source });
        if (key === 'technician' && (transition === 'start' || transition === 'complete')) {
          await appointmentCell(routeOf(route), spec, actor, { ...other, status: source });
        }
      }
    },
    120000,
  );
});

describe('S4 lists, counters and availability', () => {
  const lists = ['GET /appointments', 'GET /appointments/pending-count'];
  it.each(lists)(
    '%s: visible fixtures only, including empty lists',
    async (route) => {
      const row = routeOf(route);
      for (const actor of actors) {
        const permitted =
          holds(actor, 'appointment.view') &&
          (route !== 'GET /appointments/pending-count' || holds(actor, 'appointment.approve'));
        const path =
          route === 'GET /appointments'
            ? queryPath(row, { from: listingStart, to: listingEnd })
            : row.r.path;
        const out = await request(row, actor, undefined, undefined, path);
        check(route, actor.key, '*', permitted ? ok() : denied, out);
        if (!permitted || out.status !== 200) continue;
        const visible = appointments.filter((a) => appointmentReach(actor, a) === 'ok');
        if (route === 'GET /appointments') {
          const items = json(out.text).items as { id: string }[];
          expect(items.map((a) => a.id).sort(), actor.key).toEqual(visible.map((a) => a.id).sort());
        } else {
          expect(json(out.text).count, actor.key).toBe(
            visible.filter(
              (a) => a.status === 'pending' && transitionAllowed(actor, 'confirm', a) === 'ok',
            ).length,
          );
        }
      }
    },
    120000,
  );

  it('availability checks create/approve, then the requested branch and tenant', async () => {
    const row = routeOf('GET /appointments/availability');
    for (const actor of actors) {
      for (const a of places()) {
        const permitted = holds(actor, 'appointment.create') || holds(actor, 'appointment.approve');
        const covered =
          reachesBranch(actor, a, 'appointment.create') ||
          reachesBranch(actor, a, 'appointment.approve');
        const path = queryPath(row, {
          branchId: branchId(a),
          serviceId: services.get(a.tenant)!,
          date: future.toISOString().slice(0, 10),
        });
        const out = await request(row, actor, undefined, undefined, path);
        check(
          row.route,
          actor.key,
          `${a.tenant}/${a.branchId}`,
          permitted ? (covered ? ok() : notFound) : denied,
          out,
        );
      }
    }
  }, 120000);

  it('viewOnly sees an empty branch; managerQ3 cannot list Q1 appointments', async () => {
    const row = routeOf('GET /appointments');
    const view = actors.find((a) => a.key === 'viewOnly')!;
    const emptyBranch = await addBranch(world.cw.a);
    await withTenant(world.cw.a.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,branch_id,role_id)
        SELECT ${uuid()},tenant_id,user_id,${emptyBranch},role_id
        FROM user_branch_roles WHERE user_id=${view.userId} LIMIT 1`);
    });
    try {
      await server.app.get(PermissionCache).invalidate(world.cw.a.tenantId, [view.userId]);
      const empty = await request(
        row,
        view,
        undefined,
        undefined,
        queryPath(row, { branchId: emptyBranch }),
      );
      check(row.route, view.key, 'empty branch', ok(), empty);
      expect(json(empty.text).items).toEqual([]);
    } finally {
      await withTenant(world.cw.a.tenantId, async (tx) => {
        await lockRbacRevision(tx);
        await tx.execute(sql`DELETE FROM user_branch_roles
          WHERE user_id=${view.userId} AND branch_id=${emptyBranch}`);
      });
      await server.app.get(PermissionCache).invalidate(world.cw.a.tenantId, [view.userId]);
    }
    const manager = actors.find((a) => a.key === 'managerQ3')!;
    const outside = await request(
      row,
      manager,
      undefined,
      undefined,
      queryPath(row, { branchId: world.cw.a.q1, from: listingStart, to: listingEnd }),
    );
    check(row.route, manager.key, 'other branch only', ok(), outside);
    expect(json(outside.text).items).toEqual([]);
  });
});

function places(): BuiltAppointment[] {
  return [
    appointments.find((a) => a.tenant === 'main' && a.branchId === 'q1')!,
    appointments.find((a) => a.tenant === 'main' && a.branchId === 'q3')!,
    appointments.find((a) => a.tenant === 'foreign')!,
  ];
}

describe('GET /customers/:id/appointments', () => {
  it('requires both functions, scopes the customer, and filters appointments by their own model', async () => {
    const row = routeOf('GET /customers/:id/appointments');
    for (const actor of actors) {
      for (const a of [...new Map(appointments.map((p) => [p.customerKey, p])).values()]) {
        const permitted = holds(actor, 'appointment.view') && hasCustomer(actor);
        const expected = !permitted ? denied : customerReached(actor, a) ? ok() : notFound;
        const out = await request(
          row,
          actor,
          customer(a).id,
          undefined,
          queryPath(row, { limit: '50' }),
        );
        check(row.route, actor.key, a.customerKey, expected, out);
        if (expected.status === 200 && out.status === 200) {
          const actual = (json(out.text).items as { id: string }[]).map((item) => item.id);
          let cursor = json(out.text).nextCursor as string | null;
          let pages = 1;
          while (cursor !== null) {
            if (++pages > 100) throw new Error('APPOINTMENT_CUSTOMER_PAGINATION_LOOP');
            const next = await request(
              row,
              actor,
              customer(a).id,
              undefined,
              queryPath(row, { limit: '50', cursor }),
            );
            expect(next.status).toBe(200);
            actual.push(...(json(next.text).items as { id: string }[]).map((item) => item.id));
            cursor = json(next.text).nextCursor as string | null;
          }
          const wanted = [...appointments, ...copies]
            .filter((p) => p.customerKey === a.customerKey && appointmentReach(actor, p) === 'ok')
            .map((p) => p.id)
            .sort();
          expect(actual.sort(), `${actor.key} ${a.customerKey}`).toEqual(wanted);
        }
      }
    }
  }, 180000);
});

describe('foreign appointment UUID', () => {
  it('the main-tenant owner receives the same 404 as for an unknown UUID', async () => {
    const owner = actors.find((a) => a.key === 'owner')!;
    const foreign = appointments.find((a) => a.tenant === 'foreign')!;
    const row = routeOf('GET /appointments/:id');
    const bodies: Record<string, unknown>[] = [];
    const targets = [
      ['foreign tenant', foreign.id],
      ['unknown', uuid()],
    ] as const;
    for (const [label, id] of targets) {
      const out = await request(row, owner, id);
      check(row.route, owner.key, label, fromAccess(appointmentReach(owner, foreign)), out);
      const body = { ...json(out.text) };
      delete body.requestId;
      bodies.push(body);
    }
    expect(bodies[0]).toEqual(bodies[1]);
  });
});

describe('POST /conversations/:id/booking-link', () => {
  it('booking-link response status for every actor × customer/branch/tenant', async () => {
    const row = routeOf('POST /conversations/:id/booking-link');
    const spec = APPOINTMENT_ROUTE_TABLE[row.route]!;
    await withTenant(world.cw.a.tenantId, (tx) =>
      tx.execute(sql`UPDATE tenants
      SET settings=jsonb_set(settings,'{booking}',${JSON.stringify({ publicEnabled: true, consentTextVersion: 'v1' })}::jsonb)
      WHERE id=${world.cw.a.tenantId}`),
    );
    for (const actor of actors) {
      for (const a of appointments) {
        const t = tenant(a);
        const id = uuid();
        await withTenant(t.tenantId, async (tx) => {
          const account =
            a.tenant === 'main' ? world.cw.accounts.a[a.branchId] : world.cw.accounts.b.q1;
          await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
            VALUES (${id},${t.tenantId},${account},${branchId(a)},'user',${id},${customer(a).id},'new',now(),now())`);
        });
        const expected =
          !holds(actor, 'appointment.create') || !hasCustomer(actor) || !hasChatSend(actor)
            ? denied
            : createExpected(actor, a);
        const out = await request(row, actor, id, spec.body!(context(a)));
        check(
          row.route,
          actor.key,
          `${a.tenant}/${a.branchId}/${a.customerKey}`,
          expected.status === 200 ? ok(201) : expected,
          out,
        );
      }
    }
  }, 180000);
});

describe('anonymous S4 public routes', () => {
  it.each(publicRoutes)('%s: uniform unusable-token 404', async (route) => {
    const row = routeOf(route);
    const bodies: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const path = row.r.path.replace(':token', randomBytes(32).toString('base64url'));
      const out = await callRoute(
        server,
        withPath(row, path),
        world.cw.a.host,
        undefined,
        undefined,
        undefined,
      );
      check(
        route,
        'anonymous',
        'unknown token',
        { status: 404, code: 'BOOKING_LINK_INVALID' },
        out,
      );
      const body = { ...json(out.text) };
      delete body.requestId;
      bodies.push(body);
      public404 ??= body;
      expect(body).toEqual(public404);
    }
    expect(bodies[0]).toEqual(bodies[1]);
  });
});

describe('permission revoked between requests', () => {
  it('clears the cache after revocation and refuses the same session with 403', async () => {
    const actor = actors.find((a) => a.key === 'viewOnly')!;
    const a = places()[0]!;
    const row = routeOf('GET /appointments/:id');
    await tokenOf(actor); // Both requests below reuse this session.
    check(row.route, actor.key, 'before revoke', ok(), await request(row, actor, a.id));
    const removed = await withTenant(world.cw.a.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      const role = (
        await tx.execute<{ id: string }>(sql`SELECT role_id::text AS id
          FROM user_branch_roles WHERE user_id=${actor.userId}`)
      ).rows[0]!.id;
      const grant = (
        await tx.execute<{ scope: string }>(sql`DELETE FROM role_permissions
          WHERE role_id=${role} AND permission_key='appointment.view' RETURNING scope`)
      ).rows[0];
      if (!grant) throw new Error('APPOINTMENT_VIEW_GRANT_MISSING');
      return { roleId: role, scope: grant.scope };
    });
    try {
      expect(
        await server.app.get(PermissionCache).invalidate(world.cw.a.tenantId, [actor.userId]),
      ).toBe(true);
      const revoked: Actor = { ...actor, grants: {} };
      check(
        row.route,
        actor.key,
        'after revoke',
        fromAccess(appointmentReach(revoked, a)),
        await request(row, actor, a.id),
      );
    } finally {
      await withTenant(world.cw.a.tenantId, async (tx) => {
        await lockRbacRevision(tx);
        await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
          VALUES (${world.cw.a.tenantId},${removed.roleId},'appointment.view',${removed.scope})`);
      });
      await server.app.get(PermissionCache).invalidate(world.cw.a.tenantId, [actor.userId]);
    }
  });
});

function settingsExpected(route: string, actor: Actor, a: BuiltAppointment): Expected {
  const catalogRead = route === 'GET /services' || route === 'GET /branches/:branchId/services';
  const permitted = catalogRead
    ? ['booking.settings', 'appointment.view', 'appointment.create'].some((p) =>
        holds(actor, p as AppointmentPermission),
      )
    : holds(actor, 'booking.settings');
  if (!permitted) return denied;
  const allWrite =
    route === 'PATCH /tenant/booking' ||
    route === 'POST /services' ||
    route === 'PATCH /services/:id' ||
    route === 'POST /services/image-uploads' ||
    route === 'POST /services/:id/image' ||
    route === 'POST /services/:id/image/remove';
  if (allWrite && grants(actor)['booking.settings'] !== 'all') return denied;
  // S28-02b: a settings-wide write with no record; @HttpCode(200), not the 201 of POST /services.
  if (route === 'POST /services/image-uploads') return ok(200);
  if (
    route.startsWith('GET /tenant/') ||
    route === 'PATCH /tenant/booking' ||
    route === 'GET /services' ||
    route === 'POST /services'
  )
    return ok(route.startsWith('POST ') ? 201 : 200);
  if (a.tenant !== 'main') return notFound;
  // S28-02b: `uploadKey: 'x'` fails the key check (after scope, row and version gates) with 400;
  // remove is a no-op 200 on an imageless row, no audit row.
  if (route === 'POST /services/:id/image') return { status: 400, code: 'SERVICE_IMAGE_INVALID' };
  if (route === 'POST /services/:id/image/remove') return ok();
  if (route === 'PATCH /services/:id') return ok();
  const covered =
    reachesBranch(actor, a, 'booking.settings') ||
    (catalogRead &&
      (reachesBranch(actor, a, 'appointment.view') ||
        reachesBranch(actor, a, 'appointment.create')));
  return covered ? ok(route.startsWith('POST ') ? 201 : 200) : notFound;
}

// Settings run last: their writes deliberately replace hours/skills, so they use fresh catalogue
// and resource rows and a fresh staff holder, leaving no dependency on appointment availability.
describe('S4 settings: branch scope versus tenant-wide all scope', () => {
  it.each(settingsRoutes)(
    '%s × actor × branch/tenant',
    async (route, spec) => {
      const row = routeOf(route);
      const global = [
        'GET /tenant/booking',
        'PATCH /tenant/booking',
        'GET /services',
        'POST /services',
        'POST /services/image-uploads',
      ].includes(route);
      for (const actor of actors) {
        for (const a of global ? [places()[0]!] : places()) {
          const c = { ...context(a) };
          const t = tenant(a);
          const id = uuid();
          const resourceId = uuid();
          let userId = uuid();
          await withTenant(t.tenantId, async (tx) => {
            if (
              route === 'PATCH /services/:id' ||
              route === 'POST /services/:id/image' ||
              route === 'POST /services/:id/image/remove'
            ) {
              await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
              VALUES (${id},${t.tenantId},${`Matrix ${id}`},30)`);
            }
            if (route.includes(':resourceId')) {
              await tx.execute(sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind)
              VALUES (${resourceId},${t.tenantId},${branchId(a)},${`Matrix ${resourceId}`},'room')`);
            }
            if (route === 'PUT /branches/:branchId/booking-settings') {
              c.version =
                (
                  await tx.execute<{ version: number }>(sql`SELECT version
                  FROM branch_booking_settings WHERE branch_id=${branchId(a)}`)
                ).rows[0]?.version ?? 0;
            }
          });
          if (route.includes(':userId'))
            userId = await addRoleHolder(t, t.roleIds.sale, a.branchId);
          const path = row.r.path
            .replace(':branchId', branchId(a))
            .replace(':serviceId', c.serviceId)
            .replace(':resourceId', resourceId)
            .replace(':userId', userId);
          const out = await request(row, actor, id, spec.body?.(c), path);
          check(
            route,
            actor.key,
            `${a.tenant}/${a.branchId}`,
            settingsExpected(route, actor, a),
            out,
          );
        }
      }
    },
    180000,
  );
});
