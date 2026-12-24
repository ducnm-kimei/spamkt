// S30-02a; permissions.md §7.2 item 2, §7.3; CLAUDE.md invariants 1, 2, 3, 8. POST
// /customers/:id/walk-in over real HTTP, guards, spa_app and RLS. The start time is fixed per test,
// each on its own day, so the suite does not depend on the hour it runs at. A refused call writes
// nothing. No external service.
import type { AddressInfo } from 'node:net';
import { PLAN_FEATURE_CUSTOMER_APP, type Permission, type PermissionScope } from '@spamkt/shared';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { AppointmentWalkInService } from '../../src/modules/booking/appointment-walk-in.service.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { type SignedIn, signedIn } from '../support/session-http.js';
import { fixture, json, sql, uuid, withTenant } from './appointments-write.fixture.js';

const DAY = 86_400_000;
const MINUTE = 60_000;
/** Minutes from the fixture start (12:00 in Vietnam) to 22:50 and 23:30; the branch closes 23:00. */
const [AT_2250, AT_2330] = [650 * MINUTE, 690 * MINUTE];
const flag = { overrideOverlap: true, overrideReasonCode: 'customer_request' } as const;

let f: Awaited<ReturnType<typeof fixture>>;
let foreignBranch: string;
/** A room for two next to the fixture room for one, so a busy performer is the only conflict. */
let double: string;
let day = 0;
let at: Date;

const rows = <T extends Record<string, unknown>>(query: SQL) =>
  withTenant(f.tenant, async (tx) => (await tx.execute<T>(query)).rows);
/** The server clock of the next walk-ins. */
const setClock = (next: Date) => {
  at = next;
  Object.assign(f.app.get(AppointmentWalkInService, { strict: false }), {
    startsAt: () => Promise.resolve(next),
  });
};
/** Noon (plus `offsetMs`) of a day no other case uses. */
const nextDay = (offsetMs = 0) => {
  day += 1;
  setClock(new Date(Date.parse(f.body.startsAt) + day * DAY + offsetMs));
};
/** The Vietnam calendar date of the clock. */
const localDate = () => new Date(at.getTime() + 7 * 60 * MINUTE).toISOString().slice(0, 10);

const bodyOf = (over: Record<string, unknown> = {}) => ({
  branchId: f.branch,
  serviceId: f.service,
  finish: 'start',
  ...over,
});
function walkIn(
  actor: Pick<SignedIn, 'token'>,
  customerId: string,
  body: unknown,
  options: { key?: string | undefined; host?: string } = {},
) {
  const port = (f.app.getHttpServer().address() as AddressInfo).port;
  const key = 'key' in options ? options.key : uuid();
  return send(
    port,
    'POST',
    `${options.host ?? 'write'}.spa.localhost:${port}`,
    `/customers/${customerId}/walk-in`,
    {
      body: JSON.stringify(body),
      headers: { authorization: `Bearer ${actor.token}`, 'idempotency-key': key },
    },
  );
}
type Reply = Awaited<ReturnType<typeof walkIn>>;
const made = (reply: Reply) => {
  expect(reply.status, reply.text).toBe(200);
  return json(reply.text) as { id: string; status: string };
};
const failure = (reply: Reply) => [reply.status, json(reply.text).code];

async function counts() {
  const [row] = await rows<Record<string, number>>(sql`SELECT
    (SELECT count(*)::int FROM appointments) AS appointments,
    (SELECT count(*)::int FROM appointment_status_history) AS history,
    (SELECT count(*)::int FROM customer_package_usages) AS usages,
    (SELECT count(*)::int FROM audit_logs) AS audits,
    (SELECT count(*)::int FROM outbox_events) AS outbox`);
  return row!;
}
/** The call fails with `expected` and writes nothing at all. */
async function refused(run: () => Promise<Reply>, expected: [number, string]) {
  const before = await counts();
  expect(failure(await run())).toEqual(expected);
  expect(await counts()).toEqual(before);
}
const DENIED: [number, string] = [403, 'PERMISSION_DENIED'];
const MISSING: [number, string] = [404, 'NOT_FOUND'];
const BAD: [number, string] = [422, 'BAD_REQUEST'];
const TAKEN: [number, string] = [409, 'SLOT_TAKEN'];
const CLOSED: [number, string] = [409, 'OUTSIDE_OPENING_HOURS'];
const OFF_SHIFT: [number, string] = [409, 'PERFORMER_OFF_SHIFT'];

