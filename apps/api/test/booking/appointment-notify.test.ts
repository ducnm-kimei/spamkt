// S4-11a: appointment.notify (pending / pending_overdue) recipients. The expected lists are
// written by hand from the roles below, never computed with appointmentScopeWhere.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { v5 as uuidv5 } from 'uuid';
import { jobRequestSchema } from '@spamkt/shared';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { signedIn } from '../support/session-http.js';
import { fixture, withTenant, sql, uuid } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
const users: Record<string, string> = {};
beforeAll(async () => {
  f = await fixture();
  const make = async (
    name: string,
    perms: [string, string][],
    branch: string | null,
    opts: { status?: string; assignee?: boolean; removeRole?: boolean } = {},
  ) => {
    const { userId } = await signedIn(f.tenant, name);
    users[name] = userId;
    await withTenant(f.tenant, async (tx) => {
      const role = uuid();
      await tx.execute(
        sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${f.tenant},${name})`,
      );
      for (const [key, scope] of perms)
        await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
          VALUES (${f.tenant},${role},${key},${scope})`);
      if (!opts.removeRole)
        await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
          VALUES (${uuid()},${f.tenant},${userId},${role},${branch})`);
      if (opts.status === 'disabled')
        await tx.execute(
          sql`UPDATE users SET status='disabled',disabled_at=now() WHERE id=${userId}`,
        );
      if (opts.assignee)
        await tx.execute(sql`INSERT INTO customer_assignees(tenant_id,customer_id,user_id,kind)
          VALUES (${f.tenant},${f.customer},${userId},'sale')`);
    });
  };
  const both = (scope: string): [string, string][] => [
    ['appointment.view', scope],
    ['appointment.approve', scope],
  ];
  await make('chain owner', both('all'), null);
  await make('tenant approver B', both('all'), f.other);
  await make('manager A', both('branch'), f.branch);
  await make('manager B', both('branch'), f.other);
  await make('sale A', [['appointment.view', 'branch']], f.branch);
  await make('approve only', [['appointment.approve', 'branch']], f.branch);
  await make('performer', [['appointment.view', 'own']], f.branch);
  await make('manager inactive', both('branch'), f.branch, { status: 'disabled' });
  await make('manager removed', both('branch'), f.branch, { removeRole: true });
  // appointment.approve supports branch/all; assigned visibility is supplied by appointment.view.
  await make(
    'assignee',
    [
      ['appointment.view', 'assigned'],
      ['appointment.approve', 'branch'],
    ],
    f.branch,
    { assignee: true },
  );
  await make('not assignee', both('assigned'), f.branch);
});
afterAll(async () => {
  await f?.close();
});

async function run(appointmentId: string, kind: string, tenantId = f.tenant) {
  const handler = WORKER_REGISTRATIONS.filter((r) => r.queue === 'reminder')
    .flatMap((r) => Object.entries(r.handlers))
    .find(([key]) => key === 'appointment.notify')?.[1]?.[1] as JobRunner;
  expect(handler).toBeDefined();
  await handler.run(
    { appointmentId, kind },
    {
      tenantId,
      jobId: uuidv5(`${appointmentId}/notify/${kind}/${kind}`, uuidv5.URL),
      inTenant: (fn) => withTenant(tenantId, fn),
      delay: async () => {
        throw new Error('UNEXPECTED_DELAY');
      },
      rateLimit: async () => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    },
  );
}
async function appointment(status = 'pending', startMinutes = 60) {
  const id = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${f.branch},${users.performer}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,
       starts_at,ends_at,blocked_until)
      VALUES (${id},${f.tenant},${f.customer},${f.branch},${f.service},${users.performer},${status},'staff',
       ${f.actors.owner.userId},now()+make_interval(mins => ${startMinutes}),
       now()+make_interval(mins => ${startMinutes + 30}),now()+make_interval(mins => ${startMinutes + 35}))`);
  });
  return id;
}
const rowsOf = (id: string, tenant = f.tenant) =>
  withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute<{
          user_id: string;
          kind: string;
          conversation_id: string | null;
          ref_id: string;
          dedupe_key: string;
        }>(
          sql`SELECT user_id::text,kind,conversation_id,ref_id::text,dedupe_key FROM notifications
          WHERE ref_id=${id}`,
        )
      ).rows,
  );
const bells = () =>
  withTenant(f.tenant, async (tx) =>
    (
      await tx.execute<{ payload: { userIds: string[] } }>(sql`SELECT payload FROM outbox_events
        WHERE event_type='notifications.changed'`)
    ).rows.flatMap((r) => r.payload.userIds),
  );
const expected = () =>
  [
    f.actors.owner.userId,
    users['chain owner'],
    users['tenant approver B'],
    users['manager A'],
    users.assignee,
  ].sort();

it.each(['appointment_pending', 'appointment_pending_overdue'])(
  '%s reaches exactly the users who may view and approve the appointment',
  async (kind) => {
    const id = await appointment();
    await run(id, kind);
    const rows = await rowsOf(id);
    const got = rows.map((r) => r.user_id).sort();
    // The seeded owner role holds view+approve `all`; the fixture's manager is branch B only.
    expect(got).toContain(users['tenant approver B']);
    expect(got).not.toContain(users['manager B']);
    expect(got).toEqual(expected());
    for (const row of rows) {
      expect(row.kind).toBe(kind);
      expect(row.conversation_id).toBeNull();
      expect(row.ref_id).toBe(id);
      expect(row.dedupe_key).toBe(`${kind}:${id}`);
    }
    expect(await rowsOf(id, f.foreignTenant)).toEqual([]);
  },
);
it('a second run adds no row and rings the bell only for new recipients', async () => {
  const id = await appointment();
  await run(id, 'appointment_pending');
  const before = (await bells()).length;
  await run(id, 'appointment_pending');
  expect((await rowsOf(id)).length).toBe(expected().length);
  expect((await bells()).length).toBe(before);
});
it('writes nothing when the appointment is no longer pending, or past its start for overdue', async () => {
  const confirmed = await appointment('confirmed');
  await run(confirmed, 'appointment_pending');
  expect(await rowsOf(confirmed)).toEqual([]);
  const past = await appointment('pending', -1);
  await run(past, 'appointment_pending_overdue');
  expect(await rowsOf(past)).toEqual([]);
});
it("another tenant's appointment id writes nothing and does not fail", async () => {
  await run(f.foreignAppointment, 'appointment_pending', f.tenant);
  expect(await rowsOf(f.foreignAppointment, f.foreignTenant)).toEqual([]);
  const id = await appointment();
  await run(id, 'appointment_pending', f.foreignTenant);
  expect(await rowsOf(id)).toEqual([]);
});
it('a role that lost approve no longer receives', async () => {
  const id = await appointment();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`DELETE FROM role_permissions WHERE permission_key='appointment.approve'
      AND role_id IN (SELECT role_id FROM user_branch_roles WHERE user_id=${users['manager A']})`),
  );
  await run(id, 'appointment_pending');
  expect((await rowsOf(id)).map((r) => r.user_id)).not.toContain(users['manager A']);
});
it('the job data has only the id and the kind', () => {
  const parsed = jobRequestSchema.safeParse({
    tenantId: f.tenant,
    type: 'appointment.notify',
    version: 1,
    data: { appointmentId: uuid(), kind: 'appointment_pending', customerName: 'x' },
  });
  expect(parsed.success).toBe(false);
});
