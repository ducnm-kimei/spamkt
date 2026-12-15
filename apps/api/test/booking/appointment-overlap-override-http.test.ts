import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';

// S18-02b: staff overlap override on create / update / confirm, with audit.
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  f = await fixture();
  // A second qualified performer in the branch (copy of the fixture performer rows).
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id) VALUES (${f.tenant},${f.branch},${f.actors.sale.userId})`,
    );
    await tx.execute(
      sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id) VALUES (${f.tenant},${f.branch},${f.actors.sale.userId},${f.service})`,
    );
  });
});
afterAll(async () => {
  await f?.close();
});
const create = (actor: Parameters<typeof f.call>[0], body: unknown) =>
  f.call(actor, 'POST', '/appointments', body);
const patch = (actor: Parameters<typeof f.call>[0], id: string, body: unknown) =>
  f.call(actor, 'PATCH', `/appointments/${id}`, body);
const act = (actor: Parameters<typeof f.call>[0], id: string, route: string, body: unknown) =>
  f.call(actor, 'POST', `/appointments/${id}/${route}`, body);
const at = (hours: number) =>
  new Date(new Date(f.body.startsAt).getTime() + hours * 3600000).toISOString();
const slot = (n: number) => at(24 * n);
const flag = { overrideOverlap: true, overrideReasonCode: 'customer_request' } as const;
const setPolicy = (value: 'block' | 'staff_override') =>
  withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) || jsonb_build_object('overlapPolicy', ${value}::text))`,
    ),
  );
const rows = () =>
  withTenant(f.tenant, async (tx) => (await tx.execute(sql`SELECT id FROM appointments`)).rows);
const overrideAudits = (objectId?: string) =>
  withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ objectId: string; after: unknown }>(
          objectId
            ? sql`SELECT object_id::text AS "objectId","after" FROM audit_logs WHERE action='appointment.overlap_override' AND object_id=${objectId}`
            : sql`SELECT object_id::text AS "objectId","after" FROM audit_logs WHERE action='appointment.overlap_override'`,
        )
      ).rows,
  );
const versionOf = (id: string) =>
  withTenant(
    f.tenant,
    async (tx) =>
      (await tx.execute<{ version: number }>(sql`SELECT version FROM appointments WHERE id=${id}`))
        .rows[0]!.version,
  );
const confirmedAt = async (n: number, extra: Record<string, unknown> = {}) => {
  const r = await create('owner', { ...f.body, startsAt: slot(n), status: 'confirmed', ...extra });
  expect(r.status, r.text).toBe(200);
  return json(r.text).id as string;
};

it('policy block: an overlap is SLOT_TAKEN and the override flag is OVERLAP_OVERRIDE_DISABLED', async () => {
  await setPolicy('block');
  await confirmedAt(1);
  const before = { rows: await rows(), audits: await overrideAudits() };
  const body = { ...f.body, startsAt: slot(1), status: 'confirmed' };
  const taken = await create('owner', body);
  expect(taken.status, taken.text).toBe(409);
  expect(json(taken.text).code).toBe('SLOT_TAKEN');
  const disabled = await create('owner', { ...body, ...flag });
  expect(disabled.status, disabled.text).toBe(422);
  expect(json(disabled.text).code).toBe('OVERLAP_OVERRIDE_DISABLED');
  expect(await rows()).toEqual(before.rows);
  expect(await overrideAudits()).toEqual(before.audits);
});

it('policy staff_override: flagged create overlaps, audits ids and codes only', async () => {
  await setPolicy('staff_override');
  const a = await confirmedAt(2);
  const note = 'PRIVATE-OVR 0912345678';
  const reply = await create('owner', {
    ...f.body,
    startsAt: slot(2),
    status: 'confirmed',
    internalNote: note,
    ...flag,
  });
  expect(reply.status, reply.text).toBe(200);
  const b = json(reply.text).id as string;
  const audits = await overrideAudits(b);
  expect(audits).toEqual([
    {
      objectId: b,
      after: { route: 'create', reasonCode: 'customer_request', conflictAppointmentIds: [a] },
    },
  ]);
  expect(JSON.stringify(audits)).not.toMatch(/PRIVATE-OVR|0912345678/);
  expect(f.logs.join('')).not.toMatch(/PRIVATE-OVR|0912345678/);
});

it('policy staff_override: no flag, free slot and malformed flags', async () => {
  await setPolicy('staff_override');
  await confirmedAt(3);
  const auditsBefore = await overrideAudits();
  const noFlag = await create('owner', { ...f.body, startsAt: slot(3), status: 'confirmed' });
  expect(noFlag.status, noFlag.text).toBe(409);
  expect(json(noFlag.text).code).toBe('SLOT_TAKEN');
  const free = await create('owner', { ...f.body, startsAt: slot(4), ...flag });
  expect(free.status, free.text).toBe(200);
  expect(await overrideAudits()).toEqual(auditsBefore);
  const before = await rows();
  for (const extra of [
    { overrideOverlap: true },
    { overrideReasonCode: 'customer_request' },
    { overrideOverlap: false, overrideReasonCode: 'customer_request' },
    { overrideOverlap: true, overrideReasonCode: 'nope' },
  ]) {
    const reply = await create('owner', { ...f.body, startsAt: slot(3), ...extra });
    expect(reply.status, reply.text).toBe(422);
    expect(json(reply.text).code).toBe('BAD_REQUEST');
  }
  expect(await rows()).toEqual(before);
  // propose and reject stay strict: the override fields are unknown keys there.
  const pending = await create('owner', { ...f.body, startsAt: slot(5) });
  const id = json(pending.text).id as string;
  for (const [route, body] of [
    ['propose', { version: 1, startsAt: slot(6), ...flag }],
    ['reject', { version: 1, reasonCode: 'other', ...flag }],
  ] as const) {
    const reply = await act('owner', id, route, body);
    expect(reply.status, `${route} ${reply.text}`).toBe(422);
    expect(json(reply.text).code).toBe('BAD_REQUEST');
  }
  expect(await versionOf(id)).toBe(1);
});

it('keeps shift and opening-hour checks when the override is requested', async () => {
  await setPolicy('staff_override');
  await confirmedAt(7);
  const auditsBefore = await overrideAudits();
  const prior = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ use_shifts: boolean }>(
          sql`SELECT use_shifts FROM branch_booking_settings WHERE branch_id=${f.branch}`,
        )
      ).rows[0]!.use_shifts,
  );
  try {
    await withTenant(f.tenant, (tx) =>
      tx.execute(
        sql`UPDATE branch_booking_settings SET use_shifts = true WHERE branch_id = ${f.branch}`,
      ),
    );
    const off = await create('owner', {
      ...f.body,
      startsAt: slot(7),
      status: 'confirmed',
      ...flag,
    });
    expect(off.status, off.text).toBe(409);
    expect(json(off.text).code).toBe('PERFORMER_OFF_SHIFT');
  } finally {
    await withTenant(f.tenant, (tx) =>
      tx.execute(
        sql`UPDATE branch_booking_settings SET use_shifts = ${prior} WHERE branch_id = ${f.branch}`,
      ),
    );
  }
  // 23:30 local (16:30 UTC) is after the 23:00 closing time: no frame even when overlaps are ignored.
  const late = new Date(slot(8));
  late.setUTCHours(16, 30, 0, 0);
  const closed = await create('owner', {
    ...f.body,
    startsAt: late.toISOString(),
    status: 'confirmed',
    ...flag,
  });
  expect(closed.status, closed.text).toBe(409);
  expect(json(closed.text).code).toBe('SLOT_TAKEN');
  expect(await overrideAudits()).toEqual(auditsBefore);
});

it('room-only overlap: another performer in the same room needs the override', async () => {
  const a = await confirmedAt(9);
  const body = {
    ...f.body,
    startsAt: slot(9),
    status: 'confirmed',
    performerUserId: f.actors.sale.userId,
  };
  await setPolicy('block');
  expect((await create('owner', body)).status).toBe(409);
  await setPolicy('staff_override');
  expect((await create('owner', body)).status).toBe(409);
  const reply = await create('owner', { ...body, ...flag });
  expect(reply.status, reply.text).toBe(200);
  const audits = await overrideAudits(json(reply.text).id as string);
  expect(audits).toHaveLength(1);
  expect(audits[0]!.after).toEqual({
    route: 'create',
    reasonCode: 'customer_request',
    conflictAppointmentIds: [a],
  });
});

it('unpinned performer: override picks the free qualified performer, not the busy one', async () => {
  await setPolicy('staff_override');
  const a = await confirmedAt(30);
  const reply = await create('owner', {
    ...f.body,
    startsAt: slot(30),
    status: 'confirmed',
    performerUserId: undefined,
    ...flag,
  });
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text).performerUserId).toBe(f.actors.sale.userId);
  const audits = await overrideAudits(json(reply.text).id as string);
  expect(audits).toHaveLength(1);
  expect(audits[0]!.after).toEqual({
    route: 'create',
    reasonCode: 'customer_request',
    conflictAppointmentIds: [a],
  });
});

it('unpinned resource: override picks a free room, not the full one', async () => {
  await setPolicy('staff_override');
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind,capacity) VALUES (${uuid()},${f.tenant},${f.branch},'Room 3','room',1)`,
    ),
  );
  const a = await confirmedAt(31);
  const reply = await create('owner', {
    ...f.body,
    startsAt: slot(31),
    status: 'confirmed',
    resourceId: undefined,
    ...flag,
  });
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text).resourceId).not.toBe(f.body.resourceId);
  const audits = await overrideAudits(json(reply.text).id as string);
  expect(audits).toHaveLength(1);
  expect(audits[0]!.after).toEqual({
    route: 'create',
    reasonCode: 'customer_request',
    conflictAppointmentIds: [a],
  });
});