async function newCustomer() {
  const id = uuid();
  await rows(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${f.tenant}, 'manual')`,
  );
  return id;
}
/** An active package of five sessions; returns its line. */
async function pack(customerId: string) {
  const [id, itemId] = [uuid(), uuid()];
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_packages
      (id, tenant_id, customer_id, title, expires_on, created_by, kind)
      VALUES (${id}, ${f.tenant}, ${customerId}, 'Package',
        (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30,
        ${f.actors.owner.userId}, 'sessions')`);
    await tx.execute(sql`INSERT INTO customer_package_items
      (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${itemId}, ${f.tenant}, ${id}, ${f.service}, 5)`);
  });
  return itemId;
}
/** A signed-in user whose only role holds `grants`; `branchId` null is chain-wide. */
async function staffWith(
  grants: Partial<Record<Permission, PermissionScope>>,
  branchId: string | null = null,
) {
  const user = await signedIn(f.tenant, 'Desk');
  const roleId = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`INSERT INTO roles (id, tenant_id, name) VALUES (${roleId}, ${f.tenant}, ${roleId})`,
    );
    for (const [key, scope] of Object.entries(grants))
      await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        VALUES (${f.tenant}, ${roleId}, ${key}, ${scope})`);
    await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
      VALUES (${uuid()}, ${f.tenant}, ${user.userId}, ${roleId}, ${branchId}::uuid)`);
  });
  return user;
}
const auditsOf = (id: string) =>
  rows<{ action: string; after: unknown }>(sql`SELECT action, after FROM audit_logs
    WHERE object_id = ${id}::uuid AND action IN
      ('appointment.created', 'appointment.walk_in_created', 'appointment.overlap_override')
    ORDER BY action`);
/** A confirmed appointment of the pinned performer at the clock's time. */
async function booked(over: Record<string, unknown> = {}) {
  const reply = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt: at.toISOString(),
    status: 'confirmed',
    ...over,
  });
  return made(reply).id;
}

async function withPolicy(value: 'block' | 'staff_override', run: () => Promise<void>) {
  const set = (policy: string) =>
    rows(sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking',
      coalesce(settings->'booking', '{}'::jsonb)
        || jsonb_build_object('overlapPolicy', ${policy}::text))`);
  await set(value);
  try {
    await run();
  } finally {
    await set('block');
  }
}
async function withShifts(run: () => Promise<void>) {
  const set = (enabled: boolean) =>
    rows(sql`UPDATE branch_booking_settings SET use_shifts = ${enabled}
      WHERE branch_id = ${f.branch}`);
  await set(true);
  try {
    await run();
  } finally {
    await set(false);
  }
}
/** A shift of the fixture performer around the clock's time. */
const addShift = () =>
  rows(sql`INSERT INTO shifts
    (id, tenant_id, branch_id, user_id, work_date, starts_at, ends_at, created_by, version)
    VALUES (${uuid()}, ${f.tenant}, ${f.branch}, ${f.actors.staff.userId}, ${localDate()}::date,
      ${new Date(at.getTime() - 120 * MINUTE)}, ${new Date(at.getTime() + 120 * MINUTE)},
      ${f.actors.owner.userId}, 1)`);

beforeAll(async () => {
  f = await fixture();
  const planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP] });
  await insertSubscription(f.tenant, { planId, branchQuota: 3, userQuota: 10 });
  foreignBranch = await withTenant(
    f.foreignTenant,
    async (tx) => (await tx.execute<{ id: string }>(sql`SELECT id FROM branches`)).rows[0]!.id,
  );
  double = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO resources (id, tenant_id, branch_id, name, kind, capacity)
      VALUES (${double}, ${f.tenant}, ${f.branch}, 'Double room', 'room', 2)`);
    // A second qualified performer in the branch.
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${f.tenant}, ${f.branch}, ${f.actors.sale.userId})`);
    await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
      VALUES (${f.tenant}, ${f.branch}, ${f.actors.sale.userId}, ${f.service})`);
  });
}, 60_000);
afterAll(async () => {
  await f?.close();
});
beforeEach(() => nextDay());

