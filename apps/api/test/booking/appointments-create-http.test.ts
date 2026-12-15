import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  fixture,
  json,
  withTenant,
  sql,
  uuid,
  setStartMode,
} from './appointments-write.fixture.js';
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  await f?.close();
});
const create = (actor: Parameters<typeof f.call>[0], body: unknown, key?: string) =>
  f.call(actor, 'POST', '/appointments', body, key);
const at = (hours: number) =>
  new Date(new Date(f.body.startsAt).getTime() + hours * 3600000).toISOString();
const rows = () =>
  withTenant(f.tenant, async (tx) => (await tx.execute(sql`SELECT id FROM appointments`)).rows);
it('POST enforces permission, branch, customer assignment and tenant boundaries without writes', async () => {
  for (const [actor, body, status] of [
    ['staff', f.body, 403],
    ['sale', { ...f.body, status: 'confirmed' }, 403],
    ['sale', { ...f.body, customerId: f.unassigned }, 404],
    ['sale', { ...f.body, branchId: f.other }, 404],
    ['foreign', f.body, 404],
    ['owner', { ...f.body, customerId: f.foreignCustomer }, 404],
  ] as const) {
    const before = await rows();
    const reply = await create(actor, body);
    expect(reply.status, reply.text).toBe(status);
    expect(await rows()).toEqual(before);
  }
});
it('defaults create-only staff to pending, assigns an eligible performer, and deduplicates retries', async () => {
  const key = uuid();
  const body = { ...f.body, performerUserId: undefined, resourceId: undefined };
  const first = await create('sale', body, key);
  expect(first.status, first.text).toBe(200);
  const a = json(first.text);
  expect(a.status).toBe('pending');
  expect(a.performerUserId).toBe(f.actors.staff.userId);
  const again = await create('sale', body, key);
  expect(again.status, again.text).toBe(200);
  expect(json(again.text)).toEqual(a);
  const history = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT from_status,to_status,actor_user_id FROM appointment_status_history WHERE appointment_id=${a.id}`,
        )
      ).rows,
  );
  expect(history).toEqual([
    { from_status: null, to_status: 'pending', actor_user_id: f.actors.sale.userId },
  ]);
  const events = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT payload FROM outbox_events WHERE event_type='appointment.pending' AND payload->>'appointmentId'=${a.id}`,
        )
      ).rows,
  );
  expect(events).toEqual([{ payload: { appointmentId: a.id } }]);
  const another = await create('owner', { ...f.body, startsAt: at(1) }, key);
  expect(another.status, another.text).toBe(200);
  expect(json(another.text).id).not.toBe(a.id);
});
it('rejects idempotency key reuse with a changed request body', async () => {
  const key = uuid();
  const first = await create('owner', { ...f.body, startsAt: at(7) }, key);
  expect(first.status, first.text).toBe(200);
  const changed = await create('owner', { ...f.body, startsAt: at(8) }, key);
  expect(changed.status, changed.text).toBe(422);
  expect(json(changed.text).code).toBe('IDEMPOTENCY_KEY_REUSED');
  for (const changedBody of [
    { ...f.body, startsAt: at(7), performerUserId: f.actors.sale.userId },
    { ...f.body, startsAt: at(7), resourceId: uuid() },
  ]) {
    const reply = await create('owner', changedBody, key);
    expect(reply.status, reply.text).toBe(422);
    expect(json(reply.text).code).toBe('IDEMPOTENCY_KEY_REUSED');
  }
});

