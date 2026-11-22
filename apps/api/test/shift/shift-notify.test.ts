import { JOB_CATALOGUE } from '@spamkt/shared';
import { v5 as uuidv5 } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { announceShiftChange, enqueueShiftNotify } from '../../src/modules/shift/shift-notify.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { fixture, sql, uuid, withTenant } from '../booking/appointments-write.fixture.js';
import { signedIn } from '../support/session-http.js';

let f: Awaited<ReturnType<typeof fixture>>;
const users: Record<string, string> = {};
const roles: Record<string, string> = {};
const manages = [['shift.manage', 'branch']];
const views = [['shift.view', 'own']];
const approves = [
  ['appointment.view', 'branch'],
  ['appointment.approve', 'branch'],
];

beforeAll(async () => {
  f = await fixture();
  const make = async (name: string, grants: string[][], branch = f.branch) => {
    const { userId } = await signedIn(f.tenant, name);
    const role = uuid();
    users[name] = userId;
    roles[name] = role;
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(
        sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${f.tenant},${name})`,
      );
      for (const [key, scope] of grants) {
        await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
          VALUES (${f.tenant},${role},${key},${scope})`);
      }
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuid()},${f.tenant},${userId},${role},${branch})`);
    });
  };
  await make('manager A', manages);
  await make('revoked manager', manages);
  await make('manager B', manages, f.other);
  await make('own A', views);
  await make('own B', views, f.other);
  await make('revoked viewer', views);
  await make('approver A', approves);
  await make('approver B', approves, f.other);
  await make('view only', [['appointment.view', 'branch']]);
  await make('approve only', [['appointment.approve', 'branch']]);
}, 60_000);

afterAll(async () => {
  await f?.close();
});

type Input = Parameters<typeof enqueueShiftNotify>[1];
const payload = (kind: Input['kind'], refId = f.branch): Input => ({
  kind,
  refId,
  branchId: f.branch,
  opId: uuid(),
  actorId: null,
  userIds: [],
  appointmentIds: [],
});

async function run(data: Input, tenantId = f.tenant) {
  const registration = WORKER_REGISTRATIONS.find((r) => r.queue === 'reminder');
  const runner = registration?.handlers['shift.notify']?.[1];
  if (!runner || !('run' in runner)) throw new Error('SHIFT_NOTIFY_RUNNER_MISSING');
  await runner.run(JOB_CATALOGUE['shift.notify'].data[1].parse(data), {
    tenantId,
    jobId: uuidv5(`${data.opId}/${data.kind}`, uuidv5.URL),
    inTenant: (fn) => withTenant(tenantId, fn),
    delay: async () => {
      throw new Error('UNEXPECTED_DELAY');
    },
    rateLimit: async () => {
      throw new Error('UNEXPECTED_RATE_LIMIT');
    },
  });
}

let sequence = 0;
async function request(userId: string, status = 'pending', decidedBy: string | null = null) {
  const id = uuid();
  const startsAt = new Date(Date.parse(f.body.startsAt) + sequence++ * 86400000);
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${f.branch},${userId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO time_off_requests
      (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by,decided_by,decided_at,decision_reason)
      VALUES (${id},${f.tenant},${f.branch},${userId},${startsAt},${startsAt}::timestamptz+interval '1 hour',
        ${status},${userId},${decidedBy}::uuid,CASE WHEN ${decidedBy}::uuid IS NULL THEN NULL ELSE now() END,
        CASE WHEN ${status} = 'rejected' THEN 'Test decision' ELSE NULL END)`);
  });
  return id;
}

const notices = (key: string, tenant = f.tenant) =>
  withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute<{ user_id: string; ref_id: string; conversation_id: string | null }>(sql`
          SELECT user_id,ref_id,conversation_id FROM notifications WHERE dedupe_key=${key}`)
      ).rows,
  );

const recipients = async (key: string) => (await notices(key)).map((r) => r.user_id).sort();
const revoke = (name: string, key: string) =>
  withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`DELETE FROM role_permissions WHERE role_id=${roles[name]} AND permission_key=${key}`,
    ),
  );

it('notifies current managers of a pending request in its branch', async () => {
  const id = await request(f.actors.staff.userId);
  const data = payload('time_off_requested', id);
  const queued = await withTenant(f.tenant, (tx) => enqueueShiftNotify(tx, data));
  expect(queued).toEqual({
    jobId: uuidv5(`${data.opId}/${data.kind}`, uuidv5.URL),
    enqueued: true,
  });
  await revoke('revoked manager', 'shift.manage');
  await run(data);
  await run(data, f.foreignTenant);
  const key = `time_off_requested:${id}`;
  expect(await recipients(key)).toEqual([f.actors.owner.userId, users['manager A']].sort());
  expect(await notices(key)).toEqual(
    expect.arrayContaining([{ user_id: users['manager A'], ref_id: id, conversation_id: null }]),
  );
  expect(await notices(key, f.foreignTenant)).toEqual([]);
});