describe('the appointment', () => {
  it.each([
    ['start', 'in_progress'],
    ['complete', 'completed'],
  ])('finish %s answers 200 %s with one walk-in audit', async (finish, status) => {
    const reply = await walkIn(f.actors.owner, await newCustomer(), bodyOf({ finish }));
    const appointment = made(reply);
    expect(appointment.status).toBe(status);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(await auditsOf(appointment.id)).toEqual([
      { action: 'appointment.walk_in_created', after: { finish } },
    ]);
  });

  it('charges the chosen package line once and names it in the audit', async () => {
    const customerId = await newCustomer();
    const customerPackageItemId = await pack(customerId);
    const { id } = made(
      await walkIn(
        f.actors.owner,
        customerId,
        bodyOf({ finish: 'complete', customerPackageItemId }),
      ),
    );
    expect(
      await rows(sql`SELECT package_item_id AS item, kind FROM customer_package_usages
        WHERE appointment_id = ${id}`),
    ).toEqual([{ item: customerPackageItemId, kind: 'auto' }]);
    expect(await auditsOf(id)).toEqual([
      {
        action: 'appointment.walk_in_created',
        after: { finish: 'complete', customerPackageItemId },
      },
    ]);
  });
});

describe('permissions', () => {
  const DESK = {
    'appointment.create': 'all',
    'appointment.approve': 'all',
    'customer.view': 'all',
  } as const;

  it('answers 403 when a permission is missing', async () => {
    const cases = {
      staff: 'no appointment.create',
      noAccess: 'no permission',
      createOnly: 'no customer.view',
      sale: 'the customer is assigned, but no appointment.approve',
    } as const;
    for (const key of Object.keys(cases) as (keyof typeof cases)[])
      await refused(() => walkIn(f.actors[key], f.customer, bodyOf()), DENIED);
  });

  it('asks for customer.package only when a line is chosen', async () => {
    const desk = await staffWith(DESK);
    const customerId = await newCustomer();
    const customerPackageItemId = await pack(customerId);
    await refused(() => walkIn(desk, customerId, bodyOf({ customerPackageItemId })), DENIED);
    made(await walkIn(desk, customerId, bodyOf()));
  });

  it('a branch role reaches a customer without history who it sees chain-wide', async () => {
    const desk = await staffWith(
      { 'appointment.create': 'branch', 'appointment.approve': 'branch', 'customer.view': 'all' },
      f.branch,
    );
    made(await walkIn(desk, await newCustomer(), bodyOf()));
  });

  it('answers 404 outside the scope', async () => {
    const desk = await staffWith(
      {
        'appointment.create': 'branch',
        'appointment.approve': 'branch',
        'customer.view': 'branch',
      },
      f.branch,
    );
    const customerId = await newCustomer();
    await refused(() => walkIn(desk, customerId, bodyOf()), MISSING);
    // The manager works at the other branch only.
    await refused(() => walkIn(f.actors.manager, f.customer, bodyOf()), MISSING);
  });

  it('answers 404 for another tenant and for a malformed id', async () => {
    const { owner, foreign } = f.actors;
    await refused(() => walkIn(owner, f.foreignCustomer, bodyOf()), MISSING);
    await refused(() => walkIn(owner, f.customer, bodyOf({ branchId: foreignBranch })), MISSING);
    await refused(() => walkIn(foreign, f.customer, bodyOf(), { host: 'foreign' }), MISSING);
    await refused(() => walkIn(owner, 'not-a-uuid', bodyOf()), MISSING);
  });

  it('answers 403 as soon as the role is revoked', async () => {
    const desk = await staffWith(DESK);
    const customerId = await newCustomer();
    made(await walkIn(desk, customerId, bodyOf()));
    nextDay();
    await rows(sql`DELETE FROM user_branch_roles WHERE user_id = ${desk.userId}`);
    await refused(() => walkIn(desk, customerId, bodyOf()), DENIED);
  });
});

