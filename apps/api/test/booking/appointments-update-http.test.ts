import { v5 as uuidv5 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  fixture,
  insertAppointmentAt,
  json,
  withTenant,
  setStartMode,
  sql,
  uuid,
} from './appointments-write.fixture.js';
let f: Awaited<ReturnType<typeof fixture>>;
let id: string;
beforeAll(async () => {
  f = await fixture();
});
beforeEach(async () => {
  f.body.startsAt = new Date(new Date(f.body.startsAt).getTime() + 3 * 3600000).toISOString();
  const r = await f.call('owner', 'POST', '/appointments', { ...f.body, status: 'confirmed' });
  expect(r.status, r.text).toBe(200);
  id = json(r.text).id as string;
});
afterAll(async () => {
  await f?.close();
});
const patch = (actor: Parameters<typeof f.call>[0], body: unknown, target = id) =>
  f.call(actor, 'PATCH', `/appointments/${target}`, body);
it('PATCH checks function permission, branch and tenant scope', async () => {
  expect((await patch('sale', { version: 1, internalNote: 'note' })).status).toBe(403);
  expect((await patch('foreign', { version: 1, internalNote: 'note' })).status).toBe(404);
  expect((await patch('owner', { version: 1 }, uuid())).status).toBe(404);
  expect(
    (await patch('owner', { version: 1, internalNote: 'cannot change B' }, f.foreignAppointment))
      .status,
  ).toBe(404);
  expect((await patch('manager', { version: 1, internalNote: 'note' })).status).toBe(404);
  const untouched = await withTenant(
    f.foreignTenant,
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT status,version,internal_note FROM appointments WHERE id=${f.foreignAppointment}`,
        )
      ).rows,
  );
  expect(untouched).toEqual([{ status: 'cancelled', version: 1, internal_note: null }]);
});
it('forbids changing immutable keys and all unknown fields', async () => {
  for (const field of ['branchId', 'customerId', 'serviceId', 'status', 'source'])
    expect((await patch('owner', { version: 1, [field]: uuid() })).status).toBe(422);
});
it('excludes itself, recomputes durations and writes only field codes with one id-only outbox row', async () => {
  const r = await patch('owner', {
    version: 1,
    startsAt: f.body.startsAt,
    internalNote: 'PRIVATE-PATCH 0912345678',
  });
  expect(r.status, r.text).toBe(200);
  expect(json(r.text).version).toBe(2);
  const state = await withTenant(f.tenant, async (tx) => ({
    audit: (
      await tx.execute(
        sql`SELECT "after" FROM audit_logs WHERE action='appointment.updated' AND object_id=${id}`,
      )
    ).rows,
    events: (
      await tx.execute(
        sql`SELECT event_type,payload_version,payload FROM outbox_events
          WHERE event_type='appointment.updated' AND payload->>'appointmentId'=${id}`,
      )
    ).rows,
    frame: (
      await tx.execute(
        sql`SELECT extract(epoch FROM ends_at-starts_at)::int AS duration,extract(epoch FROM blocked_until-ends_at)::int AS cleanup FROM appointments WHERE id=${id}`,
      )
    ).rows,
  }));
  expect(state.events).toEqual([
    { event_type: 'appointment.updated', payload_version: 1, payload: { appointmentId: id } },
  ]);
  expect(state.frame).toEqual([{ duration: 1800, cleanup: 300 }]);
  expect(state.audit).toEqual([{ after: { fieldCodes: ['internal_note'] } }]);
  expect(JSON.stringify(state.audit) + f.logs.join('')).not.toMatch(/PRIVATE-PATCH|0912345678/);
});
it('writes no outbox row when no field changes', async () => {
  const r = await patch('owner', { version: 1 });
  expect(r.status, r.text).toBe(200);
  expect(json(r.text).version).toBe(2);
  const rows = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT id FROM outbox_events WHERE event_type='appointment.updated' AND payload->>'appointmentId'=${id}`,
        )
      ).rows,
  );
  expect(rows).toEqual([]);
});
it('writes no outbox row when the update rolls back on a version conflict', async () => {
  const r = await patch('owner', { version: 2, internalNote: 'stale' });
  expect(r.status, r.text).toBe(409);
  expect(json(r.text).code).toBe('VERSION_CONFLICT');
  const state = await withTenant(f.tenant, async (tx) => ({
    appointment: (
      await tx.execute(sql`SELECT version,internal_note FROM appointments WHERE id=${id}`)
    ).rows,
    events: (
      await tx.execute(
        sql`SELECT id FROM outbox_events WHERE event_type='appointment.updated' AND payload->>'appointmentId'=${id}`,
      )
    ).rows,
  }));
  expect(state.appointment).toEqual([{ version: 1, internal_note: null }]);
  expect(state.events).toEqual([]);
});
it('writes one row per edit, with the id built from the appointment and the new version', async () => {
  expect((await patch('owner', { version: 1, internalNote: 'first' })).status).toBe(200);
  expect((await patch('owner', { version: 2, internalNote: 'second' })).status).toBe(200);
  const rows = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT id,payload FROM outbox_events WHERE event_type='appointment.updated' AND payload->>'appointmentId'=${id} ORDER BY id`,
        )
      ).rows,
  );
  expect(rows).toEqual(
    [
      { id: uuidv5(`${id}/updated/2`, uuidv5.URL), payload: { appointmentId: id } },
      { id: uuidv5(`${id}/updated/3`, uuidv5.URL), payload: { appointmentId: id } },
    ].sort((a, b) => (a.id < b.id ? -1 : 1)),
  );
});
it('rejects moving into an occupied slot, leaving the original untouched', async () => {
  const startsAt = new Date(new Date(f.body.startsAt).getTime() + 3600000).toISOString();
  const occupied = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt,
    status: 'confirmed',
  });
  expect(occupied.status, occupied.text).toBe(200);
  const reply = await patch('owner', { version: 1, startsAt });
  expect(reply.status, reply.text).toBe(409);
  expect(json(reply.text).code).toBe('SLOT_TAKEN');
});
it('allows pending notes but rejects pending moves and terminal-state edits', async () => {
  const r = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt: new Date(new Date(f.body.startsAt).getTime() + 7200000).toISOString(),
  });
  const pending = json(r.text).id as string;
  expect((await patch('owner', { version: 1, startsAt: f.body.startsAt }, pending)).status).toBe(
    409,
  );
  expect((await patch('owner', { version: 1, internalNote: 'safe' }, pending)).status).toBe(200);
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE appointments SET status='cancelled' WHERE id=${pending}`);
  });
  const rejected = await patch('owner', { version: 2, internalNote: 'safe' }, pending);
  expect(rejected.status).toBe(409);
  expect(json(rejected.text).code).toBe('INVALID_STATE');
});
it('moves confirmed time, performer and resource and audits only those codes', async () => {
  const resourceId = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id) VALUES (${f.tenant},${f.branch},${f.actors.owner.userId})`,
    );
    await tx.execute(
      sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id) VALUES (${f.tenant},${f.branch},${f.actors.owner.userId},${f.service})`,
    );
    await tx.execute(
      sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind) VALUES (${resourceId},${f.tenant},${f.branch},'Second room','room')`,
    );
  });
  const startsAt = new Date(new Date(f.body.startsAt).getTime() + 3600000).toISOString();
  const reply = await patch('owner', {
    version: 1,
    startsAt,
    performerUserId: f.actors.owner.userId,
    resourceId,
  });
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text)).toMatchObject({
    version: 2,
    startsAt,
    performerUserId: f.actors.owner.userId,
    resourceId,
  });
  const audit = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT "after" FROM audit_logs WHERE object_id=${id} AND action='appointment.updated'`,
        )
      ).rows,
  );
  expect(audit).toEqual([{ after: { fieldCodes: ['starts_at', 'performer', 'resource'] } }]);
});

