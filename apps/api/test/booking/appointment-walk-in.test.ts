// S30-01c: AppointmentWalkInService on real spa_app, RLS and permissions loaded from roles. One
// transaction creates the appointment, runs the existing edges and charges the chosen package line;
// any refusal leaves nothing behind. The start time is fixed by a subclass, so the suite does not
// depend on the hour it runs at. No external service.
import { PLAN_FEATURE_CUSTOMER_APP, type Permission } from '@spamkt/shared';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { AppointmentSpaTransitionService } from '../../src/modules/booking/appointment-spa-transition.service.js';
import { AppointmentWalkInService } from '../../src/modules/booking/appointment-walk-in.service.js';
import { customerPackageAutoUseSubscription } from '../../src/modules/customer/packages/customer-package-auto-use.js';
import { useSession } from '../../src/modules/customer/packages/customer-package-ledger.repository.js';
import type { Tx } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { asOwnerTenant, insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { fixture, json, sql, uuid, withTenant } from './appointments-write.fixture.js';

const DAY = 86_400_000;
let f: Awaited<ReturnType<typeof fixture>>;
let foreignBranch: string;
let otherService: string;

class FixedWalkIn extends AppointmentWalkInService {
  constructor(private readonly at: Date) {
    super(new AuditWriter());
  }
  protected override startsAt(): Promise<Date> {
    return Promise.resolve(this.at);
  }
  realStart(tx: Tx): Promise<Date> {
    return super.startsAt(tx);
  }
}
let day = 0;
/** A service whose clock is on a day no other test uses: the only performer is free. */
const nextService = (offsetMs = 0) => {
  day += 1;
  return new FixedWalkIn(new Date(Date.parse(f.body.startsAt) + day * DAY + offsetMs));
};

const rows = <T extends Record<string, unknown>>(query: SQL) =>
  withTenant(f.tenant, async (tx) => (await tx.execute<T>(query)).rows);
const by = (userId: string) => ({ tenantId: f.tenant, userId });
const bodyOf = (customerId: string, over: Record<string, unknown> = {}) => ({
  customerId,
  branchId: f.branch,
  serviceId: f.service,
  finish: 'start',
  ...over,
});
const create = (
  body: Record<string, unknown>,
  options: { userId?: string; key?: string; service?: FixedWalkIn } = {},
) =>
  (options.service ?? nextService()).create(
    by(options.userId ?? f.actors.owner.userId),
    body,
    options.key ?? uuid(),
  );

async function newCustomer() {
  const id = uuid();
  await rows(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${f.tenant}, 'manual')`,
  );
  return id;
}

/** A package with one line; `days` counts from today in Vietnam. */
async function pack(
  customerId: string,
  options: { days?: number; sessions?: number; serviceId?: string; branchId?: string } = {},
) {
  const [id, itemId] = [uuid(), uuid()];
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_packages
      (id, tenant_id, customer_id, title, branch_id, expires_on, created_by, kind)
      VALUES (${id}, ${f.tenant}, ${customerId}, 'Package', ${options.branchId ?? null}::uuid,
        (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${options.days ?? 30}::int,
        ${f.actors.owner.userId}, 'sessions')`);
    await tx.execute(sql`INSERT INTO customer_package_items
      (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${itemId}, ${f.tenant}, ${id}, ${options.serviceId ?? f.service},
        ${options.sessions ?? 5})`);
  });
  return { id, itemId };
}