describe('opening hours, shifts and rooms', () => {
  it.each([
    ['after closing', AT_2330],
    ['when the treatment would end after closing', AT_2250],
  ])('is OUTSIDE_OPENING_HOURS %s', async (_name, offset) => {
    nextDay(offset);
    await refused(() => walkIn(f.actors.owner, f.customer, bodyOf()), CLOSED);
  });

  it('is OUTSIDE_OPENING_HOURS after closing even with the override', async () => {
    nextDay(AT_2330);
    await withPolicy('staff_override', () =>
      refused(() => walkIn(f.actors.owner, f.customer, bodyOf(flag)), CLOSED),
    );
  });

  it('is OUTSIDE_OPENING_HOURS on a closed day', async () => {
    await rows(sql`INSERT INTO branch_closures (id, tenant_id, branch_id, closed_on)
      VALUES (${uuid()}, ${f.tenant}, ${f.branch}, ${localDate()}::date)`);
    try {
      await refused(() => walkIn(f.actors.owner, f.customer, bodyOf()), CLOSED);
    } finally {
      await rows(sql`DELETE FROM branch_closures WHERE closed_on = ${localDate()}::date`);
    }
  });

  it('is PERFORMER_OFF_SHIFT for a pinned performer on approved leave', async () => {
    await addShift();
    await rows(sql`INSERT INTO time_off_requests (id, tenant_id, branch_id, user_id, starts_at,
        ends_at, status, requested_by, decided_by, decided_at, reason)
      VALUES (${uuid()}, ${f.tenant}, ${f.branch}, ${f.actors.staff.userId},
        ${new Date(at.getTime() - 30 * MINUTE)}, ${new Date(at.getTime() + 60 * MINUTE)},
        'approved', ${f.actors.staff.userId}, ${f.actors.owner.userId}, now(), 'private')`);
    const body = bodyOf({ performerUserId: f.actors.staff.userId });
    await withShifts(() => refused(() => walkIn(f.actors.owner, f.customer, body), OFF_SHIFT));
  });

  it('is PERFORMER_OFF_SHIFT when nobody is on shift, SLOT_TAKEN when the one on shift is busy', async () => {
    await withShifts(async () => {
      await refused(() => walkIn(f.actors.owner, f.customer, bodyOf()), OFF_SHIFT);
      await addShift();
      await booked({ resourceId: double });
      await refused(() => walkIn(f.actors.owner, f.customer, bodyOf()), TAKEN);
    });
  });

  it('a full room is SLOT_TAKEN for a free performer; a room for two is not', async () => {
    const free = { performerUserId: f.actors.sale.userId };
    await booked();
    await refused(
      () => walkIn(f.actors.owner, f.customer, bodyOf({ ...free, resourceId: f.resource })),
      TAKEN,
    );
    nextDay();
    await booked({ resourceId: double });
    made(await walkIn(f.actors.owner, f.customer, bodyOf({ ...free, resourceId: double })));
  });
});