// S18-03b: moving a confirmed appointment re-runs the start gate, even for a stored off-step start.
const OFF = 17 * 60_000;
const rowOf = (target: string) =>
  withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(
          sql`SELECT version,starts_at,performer_user_id::text AS performer,internal_note FROM appointments WHERE id=${target}`,
        )
      ).rows,
  );
it('S18-03b step mode: moving to an off-step start is refused and the row is unchanged', async () => {
  await setStartMode(f.tenant, 'step');
  const before = await rowOf(id);
  const reply = await patch('owner', {
    version: 1,
    startsAt: new Date(Date.parse(f.body.startsAt) + OFF).toISOString(),
  });
  expect(reply.status, reply.text).toBe(422);
  expect(json(reply.text).code).toBe('START_NOT_ON_STEP');
  expect(await rowOf(id)).toEqual(before);
});
it('S18-03b step mode: a stored off-step start is rechecked when the performer changes, but plain notes still pass', async () => {
  await setStartMode(f.tenant, 'step');
  const stored = await insertAppointmentAt(
    f,
    Date.parse(f.body.startsAt) + 20 * 3_600_000 + OFF,
    'confirmed',
  );
  const before = await rowOf(stored);
  const moved = await patch(
    'owner',
    { version: 1, performerUserId: f.actors.staff.userId },
    stored,
  );
  expect(moved.status, moved.text).toBe(422);
  expect(json(moved.text).code).toBe('START_NOT_ON_STEP');
  expect(await rowOf(stored)).toEqual(before);
  const note = await patch('owner', { version: 1, internalNote: 'only a note' }, stored);
  expect(note.status, note.text).toBe(200);
});
it('S18-03b exact mode: moving to an off-step start is accepted', async () => {
  await setStartMode(f.tenant, 'exact');
  try {
    const reply = await patch('owner', {
      version: 1,
      startsAt: new Date(Date.parse(f.body.startsAt) + OFF).toISOString(),
    });
    expect(reply.status, reply.text).toBe(200);
  } finally {
    await setStartMode(f.tenant, 'step');
  }
});
