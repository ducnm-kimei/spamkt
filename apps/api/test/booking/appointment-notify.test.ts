// S4-11a: appointment.notify (pending / pending_overdue) recipients. The expected lists are
// written by hand from the roles below, never computed with appointmentScopeWhere.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { PublicBookingWriteService } from '../../src/modules/booking/public/public-booking-write.service.js';
import * as notify from '../../src/modules/booking/appointment-notify.js';
import {
  emitCreated,
  projection,
  type Row,
} from '../../src/modules/booking/appointment-write.repository.js';
import { v5 as uuidv5 } from 'uuid';
import { jobRequestSchema } from '@spamkt/shared';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { signedIn } from '../support/session-http.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';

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
  await make('performer B', [['appointment.view', 'own']], f.branch);
  await withTenant(f.foreignTenant, (tx) =>
    tx.execute(sql`UPDATE users SET full_name='performer' WHERE id=${f.actors.foreign.userId}`),
  );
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
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
    SELECT tenant_id,role_id,'appointment.approve','branch' FROM user_branch_roles WHERE user_id=${users['manager A']}`),
  );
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

async function setPerformer(id: string, userId: string) {
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${f.branch},${userId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`UPDATE appointments SET performer_user_id=${userId} WHERE id=${id}`);
  });
}
it.each(['confirmed', 'checked_in', 'in_progress'])(
  'assigned in %s reaches only the current own-view performer',
  async (status) => {
    const id = await appointment(status);
    await run(id, 'appointment_assigned');
    expect(await rowsOf(id)).toEqual([
      expect.objectContaining({
        user_id: users.performer,
        dedupe_key: `appointment_assigned:${id}:${users.performer}`,
      }),
    ]);
    expect(await rowsOf(id, f.foreignTenant)).toEqual([]);
    await run(id, 'appointment_assigned', f.foreignTenant);
    expect(await rowsOf(id)).toHaveLength(1);
  },
);
it.each(['approve only', 'manager inactive'])(
  'assigned excludes current performer %s',
  async (name) => {
    const id = await appointment('confirmed');
    await setPerformer(id, users[name]!);
    await run(id, 'appointment_assigned');
    expect(await rowsOf(id)).toEqual([]);
  },
);
it('a delayed assignment job excludes the former performer and dedupes A → B → A', async () => {
  const id = await appointment('confirmed');
  await setPerformer(id, users['performer B']!);
  await run(id, 'appointment_assigned');
  expect((await rowsOf(id)).map((r) => r.user_id)).toEqual([users['performer B']]);
  await setPerformer(id, users.performer!);
  await run(id, 'appointment_assigned');
  await setPerformer(id, users['performer B']!);
  await run(id, 'appointment_assigned');
  await setPerformer(id, users.performer!);
  await run(id, 'appointment_assigned');
  expect((await rowsOf(id)).map((r) => r.user_id).sort()).toEqual(
    [users.performer, users['performer B']].sort(),
  );
});
it.each(['pending', 'cancelled', 'completed'])('assigned ignores %s', async (status) => {
  const id = await appointment(status);
  await run(id, 'appointment_assigned');
  expect(await rowsOf(id)).toEqual([]);
});
async function proposal() {
  const id = await appointment();
  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(Buffer.from(token, 'base64url')).digest();
  const startsAt = new Date(Date.parse(f.body.startsAt) + 3600000).toISOString();
  await withTenant(f.tenant, async (tx) => {
    const accountId = uuid();
    const conversationId = uuid();
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${accountId},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO conversations
      (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${conversationId},${f.tenant},${accountId},${f.branch},'user',${f.customer},${f.customer},'new',now(),now())`);
    await tx.execute(sql`UPDATE appointments SET status='proposed',resource_id=${f.resource},
      proposed_starts_at=${new Date(startsAt)},proposed_ends_at=${new Date(Date.parse(startsAt) + 1800000)},
      proposed_expires_at=now()+interval '1 hour' WHERE id=${id}`);
    await tx.execute(sql`INSERT INTO booking_links(id,tenant_id,branch_id,customer_id,conversation_id,appointment_id,purpose,token_digest,expires_at,created_by)
      VALUES (${uuid()},${f.tenant},${f.branch},${f.customer},${conversationId},${id},'proposal',${digest},now()+interval '1 hour',${f.actors.owner.userId})`);
  });
  return { id, token, startsAt };
}
const jobs = (id: string, kind: string) =>
  withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{
          payload: { data: { appointmentId: string; kind: string } };
        }>(sql`SELECT payload FROM outbox_events
    WHERE event_type='queue.job' AND payload->>'type'='appointment.notify'
      AND payload->'data'->>'appointmentId'=${id} AND payload->'data'->>'kind'=${kind}`)
      ).rows,
  );
