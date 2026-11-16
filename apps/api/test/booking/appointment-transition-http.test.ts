import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { APPOINTMENT_STATUSES } from '@spamkt/shared';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';
let f: Awaited<ReturnType<typeof fixture>>;
let id: string;
beforeAll(async () => {
  f = await fixture();
});
beforeEach(async () => {
  f.body.startsAt = new Date(new Date(f.body.startsAt).getTime() + 86400000).toISOString();
  const r = await f.call('owner', 'POST', '/appointments', f.body);
  expect(r.status, r.text).toBe(200);
  id = json(r.text).id as string;
});
afterAll(async () => {
  await f?.close();
});
const body = (route: string) =>
  route === 'reject'
    ? { version: 1, reasonCode: 'other', note: 'PRIVATE-REJECT 0912345678' }
    : { version: 1 };
const call = (
  route: string,
  actor: Parameters<typeof f.call>[0] = 'owner',
  b: unknown = body(route),
  target = id,
) => f.call(actor, 'POST', `/appointments/${target}/${route}`, b);
const snapshot = () =>
  withTenant(f.tenant, async (tx) => ({
    row: (await tx.execute(sql`SELECT status,version FROM appointments WHERE id=${id}`)).rows,
    history: (
      await tx.execute(
        sql`SELECT from_status,to_status,reason_code,reason FROM appointment_status_history WHERE appointment_id=${id} AND from_status IS NOT NULL`,
      )
    ).rows,
    events: (
      await tx.execute(
        sql`SELECT event_type,payload FROM outbox_events WHERE payload->>'appointmentId'=${id} AND event_type != 'appointment.pending'`,
      )
    ).rows,
    audit: (
      await tx.execute(
        sql`SELECT "after" FROM audit_logs WHERE object_id=${id} AND action='appointment.status_changed'`,
      )
    ).rows,
  }));
it.each(['confirm', 'reject'])(
  '%s enforces all four permission cases and malformed ids',
  async (route) => {
    const before = await snapshot();
    for (const [actor, status] of [
      ['sale', 403],
      ['manager', 404],
      ['foreign', 404],
    ] as const)
      expect((await call(route, actor)).status).toBe(status);
    expect((await call(route, 'owner', body(route), f.foreignAppointment)).status).toBe(404);
    expect((await call(route, 'owner', body(route), 'malformed')).status).toBe(404);
    expect((await call(route, 'owner', body(route), uuid())).status).toBe(404);
    expect(await snapshot()).toEqual(before);
    expect((await call(route)).status).toBe(200);
  },
);
it.each(
  ['confirm', 'reject'].flatMap((route) =>
    APPOINTMENT_STATUSES.map((status) => ({ route, status })),
  ),
)('$route from $status follows the shared transition table', async ({ route, status }) => {
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`UPDATE appointments SET status=${status},proposed_starts_at=starts_at,proposed_ends_at=ends_at,proposed_expires_at=starts_at WHERE id=${id}`,
    );
  });
  const r = await call(route);
  expect(r.status, r.text).toBe(status === 'pending' ? 200 : 409);
  if (status !== 'pending')
    expect(json(r.text).code).toBe(
      route === 'confirm' && status === 'proposed' ? 'INVALID_STATE' : 'INVALID_TRANSITION',
    );
});
it.each(['confirm', 'reject'])(
  '%s records one history, id-only outbox and closed audit without leaking notes',
  async (route) => {
    const r = await call(route);
    expect(r.status, r.text).toBe(200);
    expect(json(r.text).version).toBe(2);
    const state = await snapshot();
    const to = route === 'confirm' ? 'confirmed' : 'rejected';
    expect(state.history).toEqual([
      {
        from_status: 'pending',
        to_status: to,
        reason_code: route === 'reject' ? 'other' : null,
        reason: route === 'reject' ? 'PRIVATE-REJECT 0912345678' : null,
      },
    ]);
    expect(state.events).toEqual([
      { event_type: `appointment.${to}`, payload: { appointmentId: id } },
    ]);
    expect(state.audit).toEqual([
      {
        after: {
          from: 'pending',
          to,
          ...(route === 'reject' ? { reasonCode: 'other' } : {}),
        },
      },
    ]);
    expect(JSON.stringify(state.audit) + f.logs.join('')).not.toMatch(/PRIVATE-REJECT|0912345678/);
    expect((await call(route)).status).toBe(409);
    expect(await snapshot()).toEqual(state);
  },
);
it.each(['status', 'to'])('rejects Sale body escalation via %s without changes', async (key) => {
  // Add approval to the existing Sale role: only one role per user/branch is permitted.
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
      SELECT tenant_id,role_id,'appointment.approve','branch' FROM user_branch_roles
      WHERE user_id=${f.actors.sale.userId} AND branch_id=${f.branch}`);
  });
  try {
    const before = await snapshot();
    for (const route of ['confirm', 'reject'])
      expect((await call(route, 'sale', { ...body(route), [key]: 'confirmed' })).status).toBe(422);
    expect(await snapshot()).toEqual(before);
  } finally {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`DELETE FROM role_permissions WHERE permission_key='appointment.approve'
        AND role_id IN (SELECT role_id FROM user_branch_roles
          WHERE user_id=${f.actors.sale.userId} AND branch_id=${f.branch})`);
    });
  }
});
it('requires a resource on confirmation even when none was saved', async () => {
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE appointments SET resource_id=NULL WHERE id=${id}`);
  });
  const r = await call('confirm');
  expect(r.status, r.text).toBe(422);
  expect(json(r.text).code).toBe('RESOURCE_REQUIRED');
});
it.each([
  { version: 0 },
  { version: 1, reasonCode: 'unbounded' },
  { version: 1, reasonCode: 'other', note: 'x'.repeat(301) },
])('strictly validates reject input %j', async (b) => {
  expect((await call('reject', 'owner', b)).status).toBe(422);
});
it('rolls back the complete transition when audit fails', async () => {
  const before = await snapshot();
  const spy = vi
    .spyOn(f.app.get(AuditWriter), 'record')
    .mockRejectedValueOnce(new Error('INJECTED'));
  try {
    expect((await call('reject')).status).toBe(500);
  } finally {
    spy.mockRestore();
  }
  expect(await snapshot()).toEqual(before);
});
