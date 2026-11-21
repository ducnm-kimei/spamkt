import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let id: string;
beforeAll(async () => {
  f = await fixture();
});
beforeEach(async () => {
  f.body.startsAt = new Date(Date.parse(f.body.startsAt) + 86400000).toISOString();
  const created = await f.call('owner', 'POST', '/appointments', f.body);
  expect(created.status, created.text).toBe(200);
  id = json(created.text).id as string;
  const confirmed = await f.call('owner', 'POST', `/appointments/${id}/confirm`, { version: 1 });
  expect(confirmed.status, confirmed.text).toBe(200);
});
afterAll(async () => {
  await f?.close();
});
const ack = (actor: Parameters<typeof f.call>[0] = 'staff', target = id) =>
  f.call(actor, 'POST', `/appointments/${target}/ack`, {});
const snapshot = () =>
  withTenant(f.tenant, async (tx) => ({
    row: (
      await tx.execute(sql`SELECT performer_ack_at,performer_ack_by,version,updated_at
        FROM appointments WHERE id=${id}`)
    ).rows[0]!,
    audit: (
      await tx.execute(sql`SELECT actor_id,object_id,"before","after" FROM audit_logs
        WHERE object_id=${id} AND action='appointment.acknowledged'`)
    ).rows,
    events: (
      await tx.execute(sql`SELECT id FROM outbox_events WHERE payload->>'appointmentId'=${id}`)
    ).rows,
  }));

it('records the performer once, preserves version and emits no domain event on retries', async () => {
  const before = await snapshot();
  const first = await ack();
  expect(first.status, first.text).toBe(200);
  const result = json(first.text);
  expect(result.id).toBe(id);
  expect(new Date(result.performerAckAt as string).toISOString()).toBe(result.performerAckAt);
  const saved = await snapshot();
  expect(new Date(saved.row.performer_ack_at as Date).toISOString()).toBe(result.performerAckAt);
  expect(saved.row.performer_ack_by).toBe(f.actors.staff.userId);
  expect(saved.row.version).toBe(2);
  expect(saved.audit).toEqual([
    { actor_id: f.actors.staff.userId, object_id: id, before: null, after: null },
  ]);
  expect(saved.events).toEqual(before.events);
  const retry = await ack();
  expect(retry.status, retry.text).toBe(200);
  expect(json(retry.text)).toEqual(result);
  expect(await snapshot()).toEqual(saved);
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE appointments SET status='checked_in' WHERE id=${id}`);
  });
  const checkedIn = await ack();
  expect(checkedIn.status, checkedIn.text).toBe(200);
  expect(json(checkedIn.text)).toEqual(result);
  expect(await snapshot()).toEqual(saved);
});

it('checks view permission, performer identity, scope, tenant and malformed ids without writes', async () => {
  const before = await snapshot();
  for (const [actor, status] of [
    ['createOnly', 403],
    ['owner', 404],
    ['sale', 404],
    ['manager', 404],
    ['foreign', 404],
  ] as const)
    expect((await ack(actor)).status).toBe(status);
  for (const target of ['not-a-uuid', uuid(), f.foreignAppointment])
    expect((await ack('staff', target)).status).toBe(404);
  expect(await snapshot()).toEqual(before);
});

it('rejects an unacknowledged pending appointment', async () => {
  const created = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt: new Date(Date.parse(f.body.startsAt) + 3600000).toISOString(),
  });
  expect(created.status, created.text).toBe(200);
  const response = await ack('staff', json(created.text).id as string);
  expect(response.status, response.text).toBe(409);
  expect(json(response.text).code).toBe('INVALID_STATE');
});

it('rechecks revoked view permission even after acknowledgement', async () => {
  expect((await ack()).status).toBe(200);
  const before = await snapshot();
  const removed = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ role_id: string; scope: string }>(sql`DELETE FROM role_permissions
      WHERE permission_key='appointment.view' AND role_id IN
        (SELECT role_id FROM user_branch_roles WHERE user_id=${f.actors.staff.userId})
      RETURNING role_id,scope`)
      ).rows,
  );
  expect(removed.length).toBeGreaterThan(0);
  try {
    expect((await ack()).status).toBe(403);
    expect(await snapshot()).toEqual(before);
  } finally {
    await withTenant(f.tenant, async (tx) => {
      for (const row of removed)
        await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
          VALUES (${f.tenant},${row.role_id},'appointment.view',${row.scope})`);
    });
  }
});

it('hides appointments at archived branches', async () => {
  const before = await snapshot();
  await withTenant(f.tenant, async (tx) => {
    // Keep appointment.view effective after archiving the appointment's branch.
    await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
      SELECT ${uuid()},tenant_id,user_id,role_id,${f.other} FROM user_branch_roles
      WHERE user_id=${f.actors.staff.userId} AND branch_id=${f.branch}`);
    await tx.execute(sql`UPDATE branches SET status='archived',archived_at=clock_timestamp()
      WHERE id=${f.branch}`);
  });
  try {
    expect((await ack()).status).toBe(404);
    expect(await snapshot()).toEqual(before);
  } finally {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(
        sql`UPDATE branches SET status='active',archived_at=NULL WHERE id=${f.branch}`,
      );
      await tx.execute(sql`DELETE FROM user_branch_roles
        WHERE user_id=${f.actors.staff.userId} AND branch_id=${f.other}`);
    });
  }
});

it.each(['internalNote', 'startsAt', 'performerUserId'] as const)(
  'preserves or clears both acknowledgement columns when editing %s',
  async (field) => {
    expect((await ack()).status).toBe(200);
    const saved = await snapshot();
    if (field === 'performerUserId')
      await withTenant(f.tenant, async (tx) => {
        await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
          VALUES (${f.tenant},${f.branch},${f.actors.owner.userId}) ON CONFLICT DO NOTHING`);
        await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
          VALUES (${f.tenant},${f.branch},${f.actors.owner.userId},${f.service}) ON CONFLICT DO NOTHING`);
      });
    const value =
      field === 'internalNote'
        ? 'Updated note'
        : field === 'startsAt'
          ? new Date(Date.parse(f.body.startsAt) + 3600000).toISOString()
          : f.actors.owner.userId;
    const response = await f.call('owner', 'PATCH', `/appointments/${id}`, {
      version: 2,
      [field]: value,
    });
    expect(response.status, response.text).toBe(200);
    const updated = await snapshot();
    expect(updated.row.version).toBe(3);
    expect(updated.row.performer_ack_at).toEqual(
      field === 'internalNote' ? saved.row.performer_ack_at : null,
    );
    expect(updated.row.performer_ack_by).toBe(
      field === 'internalNote' ? f.actors.staff.userId : null,
    );
  },
);