it('returns 403 when appointment.create exists but customer.view is missing', async () => {
  const reply = await create('createOnly', f.body);
  expect(reply.status, reply.text).toBe(403);
  expect(json(reply.text).code).toBe('PERMISSION_DENIED');
});
it('confirms with two history rows, id-only outbox and privacy-safe audit/logs', async () => {
  const note = 'PRIVATE-NOTE 0912345678';
  const reply = await create('owner', {
    ...f.body,
    startsAt: at(2),
    status: 'confirmed',
    internalNote: note,
  });
  expect(reply.status, reply.text).toBe(200);
  const a = json(reply.text);
  expect(a.status).toBe('confirmed');
  const data = await withTenant(f.tenant, async (tx) => ({
    history: (
      await tx.execute(
        sql`SELECT from_status,to_status,actor_user_id FROM appointment_status_history WHERE appointment_id=${a.id} ORDER BY id`,
      )
    ).rows,
    events: (
      await tx.execute(
        sql`SELECT event_type,payload FROM outbox_events WHERE event_type='appointment.confirmed' AND payload->>'appointmentId'=${a.id}`,
      )
    ).rows,
    audit: (await tx.execute(sql`SELECT action,"after" FROM audit_logs WHERE object_id=${a.id}`))
      .rows,
  }));
  expect(data.history).toEqual([
    { from_status: null, to_status: 'pending', actor_user_id: f.actors.owner.userId },
    { from_status: 'pending', to_status: 'confirmed', actor_user_id: f.actors.owner.userId },
  ]);
  expect(data.events).toEqual([
    { event_type: 'appointment.confirmed', payload: { appointmentId: a.id } },
  ]);
  expect(data.audit).toEqual([{ action: 'appointment.created', after: { source: 'staff' } }]);
  expect(JSON.stringify(data)).not.toMatch(/PRIVATE-NOTE|0912345678|Private customer/);
  expect(f.logs.join('')).not.toMatch(/PRIVATE-NOTE|0912345678|Private customer/);
});
it('rolls back appointment, histories and outbox if audit fails', async () => {
  const before = await rows();
  const beforeEvents = await withTenant(
    f.tenant,
    async (tx) => (await tx.execute(sql`SELECT id FROM outbox_events`)).rows,
  );
  const spy = vi
    .spyOn(f.app.get(AuditWriter), 'record')
    .mockRejectedValueOnce(new Error('INJECTED'));
  try {
    expect(
      (await create('owner', { ...f.body, startsAt: at(3), status: 'confirmed' })).status,
    ).toBe(500);
  } finally {
    spy.mockRestore();
  }
  expect(await rows()).toEqual(before);
  expect(
    await withTenant(
      f.tenant,
      async (tx) => (await tx.execute(sql`SELECT id FROM outbox_events`)).rows,
    ),
  ).toEqual(beforeEvents);
  const orphan = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT id FROM appointment_status_history WHERE appointment_id NOT IN (SELECT id FROM appointments)`,
        )
      ).rows,
  );
  expect(orphan).toHaveLength(0);
});
it('rejects occupied slots and missing/invalid confirmed allocations and malformed keys', async () => {
  const body = { ...f.body, startsAt: at(6) };
  expect((await create('owner', body)).status).toBe(200);
  const taken = await create('owner', body);
  expect(taken.status, taken.text).toBe(409);
  expect(json(taken.text).code).toBe('SLOT_TAKEN');
  for (const body of [
    { ...f.body, startsAt: at(4), status: 'confirmed', resourceId: undefined },
    { ...f.body, startsAt: at(4), status: 'confirmed', performerUserId: f.actors.sale.userId },
  ])
    expect((await create('owner', body)).status).toBe(422);
  for (const key of ['short', 'x'.repeat(65)])
    expect((await create('owner', { ...f.body, startsAt: at(4) }, key)).status).toBe(422);
});

it('rejects confirmed appointments when no skilled performer exists and does not accept missing keys', async () => {
  const branchId = f.other;
  const reply = await create('owner', { ...f.body, branchId, status: 'confirmed' });
  expect(reply.status).toBe(422);
  const noKey = await f.call('owner', 'POST', '/appointments', f.body, '');
  expect(noKey.status).toBe(422);
});

// S15-06b, ADR 0003 M7: appointment.create covering the APPOINTMENT's branch reaches every
// customer the caller sees through customer.view, even one without any history at that branch;
// `assigned` only reaches the caller's assigned customers.
it('M7: create scope is relative to the appointment branch, not the customer membership', async () => {
  const fresh = uuid();
  await withTenant(f.tenant, async (tx) => {
    // No appointment or conversation: a member of no branch at all.
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${fresh},${f.tenant},'manual','Fresh customer')`);
    // The manager (Quản lý, customer.view `all`) also manages the appointment's branch.
    await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
      SELECT ${uuid()},${f.tenant},${f.actors.manager.userId},r.id,${f.branch}
        FROM roles r WHERE r.tenant_id=${f.tenant} AND r.system_key='manager'`);
  });
  for (const [actor, body, status] of [
    ['owner', { ...f.body, customerId: fresh, startsAt: at(12) }, 200],
    ['manager', { ...f.body, customerId: fresh, startsAt: at(13) }, 200],
    ['sale', { ...f.body, customerId: fresh, startsAt: at(14) }, 404],
    ['sale', { ...f.body, startsAt: at(15) }, 200],
    ['staff', { ...f.body, customerId: fresh, startsAt: at(16) }, 403],
    ['foreign', { ...f.body, customerId: fresh, startsAt: at(17) }, 404],
  ] as const) {
    const reply = await create(actor, body);
    expect(reply.status, `${actor} ${reply.text}`).toBe(status);
  }
});
const syncCustomer = async () => {
  const id = uuid();
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`INSERT INTO customers(id,tenant_id,source) VALUES (${id},${f.tenant},'zalo_sync')`,
    ),
  );
  return id;
};
const sourceOf = (id: string) =>
  withTenant(
    f.tenant,
    async (tx) =>
      (await tx.execute<{ source: string }>(sql`SELECT source FROM customers WHERE id=${id}`))
        .rows[0]!.source,
  );
it('moves a zalo_sync customer to booking when staff create an appointment (S15-22b)', async () => {
  const id = await syncCustomer();
  const reply = await create('owner', { ...f.body, customerId: id, startsAt: at(9) });
  expect(reply.status, reply.text).toBe(200);
  expect(await sourceOf(id)).toBe('booking');
});
it('leaves a zalo_sync customer unchanged when the request is denied (S15-22b)', async () => {
  const id = await syncCustomer();
  for (const [actor, body, status] of [
    ['staff', { ...f.body, customerId: id, startsAt: at(10) }, 403],
    ['foreign', { ...f.body, customerId: id, startsAt: at(10) }, 404],
    ['sale', { ...f.body, customerId: id, startsAt: at(10) }, 404],
  ] as const) {
    const reply = await create(actor, body);
    expect(reply.status, reply.text).toBe(status);
    expect(await sourceOf(id)).toBe('zalo_sync');
  }
});

// S18-03b: the tenant start rule gates every create; the gate runs after permission/scope checks.
const MIN = 60_000;
const HOUR = 3_600_000;
const shifted = (hours: number, extraMs = 0) =>
  new Date(Date.parse(f.body.startsAt) + hours * HOUR + extraMs).toISOString();
const createdAudits = () =>
  withTenant(f.tenant, async (tx) =>
    Number(
      (
        await tx.execute<{ n: string }>(
          sql`SELECT count(*)::text AS n FROM audit_logs WHERE action='appointment.created'`,
        )
      ).rows[0]!.n,
    ),
  );
it('S18-03b step mode: refuses a start off the step or with seconds, writing no row and no audit', async () => {
  await setStartMode(f.tenant, 'step');
  for (const startsAt of [shifted(30, 17 * MIN), shifted(30, 17 * MIN + 30_000)]) {
    const beforeRows = await rows();
    const beforeAudits = await createdAudits();
    const reply = await create('owner', { ...f.body, startsAt });
    expect(reply.status, reply.text).toBe(422);
    expect(json(reply.text).code).toBe('START_NOT_ON_STEP');
    expect(await rows()).toEqual(beforeRows);
    expect(await createdAudits()).toBe(beforeAudits);
  }
  const onStep = await create('owner', { ...f.body, startsAt: shifted(31, 15 * MIN) });
  expect(onStep.status, onStep.text).toBe(200);
});
it('S18-03b exact mode: accepts an off-step minute, refuses seconds/ms, and still yields SLOT_TAKEN past closing', async () => {
  await setStartMode(f.tenant, 'exact');
  try {
    const off = await create('owner', { ...f.body, startsAt: shifted(48, 17 * MIN) });
    expect(off.status, off.text).toBe(200);
    for (const [hours, extra] of [
      [72, 17 * MIN + 30_000],
      [96, 17 * MIN + 1],
    ] as const) {
      const reply = await create('owner', { ...f.body, startsAt: shifted(hours, extra) });
      expect(reply.status, reply.text).toBe(422);
      expect(json(reply.text).code).toBe('START_NOT_ON_STEP');
    }
    // 22:50 VN + 30 min service + 5 min cleanup runs past the 23:00 close.
    const late = await create('owner', { ...f.body, startsAt: shifted(120 + 10, 50 * MIN) });
    expect(late.status, late.text).toBe(409);
    expect(json(late.text).code).toBe('SLOT_TAKEN');
  } finally {
    await setStartMode(f.tenant, 'step');
  }
});
it('S18-03b: the start gate runs after permission and scope checks (403/404 unchanged)', async () => {
  await setStartMode(f.tenant, 'step');
  const startsAt = shifted(30, 17 * MIN);
  for (const [actor, body, status] of [
    ['staff', { ...f.body, startsAt }, 403],
    ['sale', { ...f.body, startsAt, branchId: f.other }, 404],
    ['foreign', { ...f.body, startsAt }, 404],
  ] as const) {
    const reply = await create(actor, body);
    expect(reply.status, `${actor} ${reply.text}`).toBe(status);
  }
});
it("S18-03b: another tenant's exact mode does not relax this tenant's step rule", async () => {
  await setStartMode(f.tenant, 'step');
  await setStartMode(f.foreignTenant, 'exact');
  try {
    const reply = await create('owner', { ...f.body, startsAt: shifted(30, 17 * MIN) });
    expect(reply.status, reply.text).toBe(422);
    expect(json(reply.text).code).toBe('START_NOT_ON_STEP');
  } finally {
    await setStartMode(f.foreignTenant, 'step');
  }
});