describe('the overlap override', () => {
  const pinned = (over: Record<string, unknown> = {}) =>
    bodyOf({ performerUserId: f.actors.staff.userId, ...over });

  it('policy block: SLOT_TAKEN, and OVERLAP_OVERRIDE_DISABLED with the flag', async () => {
    await booked();
    await withPolicy('block', async () => {
      await refused(() => walkIn(f.actors.owner, f.customer, pinned()), TAKEN);
      await refused(
        () => walkIn(f.actors.owner, f.customer, pinned(flag)),
        [422, 'OVERLAP_OVERRIDE_DISABLED'],
      );
    });
  });

  it('policy staff_override: only the flag books over, with the conflict in the audit', async () => {
    const conflict = await booked();
    await withPolicy('staff_override', async () => {
      await refused(() => walkIn(f.actors.owner, f.customer, pinned()), TAKEN);
      const { id } = made(await walkIn(f.actors.owner, f.customer, pinned(flag)));
      expect(await auditsOf(id)).toEqual([
        {
          action: 'appointment.overlap_override',
          after: {
            route: 'create',
            reasonCode: 'customer_request',
            conflictAppointmentIds: [conflict],
          },
        },
        { action: 'appointment.walk_in_created', after: { finish: 'start' } },
      ]);
    });
  });

  it('writes no override audit when nothing overlaps', async () => {
    await withPolicy('staff_override', async () => {
      const { id } = made(await walkIn(f.actors.owner, f.customer, pinned(flag)));
      expect((await auditsOf(id)).map((a) => a.action)).toEqual(['appointment.walk_in_created']);
    });
  });

  it('never books over an active hold', async () => {
    const pending = made(
      await f.call('owner', 'POST', '/appointments', { ...f.body, startsAt: at.toISOString() }),
    );
    nextDay();
    const proposed = await f.call('owner', 'POST', `/appointments/${pending.id}/propose`, {
      version: 1,
      startsAt: at.toISOString(),
    });
    expect(proposed.status, proposed.text).toBe(200);
    await withPolicy('staff_override', () =>
      refused(
        () => walkIn(f.actors.owner, f.customer, pinned({ resourceId: f.resource, ...flag })),
        TAKEN,
      ),
    );
  });

  it('writes nothing when the override audit fails', async () => {
    await booked();
    await withPolicy('staff_override', async () => {
      const before = await counts();
      const writer = f.app.get(AuditWriter);
      const real = writer.record.bind(writer);
      const spy = vi
        .spyOn(writer, 'record')
        .mockImplementationOnce(real)
        .mockRejectedValueOnce(new Error('INJECTED'));
      try {
        const reply = await walkIn(f.actors.owner, f.customer, pinned(flag));
        expect(reply.status).toBe(500);
        expect(spy.mock.calls.map(([, entry]) => entry.action)).toEqual([
          'appointment.walk_in_created',
          'appointment.overlap_override',
        ]);
      } finally {
        spy.mockRestore();
      }
      expect(await counts()).toEqual(before);
    });
  });
});

describe('concurrency, the idempotency key and the body', () => {
  it('gives the performer to one of two concurrent walk-ins', async () => {
    const [first, second] = [await newCustomer(), await newCustomer()];
    const body = bodyOf({ performerUserId: f.actors.staff.userId });
    const replies = await Promise.all([
      walkIn(f.actors.owner, first, body),
      walkIn(f.actors.owner, second, body),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(failure(replies.find((r) => r.status === 409)!)).toEqual(TAKEN);
    expect(
      await rows(sql`SELECT status FROM appointments WHERE customer_id IN (${first}, ${second})`),
    ).toEqual([{ status: 'in_progress' }]);
  });

  it('returns one appointment to concurrent sends of a key, and refuses another finish', async () => {
    const [customerId, key] = [await newCustomer(), uuid()];
    const replies = await Promise.all([
      walkIn(f.actors.owner, customerId, bodyOf(), { key }),
      walkIn(f.actors.owner, customerId, bodyOf(), { key }),
    ]);
    expect(new Set(replies.map((r) => made(r).id)).size).toBe(1);
    expect(
      await rows(
        sql`SELECT count(*)::int AS n FROM appointments WHERE customer_id = ${customerId}`,
      ),
    ).toEqual([{ n: 1 }]);
    await refused(
      () => walkIn(f.actors.owner, customerId, bodyOf({ finish: 'complete' }), { key }),
      [422, 'IDEMPOTENCY_KEY_REUSED'],
    );
  });

  it('answers 422 for a malformed key or body', async () => {
    const { owner } = f.actors;
    for (const key of ['short', undefined])
      await refused(() => walkIn(owner, f.customer, bodyOf(), { key }), BAD);
    for (const body of [
      bodyOf({ customerId: f.customer }),
      [bodyOf()],
      bodyOf({ overrideOverlap: true }),
      bodyOf({ startsAt: at.toISOString() }),
    ])
      await refused(() => walkIn(owner, f.customer, body), BAD);
  });
});