/** A user whose only role holds `grants`, chain-wide. */
async function staffWith(grants: Permission[]) {
  const [userId, roleId] = [uuid(), uuid()];
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${f.tenant}, 'Desk', ${`${userId}@example.test`}, 'active')`);
    await tx.execute(
      sql`INSERT INTO roles (id, tenant_id, name) VALUES (${roleId}, ${f.tenant}, ${roleId})`,
    );
    for (const key of grants)
      await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        VALUES (${f.tenant}, ${roleId}, ${key}, 'all')`);
    await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id)
      VALUES (${uuid()}, ${f.tenant}, ${userId}, ${roleId})`);
  });
  return userId;
}

const edgesOf = async (id: string) =>
  (
    await rows<{ from: string | null; to: string }>(
      sql`SELECT from_status AS "from", to_status AS "to" FROM appointment_status_history
        WHERE appointment_id = ${id} ORDER BY created_at, id`,
    )
  ).map((edge) => [edge.from, edge.to]);
const usagesOf = (customerId: string) =>
  rows<{ itemId: string; appointmentId: string; kind: string }>(sql`SELECT
      u.package_item_id AS "itemId", u.appointment_id AS "appointmentId", u.kind
    FROM customer_package_usages u JOIN customer_packages p ON p.id = u.package_id
    WHERE p.customer_id = ${customerId} ORDER BY u.created_at, u.id`);
const jobTypesOf = async (id: string) =>
  (
    await rows<{ type: string }>(sql`SELECT payload->>'type' AS type FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->'data'->>'appointmentId' = ${id}
      ORDER BY 1`)
  ).map((job) => job.type);
const complete = (appointmentId: string, customerId: string) =>
  customerPackageAutoUseSubscription.handle({
    eventId: uuid(),
    tenantId: f.tenant,
    data: { appointmentId, customerId, serviceId: f.service, branchId: f.branch },
  });

async function counts() {
  const [row] = await rows<Record<string, number>>(sql`SELECT
    (SELECT count(*)::int FROM appointments) AS appointments,
    (SELECT count(*)::int FROM appointment_status_history) AS history,
    (SELECT count(*)::int FROM customer_package_usages) AS usages,
    (SELECT count(*)::int FROM audit_logs) AS audits,
    (SELECT count(*)::int FROM outbox_events) AS outbox`);
  return row!;
}
/** The HTTP status and code of the AppException `run` rejects with. */
async function failureOf(run: Promise<unknown>) {
  const error = await run.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AppException);
  if (!(error instanceof AppException)) throw new Error('EXPECTED_A_FAILURE');
  return [error.getStatus(), error.code];
}
/** `run` fails with `expected` and writes nothing at all. */
async function refused(run: () => Promise<unknown>, expected: [number, string]) {
  const before = await counts();
  expect(await failureOf(run())).toEqual(expected);
  expect(await counts()).toEqual(before);
}

beforeAll(async () => {
  f = await fixture();
  const planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP] });
  await insertSubscription(f.tenant, { planId, branchQuota: 3, userQuota: 10 });
  foreignBranch = await withTenant(
    f.foreignTenant,
    async (tx) => (await tx.execute<{ id: string }>(sql`SELECT id FROM branches`)).rows[0]!.id,
  );
  otherService = uuid();
  await rows(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
    VALUES (${otherService}, ${f.tenant}, 'Other', 30)`);
}, 60_000);
afterAll(async () => {
  await f?.close();
});

const STARTED = [
  [null, 'pending'],
  ['pending', 'confirmed'],
  ['confirmed', 'checked_in'],
  ['checked_in', 'in_progress'],
];