it('excludes the requester even when they have shift.manage', async () => {
  const id = await request(users['manager A']!);
  await run(payload('time_off_requested', id));
  expect(await recipients(`time_off_requested:${id}`)).not.toContain(users['manager A']);
});

it.each(['approved', 'rejected'])(
  'notifies only the requester of a %s decision',
  async (status) => {
    const id = await request(f.actors.staff.userId, status, f.actors.owner.userId);
    await run(payload('time_off_requested', id));
    expect(await notices(`time_off_requested:${id}`)).toEqual([]);
    await run(payload('time_off_decided', id));
    expect(await recipients(`time_off_decided:${id}:${status}`)).toEqual([f.actors.staff.userId]);
  },
);

it('does not notify a manager of their own direct approval', async () => {
  const manager = users['manager A']!;
  const id = await request(manager, 'approved', manager);
  await run(payload('time_off_decided', id));
  expect(await notices(`time_off_decided:${id}:approved`)).toEqual([]);
});

it('queues one shift change for distinct affected users and skips the empty audience', async () => {
  const own = users['own A']!;
  const actor = f.actors.staff.userId;
  const userIds = [own, actor, own.toUpperCase(), users['own B']!, users['revoked viewer']!];
  const change = {
    branchId: f.branch,
    fromDate: '2030-01-07',
    toDate: '2030-01-08',
    actorId: actor,
  };
  const jobs = await withTenant(f.tenant, async (tx) => {
    await announceShiftChange(tx, {
      ...change,
      userIds,
      affectedAppointmentIds: [f.foreignAppointment],
    });
    await announceShiftChange(tx, { ...change, userIds: [], affectedAppointmentIds: [] });
    const events = await tx.execute<{ id: string; payload: object }>(sql`
      SELECT id,payload FROM outbox_events WHERE event_type='shift.changed'`);
    const expectedIds = [...new Set(userIds.map((id) => id.toLowerCase()))].sort();
    expect(events.rows.map((r) => r.payload)).toEqual(
      expect.arrayContaining([
        {
          branchId: f.branch,
          userIds: expectedIds,
          fromDate: change.fromDate,
          toDate: change.toDate,
        },
        { branchId: f.branch, userIds: [], fromDate: change.fromDate, toDate: change.toDate },
      ]),
    );
    const queued = await tx.execute<{ id: string; payload: { data: Input } }>(sql`
      SELECT id,payload FROM outbox_events WHERE event_type='queue.job' AND payload->>'type'='shift.notify'
        AND payload->'data'->>'kind' IN ('shift_changed','appointments_affected')`);
    expect(queued.rows).toHaveLength(2);
    const shiftJob = queued.rows.find((r) => r.payload.data.kind === 'shift_changed')!;
    expect(shiftJob.payload.data.userIds).toEqual(expectedIds);
    expect(events.rows.some((r) => r.id === shiftJob.payload.data.opId)).toBe(true);
    const appointmentJob = queued.rows.find(
      (r) => r.payload.data.kind === 'appointments_affected',
    )!;
    expect(appointmentJob.payload.data.opId).not.toBe(shiftJob.payload.data.opId);
    return shiftJob.payload.data;
  });
  await revoke('revoked viewer', 'shift.view');
  await run(jobs);
  expect(await recipients(`shift_changed:${jobs.opId}`)).toEqual([own]);
});

it('splits long lists into jobs of at most 200 ids, de-duplicated and idempotent', async () => {
  const ids = (n: number) => Array.from({ length: n }, () => uuid());
  const many = ids(450);
  const dup = ids(150);
  const base = { branchId: f.branch, fromDate: '2030-02-01', toDate: '2030-02-02', actorId: null };
  const run = (userIds: string[], affectedAppointmentIds: string[]) =>
    withTenant(f.tenant, async (tx) => {
      const before = (
        await tx.execute<{ id: string }>(sql`SELECT id FROM outbox_events
          WHERE event_type='queue.job' AND payload->>'type'='shift.notify'`)
      ).rows.map((r) => r.id);
      await announceShiftChange(tx, { ...base, userIds, affectedAppointmentIds });
      const rows = await tx.execute<{ id: string; payload: { data: Input } }>(sql`
        SELECT id,payload FROM outbox_events
        WHERE event_type='queue.job' AND payload->>'type'='shift.notify'`);
      return rows.rows.filter((r) => !before.includes(r.id)).map((r) => r.payload.data);
    });
  const shifts = await run(many, []);
  expect(shifts.map((j) => j.userIds.length).sort((x, y) => x - y)).toEqual([50, 200, 200]);
  expect(new Set(shifts.flatMap((j) => j.userIds))).toEqual(
    new Set(many.map((x) => x.toLowerCase())),
  );
  expect(new Set(shifts.map((j) => j.opId)).size).toBe(3);
  const affected = await run([], [...dup, ...dup.map((x) => x.toUpperCase())]);
  expect(affected).toHaveLength(1);
  expect(affected[0]!.appointmentIds).toHaveLength(150);
  expect(await run([], [])).toEqual([]);
});

