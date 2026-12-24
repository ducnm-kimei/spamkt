import { beforeAll, afterAll, beforeEach, expect, it, vi } from 'vitest';
import { APPOINTMENT_STATUSES } from '@spamkt/shared';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';
let f: Awaited<ReturnType<typeof fixture>>;
let id: string;
const routes = ['check-in', 'start', 'complete', 'cancel', 'no-show'] as const;
type Route = (typeof routes)[number];
const sources = {
  'check-in': 'confirmed',
  start: 'checked_in',
  complete: 'in_progress',
  cancel: 'confirmed',
  'no-show': 'confirmed',
};
const targets = {
  'check-in': 'checked_in',
  start: 'in_progress',
  complete: 'completed',
  cancel: 'cancelled',
  'no-show': 'no_show',
};
const privateText = 'PRIVATE-SESSION-0912345678';
const body = (route: Route) =>
  route === 'cancel' ? { version: 1, reasonCode: 'other', note: privateText } : { version: 1 };
const call = (
  route: Route,
  actor: Parameters<typeof f.call>[0] = 'owner',
  raw: unknown = body(route),
  target = id,
) => f.call(actor, 'POST', `/appointments/${target}/${route}`, raw);
const setStatus = (status: string, future = false) =>
  withTenant(f.tenant, async (tx) => {
    const start = new Date(Date.now() + (future ? 3600000 : -3600000));
    await tx.execute(
      sql`UPDATE appointments SET status=${status}, starts_at=${start}, ends_at=${new Date(+start + 1800000)}, blocked_until=${new Date(+start + 2100000)}, proposed_starts_at=${start}, proposed_ends_at=${new Date(+start + 1800000)}, proposed_expires_at=${start} WHERE id=${id}`,
    );
  });
const state = () =>
  withTenant(f.tenant, async (tx) => ({
    row: (await tx.execute(sql`SELECT status,version FROM appointments WHERE id=${id}`)).rows,
    history: (
      await tx.execute(
        sql`SELECT from_status,to_status,reason_code,reason FROM appointment_status_history WHERE appointment_id=${id} AND from_status IS NOT NULL`,
      )
    ).rows,
    events: (
      await tx.execute(
        sql`SELECT event_type,payload FROM outbox_events WHERE payload->>'appointmentId'=${id} AND event_type!='appointment.pending'`,
      )
    ).rows,
    audit: (
      await tx.execute(
        sql`SELECT "after" FROM audit_logs WHERE object_id=${id} AND action='appointment.status_changed'`,
      )
    ).rows,
    notes: (
      await tx.execute(
        sql`SELECT customer_id,appointment_id,branch_id,body_enc FROM customer_clinical_notes WHERE appointment_id=${id}`,
      )
    ).rows,
    visibility: (
      await tx.execute(
        sql`SELECT v.customer_id,v.visibility FROM customer_clinical_visibility v JOIN customer_clinical_notes n ON n.tenant_id=v.tenant_id AND n.id=v.item_id WHERE v.item_kind='note' AND n.appointment_id=${id}`,
      )
    ).rows,
  }));
beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  await f?.close();
});
beforeEach(async () => {
  f.body.startsAt = new Date(new Date(f.body.startsAt).getTime() + 86400000).toISOString();
  const r = await f.call('owner', 'POST', '/appointments', f.body);
  expect(r.status, r.text).toBe(200);
  id = json(r.text).id as string;
});
it.each(routes)('%s enforces four permission cases and malformed ids', async (route) => {
  await setStatus(sources[route]);
  const before = await state();
  const denied =
    route === 'start' || route === 'complete'
      ? 'createOnly'
      : route === 'check-in'
        ? 'noAccess'
        : 'staff';
  expect((await call(route, denied)).status).toBe(403);
  expect((await call(route, 'manager')).status).toBe(404);
  expect((await call(route, 'foreign')).status).toBe(404);
  expect((await call(route, 'owner', body(route), f.foreignAppointment)).status).toBe(404);
  expect((await call(route, 'owner', body(route), 'malformed')).status).toBe(404);
  expect((await call(route, denied, body(route), 'malformed')).status).toBe(403);
  expect(await state()).toEqual(before);
  const r = await call(route);
  expect(r.status, r.text).toBe(200);
  const saved = await state();
  expect(saved.row).toEqual([{ status: targets[route], version: 2 }]);
  expect(saved.history).toEqual([
    {
      from_status: sources[route],
      to_status: targets[route],
      reason_code: route === 'cancel' ? 'other' : null,
      reason: route === 'cancel' ? privateText : null,
    },
  ]);
  expect(saved.events).toEqual([
    {
      event_type: `appointment.${targets[route]}`,
      payload:
        route === 'complete'
          ? expect.objectContaining({
              appointmentId: id,
              customerId: f.customer,
              branchId: f.branch,
            })
          : { appointmentId: id },
    },
  ]);
  expect(saved.audit).toEqual([
    {
      after: {
        from: sources[route],
        to: targets[route],
        ...(route === 'cancel' ? { reasonCode: 'other' } : {}),
      },
    },
  ]);
  expect(
    JSON.stringify(saved.audit) + JSON.stringify(saved.events) + f.logs.join(''),
  ).not.toContain(privateText);
});
it.each(routes.flatMap((route) => APPOINTMENT_STATUSES.map((status) => ({ route, status }))))(
  '$route from $status follows the spa edges',
  async ({ route, status }) => {
    await setStatus(status);
    const before = await state();
    const r = await call(route);
    const allowed = status === sources[route] || (route === 'cancel' && status === 'proposed');
    expect(r.status, r.text).toBe(allowed ? 200 : 409);
    if (!allowed) {
      expect(json(r.text).code).toBe('INVALID_TRANSITION');
      expect(await state()).toEqual(before);
    }
  },
);
it.each(['check-in', 'cancel', 'no-show'] as const)(
  'Sale assigned can %s only for own customer',
  async (route) => {
    await setStatus(sources[route]);
    await withTenant(f.tenant, async (tx) =>
      tx.execute(
        sql`DELETE FROM customer_assignees WHERE customer_id=${f.customer} AND user_id=${f.actors.sale.userId}`,
      ),
    );
    try {
      expect((await call(route, 'sale')).status).toBe(404);
    } finally {
      await withTenant(f.tenant, async (tx) =>
        tx.execute(
          sql`INSERT INTO customer_assignees(tenant_id,customer_id,user_id,kind) VALUES (${f.tenant},${f.customer},${f.actors.sale.userId},'sale')`,
        ),
      );
    }
    expect((await call(route, 'sale')).status).toBe(200);
  },
);
it.each(['start', 'complete'] as const)('%s needs approval or the assigned KTV', async (route) => {
  await setStatus(sources[route]);
  // A viewer who is neither approver nor the assigned performer sees no such appointment.
  expect((await call(route, 'sale')).status).toBe(404);
  expect((await call(route, 'createOnly')).status).toBe(403);
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id) VALUES (${f.tenant},${f.branch},${f.actors.owner.userId}) ON CONFLICT DO NOTHING`,
    );
    await tx.execute(
      sql`UPDATE appointments SET performer_user_id=${f.actors.owner.userId} WHERE id=${id}`,
    );
  });
  expect((await call(route, 'staff')).status).toBe(404);
  await withTenant(f.tenant, async (tx) =>
    tx.execute(
      sql`UPDATE appointments SET performer_user_id=${f.actors.staff.userId} WHERE id=${id}`,
    ),
  );
  expect((await call(route, 'staff')).status).toBe(200);
});
it('assigned KTV can check in only their own appointment', async () => {
  await setStatus('confirmed');
  await withTenant(f.tenant, async (tx) =>
    tx.execute(
      sql`UPDATE appointments SET performer_user_id=${f.actors.owner.userId} WHERE id=${id}`,
    ),
  );
  expect((await call('check-in', 'staff')).status).toBe(404);
  await withTenant(f.tenant, async (tx) =>
    tx.execute(
      sql`UPDATE appointments SET performer_user_id=${f.actors.staff.userId} WHERE id=${id}`,
    ),
  );
  expect((await call('check-in', 'staff')).status).toBe(200);
});
it.each(routes)('%s rejects unknown body keys and stale versions without writes', async (route) => {
  await setStatus(sources[route]);
  const before = await state();
  for (const key of ['to', 'status'])
    expect((await call(route, 'owner', { ...body(route), [key]: 'completed' })).status).toBe(422);
  const stale = await call(route, 'owner', { ...body(route), version: 2 });
  expect(stale.status).toBe(409);
  expect(json(stale.text).code).toBe('VERSION_CONFLICT');
  expect(await state()).toEqual(before);
});
it('no-show before startsAt returns NOT_STARTED without writes', async () => {
  await setStatus('confirmed', true);
  const before = await state();
  const r = await call('no-show');
  expect(r.status).toBe(409);
  expect(json(r.text).code).toBe('NOT_STARTED');
  expect(await state()).toEqual(before);
});
it('completion replay writes nothing and leaves exactly one completed event', async () => {
  await setStatus('in_progress');
  expect((await call('complete')).status).toBe(200);
  const before = await state();
  const replay = await call('complete', 'owner', { version: 2 });
  expect(replay.status).toBe(409);
  expect(json(replay.text).code).toBe('INVALID_TRANSITION');
  expect(before.events).toEqual([
    {
      event_type: 'appointment.completed',
      payload: expect.objectContaining({ appointmentId: id, customerId: f.customer }),
    },
  ]);
  expect(await state()).toEqual(before);
});
const consent = (status: 'granted' | 'withdrawn') =>
  withTenant(f.tenant, async (tx) =>
    tx.execute(
      sql`INSERT INTO consents(id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (${uuid()},${f.tenant},${f.customer},${f.branch},'clinical_data',${status},'v1','staff_attested',${f.actors.owner.userId})`,
    ),
  );
it.each(['saved', 'permission', 'consent', 'branch'] as const)(
  'complete clinical note: %s',
  async (mode) => {
    await setStatus('in_progress');
    await consent(mode === 'consent' ? 'withdrawn' : 'granted');
    const actor = mode === 'permission' ? 'createOnly' : 'owner';
    if (mode === 'permission')
      await withTenant(f.tenant, async (tx) =>
        tx.execute(
          sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope) SELECT tenant_id,role_id,'appointment.approve','all' FROM user_branch_roles WHERE user_id=${f.actors.createOnly.userId}`,
        ),
      );
    try {
      const r = await call('complete', actor, {
        version: 1,
        clinicalNote: {
          kind: 'session_note',
          body: privateText,
          ...(mode === 'branch' ? { branchId: f.foreignTenant } : {}),
        },
      });
      if (mode === 'branch') {
        expect(r.status, r.text).toBe(422);
        expect((await state()).row).toEqual([{ status: 'in_progress', version: 1 }]);
        return;
      }
      expect(r.status, r.text).toBe(200);
      expect(json(r.text).clinicalNote).toEqual(
        mode === 'saved'
          ? { saved: true }
          : { saved: false, reason: mode === 'consent' ? 'consent' : 'permission' },
      );
      expect(r.text).not.toContain(privateText);
      const saved = await state();
      expect(saved.row).toEqual([{ status: 'completed', version: 2 }]);
      expect(saved.notes).toHaveLength(mode === 'saved' ? 1 : 0);
      // S13-03b: the session note gets its visibility row (no portal settings: internal).
      expect(saved.visibility).toEqual(
        mode === 'saved' ? [{ customer_id: f.customer, visibility: 'internal' }] : [],
      );
      if (mode === 'saved')
        expect(saved.notes[0]).toMatchObject({
          appointment_id: id,
          customer_id: f.customer,
          branch_id: f.branch,
        });
      const sensitiveOutputs = await withTenant(f.tenant, async (tx) => ({
        audit: (await tx.execute(sql`SELECT * FROM audit_logs`)).rows,
        events: (await tx.execute(sql`SELECT * FROM outbox_events`)).rows,
      }));
      expect(JSON.stringify(sensitiveOutputs) + f.logs.join('')).not.toContain(privateText);
    } finally {
      if (mode === 'permission')
        await withTenant(f.tenant, async (tx) =>
          tx.execute(
            sql`DELETE FROM role_permissions WHERE permission_key='appointment.approve' AND role_id IN (SELECT role_id FROM user_branch_roles WHERE user_id=${f.actors.createOnly.userId})`,
          ),
        );
    }
  },
);
it('rolls back completion when clinical audit fails', async () => {
  await setStatus('in_progress');
  await consent('granted');
  const before = await state();
  const audit = f.app.get(AuditWriter);
  const original = audit.record.bind(audit);
  const spy = vi
    .spyOn(audit, 'record')
    .mockImplementation((tx, entry) =>
      entry.action === 'customer.clinical_changed'
        ? Promise.reject(new Error('INJECTED'))
        : original(tx, entry),
    );
  try {
    expect(
      (
        await call('complete', 'owner', {
          version: 1,
          clinicalNote: { kind: 'session_note', body: privateText },
        })
      ).status,
    ).toBe(500);
  } finally {
    spy.mockRestore();
  }
  expect(await state()).toEqual(before);
});