describe('the appointment', () => {
  it('is wired in the booking module', () => {
    expect(f.app.get(AppointmentWalkInService, { strict: false })).toBeInstanceOf(
      AppointmentWalkInService,
    );
  });

  it('starts at once: in_progress, every edge, source and creator', async () => {
    const made = await create(bodyOf(await newCustomer()));
    expect(made.status).toBe('in_progress');
    expect(await edgesOf(made.id)).toEqual(STARTED);
    expect(
      await rows(sql`SELECT status, source, created_by AS "by", booking_link_id AS link,
        customer_package_item_id AS item FROM appointments WHERE id = ${made.id}`),
    ).toEqual([
      {
        status: 'in_progress',
        source: 'walk_in',
        by: f.actors.owner.userId,
        link: null,
        item: null,
      },
    ]);
    const audits = await rows<{ action: string; after: Record<string, unknown> }>(
      sql`SELECT action, after FROM audit_logs WHERE object_id = ${made.id}::uuid`,
    );
    expect(audits.filter((a) => a.action === 'appointment.created')).toEqual([]);
    expect(
      audits.filter((a) => a.action === 'appointment.walk_in_created').map((a) => a.after),
    ).toEqual([{ finish: 'start' }]);
    expect(audits.filter((a) => a.action === 'appointment.status_changed')).toHaveLength(2);
  });

  it('completes at once with exactly one appointment.completed event', async () => {
    const customerId = await newCustomer();
    const made = await create(bodyOf(customerId, { finish: 'complete' }));
    expect(made.status).toBe('completed');
    expect(await edgesOf(made.id)).toEqual([...STARTED, ['in_progress', 'completed']]);
    expect(
      await rows(sql`SELECT payload FROM outbox_events WHERE event_type = 'appointment.completed'
        AND payload->>'appointmentId' = ${made.id}`),
    ).toEqual([
      {
        payload: {
          appointmentId: made.id,
          customerId,
          serviceId: f.service,
          branchId: f.branch,
        },
      },
    ]);
  });

  it('picks the room and the performer when neither is sent', async () => {
    const made = await create(bodyOf(await newCustomer()));
    expect(made).toMatchObject({
      performerUserId: f.actors.staff.userId,
      resourceId: f.resource,
    });
  });

  it('starts off the step grid that a booked appointment must follow', async () => {
    const offset = 7 * 60_000;
    const customerId = await newCustomer();
    const made = await create(bodyOf(customerId), { service: nextService(offset) });
    const booked = await f.call('owner', 'POST', '/appointments', {
      ...f.body,
      startsAt: new Date(Date.parse(made.startsAt) + DAY / 24).toISOString(),
    });
    expect([booked.status, json(booked.text).code]).toEqual([422, 'START_NOT_ON_STEP']);
  });

  it('takes the start from the database clock, cut to the minute', async () => {
    const at = await withTenant(f.tenant, (tx) => nextService().realStart(tx));
    expect(Math.abs(Date.now() - at.getTime())).toBeLessThan(120_000);
    expect(at.getTime() % 60_000).toBe(0);
  });

  it('tells the performer and never the customer', async () => {
    const made = await create(bodyOf(await newCustomer()));
    expect(await jobTypesOf(made.id)).toEqual(['appointment.notify']);
    // The notice of a customer without a conversation would have raised this flag.
    expect(
      await rows(sql`SELECT customer_not_notified AS flag FROM appointments WHERE id = ${made.id}`),
    ).toEqual([{ flag: false }]);
    // The same emitter still reminds and pushes for a booked appointment.
    const booked = await f.call('owner', 'POST', '/appointments', {
      ...f.body,
      status: 'confirmed',
    });
    expect(booked.status, booked.text).toBe(200);
    expect(await jobTypesOf(json(booked.text).id as string)).toEqual(
      expect.arrayContaining(['customer_push.appointment', 'reminder.appointment']),
    );
  });

  it('refuses a performer or room already taken by an open walk-in', async () => {
    const service = nextService();
    await create(bodyOf(await newCustomer()), { service });
    const customerId = await newCustomer();
    for (const over of [{}, { performerUserId: f.actors.staff.userId }, { resourceId: f.resource }])
      await refused(() => create(bodyOf(customerId, over), { service }), [409, 'SLOT_TAKEN']);
  });
});