it('proposal failure reaches the approve matrix once per proposal and ignores stale state', async () => {
  const { id, startsAt } = await proposal();
  await run(id, 'appointment_proposal_failed');
  await run(id, 'appointment_proposal_failed');
  expect((await rowsOf(id)).map((r) => r.user_id).sort()).toEqual(expected());
  expect(
    (await rowsOf(id)).every(
      (r) => r.dedupe_key === `appointment_proposal_failed:${id}:${startsAt}`,
    ),
  ).toBe(true);
  expect(await rowsOf(id, f.foreignTenant)).toEqual([]);
  const stale = await appointment('confirmed');
  await run(stale, 'appointment_proposal_failed');
  expect(await rowsOf(stale)).toEqual([]);
});
it('SLOT_TAKEN survives rollback, repeat clicks and enqueue failure unchanged', async () => {
  // This performer has no service skill, so confirmation cannot allocate its proposed slot.
  const { id, token } = await proposal();
  const service = f.app.get(PublicBookingWriteService);
  for (let i = 0; i < 2; i += 1) {
    await expect(service.confirmProposal(f.tenant, token)).rejects.toMatchObject({
      code: 'SLOT_TAKEN',
      status: 409,
    });
    await run(id, 'appointment_proposal_failed');
  }
  expect(await jobs(id, 'appointment_proposal_failed')).toHaveLength(1);
  expect((await rowsOf(id)).map((r) => r.user_id).sort()).toEqual(expected());
  const spy = vi
    .spyOn(notify, 'enqueueAppointmentNotify')
    .mockRejectedValueOnce(new Error('INJECTED'));
  try {
    await expect(service.confirmProposal(f.tenant, token)).rejects.toMatchObject({
      code: 'SLOT_TAKEN',
      status: 409,
    });
    expect(spy).toHaveBeenCalledOnce();
  } finally {
    spy.mockRestore();
  }
  await expect(service.confirmProposal(f.tenant, 'bad')).rejects.toMatchObject({
    code: 'BOOKING_LINK_INVALID',
    status: 404,
  });
  expect(await jobs(id, 'appointment_proposal_failed')).toHaveLength(1);
});
it('successful customer confirmation emits one assignment and no failure notification', async () => {
  const { id, token } = await proposal();
  await setPerformer(id, f.actors.staff.userId);
  await expect(
    f.app.get(PublicBookingWriteService).confirmProposal(f.tenant, token),
  ).resolves.toMatchObject({ status: 'confirmed' });
  expect(await jobs(id, 'appointment_assigned')).toHaveLength(1);
  expect(await jobs(id, 'appointment_proposal_failed')).toEqual([]);
  await run(id, 'appointment_proposal_failed');
  expect(await rowsOf(id)).toEqual([]);
});
it('emitCreated with no performer emits no assignment job', async () => {
  // DB requires a performer for confirmed rows; exercise this defensive emitter branch directly.
  const id = await appointment('confirmed');
  await withTenant(f.tenant, async (tx) => {
    const row = (await tx.execute<Row>(sql`SELECT ${projection} FROM appointments WHERE id=${id}`))
      .rows[0]!;
    await emitCreated(tx, { ...row, performerUserId: null });
  });
  expect(await jobs(id, 'appointment_assigned')).toEqual([]);
});
let sequence = 10;
async function createStaff(status: 'pending' | 'confirmed') {
  const startsAt = new Date(Date.parse(f.body.startsAt) + sequence++ * 86400000).toISOString();
  const r = await f.call('owner', 'POST', '/appointments', { ...f.body, startsAt, status });
  expect(r.status, r.text).toBe(200);
  return json(r.text).id as string;
}
it('staff confirmation and confirmed creation each emit one assignment', async () => {
  const pending = await createStaff('pending');
  const r = await f.call('owner', 'POST', `/appointments/${pending}/confirm`, { version: 1 });
  expect(r.status, r.text).toBe(200);
  expect(await jobs(pending, 'appointment_assigned')).toHaveLength(1);
  const confirmed = await createStaff('confirmed');
  expect(await jobs(confirmed, 'appointment_assigned')).toHaveLength(1);
});
it('PATCH A → B → A dedupes A, unchanged performer adds no job, pending rejects reassignment', async () => {
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${f.branch},${users['performer B']}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
      VALUES (${f.tenant},${f.branch},${users['performer B']},${f.service}) ON CONFLICT DO NOTHING`);
  });
  const id = await createStaff('confirmed');
  await run(id, 'appointment_assigned');
  for (const [version, performerUserId] of [
    [1, users['performer B']],
    [2, f.actors.staff.userId],
    [3, f.actors.staff.userId],
  ] as const) {
    const r = await f.call('owner', 'PATCH', `/appointments/${id}`, { version, performerUserId });
    expect(r.status, r.text).toBe(200);
    await run(id, 'appointment_assigned');
  }
  expect(await jobs(id, 'appointment_assigned')).toHaveLength(3);
  expect((await rowsOf(id)).map((r) => r.user_id).sort()).toEqual(
    [f.actors.staff.userId, users['performer B']].sort(),
  );
  const pending = await createStaff('pending');
  expect(
    (
      await f.call('owner', 'PATCH', `/appointments/${pending}`, {
        version: 1,
        performerUserId: users['performer B'],
      })
    ).status,
  ).toBe(409);
  expect(await jobs(pending, 'appointment_assigned')).toEqual([]);
});

it.each([false, true])(
  'assignment events survive A → B → A with intermediate delivery=%s',
  async (deliverAtB) => {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
        VALUES (${f.tenant},${f.branch},${users['performer B']}) ON CONFLICT DO NOTHING`);
      await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
        VALUES (${f.tenant},${f.branch},${users['performer B']},${f.service}) ON CONFLICT DO NOTHING`);
    });
    const id = await createStaff('pending');
    const confirmed = await f.call('owner', 'POST', `/appointments/${id}/confirm`, { version: 1 });
    expect(confirmed.status, confirmed.text).toBe(200);
    const delivered = new Set<string>();
    const drain = async () => {
      const queued = await withTenant(
        f.tenant,
        async (tx) =>
          (
            await tx.execute<{
              id: string;
              payload: { data: { appointmentId: string; kind: string } };
            }>(sql`
          SELECT id,payload FROM outbox_events WHERE event_type='queue.job'
          AND payload->>'type'='appointment.notify' AND payload->'data'->>'appointmentId'=${id}
          AND payload->'data'->>'kind'='appointment_assigned'`)
          ).rows,
      );
      for (const job of queued) {
        if (delivered.has(job.id)) continue;
        await run(job.payload.data.appointmentId, job.payload.data.kind);
        delivered.add(job.id);
      }
    };
    const toB = await f.call('owner', 'PATCH', `/appointments/${id}`, {
      version: 2,
      performerUserId: users['performer B'],
    });
    expect(toB.status, toB.text).toBe(200);
    if (deliverAtB) await drain();
    const toA = await f.call('owner', 'PATCH', `/appointments/${id}`, {
      version: 3,
      performerUserId: f.actors.staff.userId,
    });
    expect(toA.status, toA.text).toBe(200);
    await drain();
    const rows = (await rowsOf(id)).filter((row) => row.kind === 'appointment_assigned');
    expect(rows.filter((row) => row.user_id === f.actors.staff.userId)).toHaveLength(1);
    expect(rows.filter((row) => row.user_id === users['performer B'])).toHaveLength(
      deliverAtB ? 1 : 0,
    );
    expect(await jobs(id, 'appointment_assigned')).toHaveLength(3);
  },
);