it('capacity 2 room with another performer is no overlap; an active hold is never overridden', async () => {
  await setPolicy('staff_override');
  const room = uuid();
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind,capacity) VALUES (${room},${f.tenant},${f.branch},'Room 2','room',2)`,
    ),
  );
  const auditsBefore = await overrideAudits();
  // Capacity 2: a second performer in the same room is no overlap, with or without the flag.
  for (const [n, extra] of [
    [10, {}],
    [21, flag],
  ] as const) {
    await confirmedAt(n, { resourceId: room });
    const reply = await create('owner', {
      ...f.body,
      startsAt: slot(n),
      status: 'confirmed',
      resourceId: room,
      performerUserId: f.actors.sale.userId,
      ...extra,
    });
    expect(reply.status, reply.text).toBe(200);
  }
  expect(await overrideAudits()).toEqual(auditsBefore);
  // A proposal hold on the slot blocks the flagged request too.
  const pending = await create('owner', { ...f.body, startsAt: slot(11) });
  const proposed = await act('owner', json(pending.text).id as string, 'propose', {
    version: 1,
    startsAt: slot(12),
  });
  expect(proposed.status, proposed.text).toBe(200);
  const held = await create('owner', { ...f.body, startsAt: slot(12), ...flag });
  expect(held.status, held.text).toBe(409);
  expect(json(held.text).code).toBe('SLOT_TAKEN');
  expect(await overrideAudits()).toEqual(auditsBefore);
});

it('update: moving onto another appointment needs the override and is audited', async () => {
  const a = await confirmedAt(14);
  const b = await confirmedAt(15);
  await setPolicy('block');
  const blocked = await patch('owner', b, { version: 1, startsAt: slot(14) });
  expect(blocked.status, blocked.text).toBe(409);
  expect(json(blocked.text).code).toBe('SLOT_TAKEN');
  await setPolicy('staff_override');
  const moved = await patch('owner', b, { version: 1, startsAt: slot(14), ...flag });
  expect(moved.status, moved.text).toBe(200);
  expect(json(moved.text).version).toBe(2);
  expect(await overrideAudits(b)).toEqual([
    {
      objectId: b,
      after: { route: 'update', reasonCode: 'customer_request', conflictAppointmentIds: [a] },
    },
  ]);
  // A note-only edit with the flag audits nothing new.
  const note = await patch('owner', b, { version: 2, internalNote: 'plain note', ...flag });
  expect(note.status, note.text).toBe(200);
  expect(await overrideAudits(b)).toHaveLength(1);
  await setPolicy('block');
  const disabled = await patch('owner', b, { version: 3, startsAt: slot(14), ...flag });
  expect(disabled.status, disabled.text).toBe(422);
  expect(json(disabled.text).code).toBe('OVERLAP_OVERRIDE_DISABLED');
  expect(await versionOf(b)).toBe(3);
});

it('confirm: a pending overlap needs the flag to be confirmed and is audited', async () => {
  await setPolicy('staff_override');
  const a = await confirmedAt(16);
  const pendingBody = { ...f.body, startsAt: slot(16), ...flag };
  const first = await create('sale', pendingBody);
  expect(first.status, first.text).toBe(200);
  const p = json(first.text).id as string;
  const second = await create('sale', pendingBody);
  expect(second.status, second.text).toBe(200);
  const p2 = json(second.text).id as string;
  const target = { performerUserId: f.actors.staff.userId, resourceId: f.resource };
  const noFlag = await act('owner', p, 'confirm', { version: 1, ...target });
  expect(noFlag.status, noFlag.text).toBe(409);
  expect(json(noFlag.text).code).toBe('SLOT_TAKEN');
  const ok = await act('owner', p, 'confirm', { version: 1, ...target, ...flag });
  expect(ok.status, ok.text).toBe(200);
  const audits = await overrideAudits(p);
  expect(audits.map((x) => (x.after as { route: string }).route).sort()).toEqual([
    'confirm',
    'create',
  ]);
  const confirmAudit = audits.find((x) => (x.after as { route: string }).route === 'confirm')!;
  expect(
    (confirmAudit.after as { conflictAppointmentIds: string[] }).conflictAppointmentIds,
  ).toContain(a);
  await setPolicy('block');
  const disabled = await act('owner', p2, 'confirm', { version: 1, ...target, ...flag });
  expect(disabled.status, disabled.text).toBe(422);
  expect(json(disabled.text).code).toBe('OVERLAP_OVERRIDE_DISABLED');
  expect(await versionOf(p2)).toBe(1);
});

it('rolls back appointment, audits and outbox if the override audit fails', async () => {
  await setPolicy('staff_override');
  await confirmedAt(18);
  const before = {
    rows: await rows(),
    audits: await withTenant(
      f.tenant,
      async (tx) => (await tx.execute(sql`SELECT id FROM audit_logs`)).rows,
    ),
    events: await withTenant(
      f.tenant,
      async (tx) => (await tx.execute(sql`SELECT id FROM outbox_events`)).rows,
    ),
  };
  const writer = f.app.get(AuditWriter);
  const real = writer.record.bind(writer);
  const spy = vi
    .spyOn(writer, 'record')
    .mockImplementationOnce(real)
    .mockRejectedValueOnce(new Error('INJECTED'));
  try {
    const reply = await create('owner', {
      ...f.body,
      startsAt: slot(18),
      status: 'confirmed',
      ...flag,
    });
    expect(reply.status).toBe(500);
  } finally {
    spy.mockRestore();
  }
  expect(await rows()).toEqual(before.rows);
  expect(
    await withTenant(
      f.tenant,
      async (tx) => (await tx.execute(sql`SELECT id FROM audit_logs`)).rows,
    ),
  ).toEqual(before.audits);
  expect(
    await withTenant(
      f.tenant,
      async (tx) => (await tx.execute(sql`SELECT id FROM outbox_events`)).rows,
    ),
  ).toEqual(before.events);
});

it('permission and scope checks run before the override check', async () => {
  await setPolicy('staff_override');
  await confirmedAt(19);
  const target = await confirmedAt(20);
  const body = { ...f.body, startsAt: slot(19), status: 'confirmed', ...flag };
  const removed = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ role_id: string; scope: string }>(
          sql`DELETE FROM role_permissions WHERE tenant_id=${f.tenant} AND permission_key='appointment.create' AND role_id IN (SELECT role_id FROM user_branch_roles WHERE user_id=${f.actors.createOnly.userId}) RETURNING role_id,scope`,
        )
      ).rows,
  );
  const before = { rows: await rows(), audits: await overrideAudits() };
  try {
    for (const [actor, request, status] of [
      ['staff', () => create('staff', body), 403],
      ['sale', () => create('sale', { ...body, branchId: f.other }), 404],
      ['foreign', () => create('foreign', body), 404],
      ['createOnly', () => create('createOnly', body), 403],
      ['sale', () => patch('sale', target, { version: 1, startsAt: slot(19), ...flag }), 403],
      ['manager', () => patch('manager', target, { version: 1, startsAt: slot(19), ...flag }), 404],
    ] as const) {
      const reply = await request();
      expect(reply.status, `${actor} ${reply.text}`).toBe(status);
    }
  } finally {
    for (const r of removed)
      await withTenant(f.tenant, (tx) =>
        tx.execute(
          sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope) VALUES (${f.tenant},${r.role_id},'appointment.create',${r.scope})`,
        ),
      );
  }
  expect(await rows()).toEqual(before.rows);
  expect(await overrideAudits()).toEqual(before.audits);
  expect(await versionOf(target)).toBe(1);
});