describe('the chosen package line', () => {
  it('is charged in the same transaction, before the package that expires first', async () => {
    const customerId = await newCustomer();
    const chosen = await pack(customerId, { days: 60 });
    await pack(customerId, { days: 5 });
    const made = await create(
      bodyOf(customerId, { finish: 'complete', customerPackageItemId: chosen.itemId }),
    );
    const once = [{ itemId: chosen.itemId, appointmentId: made.id, kind: 'auto' }];
    expect(await usagesOf(customerId)).toEqual(once);
    expect(
      await rows(sql`SELECT after->>'itemId' AS item FROM audit_logs
        WHERE action = 'customer.package_auto_used' AND object_id = ${chosen.id}::uuid`),
    ).toEqual([{ item: chosen.itemId }]);
    // The completion event, delivered twice, takes nothing more.
    await complete(made.id, customerId);
    await complete(made.id, customerId);
    expect(await usagesOf(customerId)).toEqual(once);
  });

  it('is charged when a started walk-in is completed later, once', async () => {
    const customerId = await newCustomer();
    const chosen = await pack(customerId, { days: 60 });
    await pack(customerId, { days: 5 });
    const made = await create(bodyOf(customerId, { customerPackageItemId: chosen.itemId }));
    expect(await usagesOf(customerId)).toEqual([]);
    await f.app
      .get(AppointmentSpaTransitionService, { strict: false })
      .complete(by(f.actors.owner.userId), made.id, { version: made.version });
    await complete(made.id, customerId);
    await complete(made.id, customerId);
    expect(await usagesOf(customerId)).toEqual([
      { itemId: chosen.itemId, appointmentId: made.id, kind: 'auto' },
    ]);
  });

  it('left out: the completion event charges the package that expires first', async () => {
    const customerId = await newCustomer();
    await pack(customerId, { days: 60 });
    const first = await pack(customerId, { days: 5 });
    const made = await create(bodyOf(customerId, { finish: 'complete' }));
    expect(await usagesOf(customerId)).toEqual([]);
    await complete(made.id, customerId);
    expect(await usagesOf(customerId)).toEqual([
      { itemId: first.itemId, appointmentId: made.id, kind: 'auto' },
    ]);
  });

  it('may belong to a profile merged into the customer', async () => {
    const [customerId, merged] = [await newCustomer(), await newCustomer()];
    const chosen = await pack(merged);
    await rows(sql`UPDATE customers SET merged_into_id = ${customerId}, merged_at = now()
      WHERE id = ${merged}`);
    const made = await create(
      bodyOf(customerId, { finish: 'complete', customerPackageItemId: chosen.itemId }),
    );
    expect(await usagesOf(merged)).toEqual([
      { itemId: chosen.itemId, appointmentId: made.id, kind: 'auto' },
    ]);
  });

  it('is refused without a trace when it cannot be charged', async () => {
    const customerId = await newCustomer();
    const expired = await pack(customerId, { days: -1 });
    const usedUp = await pack(customerId, { sessions: 1 });
    await withTenant(f.tenant, (tx) =>
      useSession(tx, {
        packageId: usedUp.id,
        itemId: usedUp.itemId,
        reason: 'Manual',
        actorUserId: f.actors.owner.userId,
      }),
    );
    const elsewhere = await pack(customerId, { branchId: f.other });
    const wrongService = await pack(customerId, { serviceId: otherService });
    const stranger = await pack(await newCustomer());
    const cases: [string, [number, string]][] = [
      [expired.itemId, [409, 'PACKAGE_NOT_ACTIVE']],
      [usedUp.itemId, [409, 'PACKAGE_EXHAUSTED']],
      [elsewhere.itemId, [422, 'BRANCH_UNAVAILABLE']],
      [wrongService.itemId, [422, 'BAD_REQUEST']],
      [stranger.itemId, [404, 'NOT_FOUND']],
      [uuid(), [404, 'NOT_FOUND']],
    ];
    for (const [customerPackageItemId, expected] of cases)
      for (const finish of ['start', 'complete'])
        await refused(
          () => create(bodyOf(customerId, { finish, customerPackageItemId })),
          expected,
        );
  });

  it('needs a plan with the customer app; a walk-in without a line does not', async () => {
    const customerId = await newCustomer();
    const chosen = await pack(customerId);
    const setPlan = (id: string) =>
      asOwnerTenant(f.tenant, (client) =>
        client.query('UPDATE subscriptions SET plan_id = $2 WHERE tenant_id = $1', [f.tenant, id]),
      );
    const [current] = await rows<{ id: string }>(sql`SELECT plan_id AS id FROM subscriptions`);
    await setPlan(await createTestPlan(3, 10));
    try {
      await refused(
        () => create(bodyOf(customerId, { customerPackageItemId: chosen.itemId })),
        [403, 'PORTAL_DISABLED'],
      );
      expect((await create(bodyOf(customerId))).status).toBe('in_progress');
    } finally {
      await setPlan(current!.id);
    }
  });

  it('gives its last session to one of two concurrent walk-ins', async () => {
    const customerId = await newCustomer();
    const { itemId } = await pack(customerId, { sessions: 1 });
    const body = bodyOf(customerId, { finish: 'complete', customerPackageItemId: itemId });
    // Different days: only the package can decide between the two.
    const results = await Promise.allSettled([create(body), create(body)]);
    const lost = results.filter((r) => r.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(await failureOf(Promise.reject(lost[0]!.reason as Error))).toEqual([
      409,
      'PACKAGE_EXHAUSTED',
    ]);
    expect(await usagesOf(customerId)).toHaveLength(1);
    expect(
      await rows(sql`SELECT status FROM appointments WHERE customer_id = ${customerId}`),
    ).toEqual([{ status: 'completed' }]);
  });

  it('does not deadlock with the automatic use of the same package', async () => {
    const customerId = await newCustomer();
    const { itemId } = await pack(customerId);
    const earlier = await create(bodyOf(customerId, { finish: 'complete' }));
    const [made] = await Promise.all([
      create(bodyOf(customerId, { finish: 'complete', customerPackageItemId: itemId })),
      complete(earlier.id, customerId),
    ]);
    expect((await usagesOf(customerId)).map((u) => u.appointmentId).sort()).toEqual(
      [earlier.id, made.id].sort(),
    );
  });
});

describe('the idempotency key', () => {
  it('returns the same appointment to a repeat and to concurrent sends', async () => {
    const customerId = await newCustomer();
    const { itemId } = await pack(customerId);
    const body = bodyOf(customerId, { finish: 'complete', customerPackageItemId: itemId });
    const [key, service] = [uuid(), nextService()];
    const made = await Promise.all(Array.from({ length: 4 }, () => create(body, { key, service })));
    const before = await counts();
    // Later, on another day: the saved result, no write.
    made.push(await create(body, { key }));
    expect(new Set(made.map((m) => m.id)).size).toBe(1);
    expect(await counts()).toEqual(before);
    expect(await usagesOf(customerId)).toHaveLength(1);
  });

  it('refuses another request under the same key', async () => {
    const [customerId, key] = [await newCustomer(), uuid()];
    const { itemId } = await pack(customerId);
    await create(bodyOf(customerId), { key });
    for (const body of [
      bodyOf(await newCustomer()),
      bodyOf(customerId, { finish: 'complete' }),
      bodyOf(customerId, { customerPackageItemId: itemId }),
      bodyOf(customerId, { performerUserId: f.actors.owner.userId }),
    ])
      await refused(() => create(body, { key }), [422, 'IDEMPOTENCY_KEY_REUSED']);
  });

  it('does not take over the key of a booked appointment', async () => {
    const key = uuid();
    day += 1;
    const startsAt = new Date(Date.parse(f.body.startsAt) + day * DAY).toISOString();
    const booked = await f.call('owner', 'POST', '/appointments', { ...f.body, startsAt }, key);
    expect(booked.status, booked.text).toBe(200);
    await refused(() => create(bodyOf(f.customer), { key }), [422, 'IDEMPOTENCY_KEY_REUSED']);
  });

  it.each([undefined, 'short', 'x'.repeat(65)])('refuses the malformed key %s', async (key) => {
    const run = nextService().create(by(f.actors.owner.userId), bodyOf(f.customer), key);
    expect(await failureOf(run)).toEqual([422, 'BAD_REQUEST']);
  });
});

describe('permissions', () => {
  const DENIED: [number, string] = [403, 'PERMISSION_DENIED'];
  const MISSING: [number, string] = [404, 'NOT_FOUND'];

  it('answers 403 when a permission is missing', async () => {
    const cases = [
      f.actors.staff.userId, // no appointment.create
      f.actors.noAccess.userId,
      f.actors.createOnly.userId, // no customer.view
      f.actors.sale.userId, // the customer is assigned, but no appointment.approve
    ];
    for (const userId of cases) await refused(() => create(bodyOf(f.customer), { userId }), DENIED);
  });

  it('answers 404 outside the scope and for another tenant', async () => {
    const { owner, sale, manager } = f.actors;
    await refused(() => create(bodyOf(f.unassigned), { userId: sale.userId }), MISSING);
    // The manager works at the other branch only.
    await refused(() => create(bodyOf(f.customer), { userId: manager.userId }), MISSING);
    await refused(() => create(bodyOf(f.foreignCustomer), { userId: owner.userId }), MISSING);
    await refused(() => create(bodyOf(f.customer, { branchId: foreignBranch })), MISSING);
  });

  it('asks for customer.package only when a line is chosen', async () => {
    const userId = await staffWith(['appointment.create', 'appointment.approve', 'customer.view']);
    const customerId = await newCustomer();
    const { itemId } = await pack(customerId);
    await refused(
      () => create(bodyOf(customerId, { customerPackageItemId: itemId }), { userId }),
      DENIED,
    );
    expect((await create(bodyOf(customerId), { userId })).status).toBe('in_progress');
  });

  it('reads the roles again on every call', async () => {
    const userId = await staffWith(['appointment.create', 'appointment.approve', 'customer.view']);
    const customerId = await newCustomer();
    await create(bodyOf(customerId), { userId });
    await rows(sql`DELETE FROM user_branch_roles WHERE user_id = ${userId}`);
    await refused(() => create(bodyOf(customerId), { userId }), DENIED);
  });
});