it('gives one notice per manager across all batches of a change, and one per change', async () => {
  const actor = f.actors.owner.userId;
  const approver = users['approver A']!;
  const live: string[] = [];
  const liveAppointment = async (n: number) => {
    const id = `${n.toString(16).padStart(8, '0')}-${uuid().slice(9)}`;
    live.push(id);
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`INSERT INTO appointments
        (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,
         starts_at,ends_at,blocked_until)
        VALUES (${id},${f.tenant},${f.customer},${f.branch},${f.service},${f.actors.staff.userId},'pending',
          'staff',${actor},now()+interval '1 hour',now()+interval '90 minutes',now()+interval '95 minutes')`),
    );
    return id;
  };
  // Ids sort by their numeric prefix, so a live appointment opens each batch of 200.
  const ids = await Promise.all(
    Array.from({ length: 450 }, async (_, n) =>
      n % 200 === 0 ? liveAppointment(n) : `${n.toString(16).padStart(8, '0')}-${uuid().slice(9)}`,
    ),
  );
  const announce = (appointments: string[]) =>
    withTenant(f.tenant, async (tx) => {
      const before = await tx.execute<{ id: string }>(sql`SELECT id FROM outbox_events
        WHERE event_type='queue.job' AND payload->>'type'='shift.notify'`);
      await announceShiftChange(tx, {
        branchId: f.branch,
        userIds: [],
        fromDate: '2030-03-01',
        toDate: '2030-03-02',
        actorId: actor,
        affectedAppointmentIds: appointments,
      });
      const after = await tx.execute<{ id: string; payload: { data: Input } }>(sql`
        SELECT id,payload FROM outbox_events
        WHERE event_type='queue.job' AND payload->>'type'='shift.notify'`);
      const seen = new Set(before.rows.map((r) => r.id));
      return after.rows.filter((r) => !seen.has(r.id)).map((r) => r.payload.data);
    });
  const first = await announce(ids);
  expect(first).toHaveLength(3);
  const group = first[0]!.groupId!;
  expect(new Set(first.map((j) => j.groupId))).toEqual(new Set([group]));
  expect(new Set(first.map((j) => j.opId)).size).toBe(3);
  for (const job of first) await run(job);
  const mine = async (g: string) =>
    (await notices(`appointments_affected:${g}`)).filter((r) => r.user_id === approver);
  expect(await mine(group)).toHaveLength(1);

  const second = await announce([live[0]!]);
  expect(second).toHaveLength(1);
  expect(second[0]!.groupId).not.toBe(group);
  await run(second[0]!);
  expect(await mine(second[0]!.groupId!)).toHaveLength(1);
  expect(await mine(group)).toHaveLength(1);
});

it('checks live appointments and both branch grants, and retries without another push or bell', async () => {
  const id = uuid();
  const actor = f.actors.owner.userId;
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO appointments
    (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,
     starts_at,ends_at,blocked_until)
    VALUES (${id},${f.tenant},${f.customer},${f.branch},${f.service},${f.actors.staff.userId},'pending',
      'staff',${actor},now()+interval '1 hour',now()+interval '90 minutes',now()+interval '95 minutes')`),
  );
  const data = {
    ...payload('appointments_affected'),
    actorId: actor,
    appointmentIds: [id, f.foreignAppointment],
  };
  const key = `appointments_affected:${data.opId}`;
  const outbox = (condition: ReturnType<typeof sql>) =>
    withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute<{ id: string }>(
            sql`SELECT id FROM outbox_events WHERE ${condition} ORDER BY id`,
          )
        ).rows,
    );
  const bells = () =>
    outbox(sql`event_type='notifications.changed' AND payload->'userIds' ? ${users['approver A']}`);
  const pushes = () =>
    outbox(sql`event_type='queue.job' AND payload->>'type'='push.notify'
      AND payload->'data'->>'notificationId' IN (SELECT id::text FROM notifications WHERE dedupe_key=${key})`);
  const before = await bells();
  await run(data);
  expect(await notices(key)).toEqual([
    { user_id: users['approver A'], ref_id: f.branch, conversation_id: null },
  ]);
  const firstPushes = await pushes();
  const firstBells = await bells();
  expect(firstPushes).toHaveLength(1);
  expect(firstBells).toHaveLength(before.length + 1);
  await run(data);
  expect(await recipients(key)).toEqual([users['approver A']]);
  expect(await pushes()).toEqual(firstPushes);
  expect(await bells()).toEqual(firstBells);
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE appointments SET status='cancelled' WHERE id=${id}`),
  );
  const opId = uuid();
  await run({ ...data, opId });
  expect(await notices(`appointments_affected:${opId}`)).toEqual([]);
});
