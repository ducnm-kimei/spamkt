import { afterAll, beforeAll, expect, it } from 'vitest';
import { v5 as uuidv5 } from 'uuid';
import { jobRequestSchema } from '@spamkt/shared';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  await f?.close();
});
const expiry = 'booking.proposal_expiry';
const overdue = 'booking.pending_overdue';
class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
async function run(type: string, data: Record<string, unknown>, tenantId = f.tenant) {
  const entries = WORKER_REGISTRATIONS.filter((r) => r.queue === 'reminder').flatMap((r) =>
    Object.entries(r.handlers),
  );
  const handler = entries.find(([key]) => key === type)?.[1]?.[1];
  expect(handler, `${type} must be registered`).toBeDefined();
  const runner = handler as JobRunner;
  const mark = type === expiry ? data.proposedStartsAt : 'pending_overdue';
  try {
    await runner.run(data, {
      tenantId,
      jobId: uuidv5(`${data.appointmentId}/${mark}`, uuidv5.URL),
      inTenant: (fn) => withTenant(tenantId, fn),
      delay: async (ms) => {
        throw new Delayed(ms);
      },
      rateLimit: async () => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    });
  } catch (error) {
    if (error instanceof Delayed) return error.ms;
    throw error;
  }
  return null;
}
const settings = (slaMinutes: number | null) =>
  withTenant(f.tenant, (tx) => updateTenantProfile(tx, f.tenant, { slaMinutes }));
async function appointment(
  status = 'pending',
  ageMinutes = 20,
  startMinutes = 60,
  proposalMinutes = -1,
) {
  const id = uuid();
  return withTenant(f.tenant, async (tx) => {
    const { rows } = await tx.execute<{ mark: Date | string }>(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,status,source,created_by,
       created_at,starts_at,ends_at,blocked_until,proposed_starts_at,proposed_ends_at,proposed_expires_at)
      VALUES (${id},${f.tenant},${f.customer},${f.branch},${f.service},${f.actors.staff.userId},${f.resource},${status},'staff',${f.actors.owner.userId},
       now()-make_interval(mins => ${ageMinutes}),now()+make_interval(mins => ${startMinutes}),
       now()+make_interval(mins => ${startMinutes + 30}),now()+make_interval(mins => ${startMinutes + 35}),
       date_trunc('milliseconds',now())+make_interval(mins => ${proposalMinutes}),
       now()+make_interval(mins => ${proposalMinutes + 30}),now()+make_interval(mins => ${proposalMinutes}))
      RETURNING proposed_starts_at AS mark`);
    if (status === 'proposed')
      await tx.execute(sql`INSERT INTO appointment_holds
        (id,tenant_id,kind,appointment_id,branch_id,performer_user_id,resource_id,starts_at,ends_at,blocked_until,expires_at)
        SELECT ${uuid()},tenant_id,'proposal',id,branch_id,performer_user_id,resource_id,
          proposed_starts_at,proposed_ends_at,proposed_ends_at,now()+interval '1 minute'
        FROM appointments WHERE id=${id}`);
    return { appointmentId: id, proposedStartsAt: new Date(rows[0]!.mark).toISOString() };
  });
}
const state = (id: string, tenant = f.tenant) =>
  withTenant(tenant, async (tx) => ({
    row: (await tx.execute(sql`SELECT status,version FROM appointments WHERE id=${id}`)).rows,
    history: (
      await tx.execute(sql`SELECT from_status,to_status,actor_kind,actor_user_id,reason_code,reason
        FROM appointment_status_history WHERE appointment_id=${id}`)
    ).rows,
    holds: (
      await tx.execute(sql`SELECT released_at IS NOT NULL AS released
        FROM appointment_holds WHERE appointment_id=${id}`)
    ).rows,
    events: (
      await tx.execute(sql`SELECT id,event_type,payload FROM outbox_events
        WHERE payload->>'appointmentId'=${id} ORDER BY id`)
    ).rows,
    audit: (await tx.execute(sql`SELECT actor_kind,"after" FROM audit_logs WHERE object_id=${id}`))
      .rows,
  }));
it('registers strict booking job envelopes on reminder', () => {
  for (const type of [expiry, overdue]) {
    const data = {
      appointmentId: uuid(),
      ...(type === expiry ? { proposedStartsAt: new Date().toISOString() } : {}),
    };
    const envelope = { tenantId: uuid(), type, version: 1, data };
    expect(jobRequestSchema.safeParse(envelope).success).toBe(true);
    expect(
      jobRequestSchema.safeParse({ ...envelope, data: { ...data, token: 'secret' } }).success,
    ).toBe(false);
    if (type === expiry)
      expect(
        jobRequestSchema.safeParse({
          ...envelope,
          data: { ...data, proposedStartsAt: 'invalid' },
        }).success,
      ).toBe(false);
  }
});
it('expires a due proposal once with system history, audit, cancelled event and released hold', async () => {
  const data = await appointment('proposed');
  expect(await run(expiry, data)).toBeNull();
  const first = await state(data.appointmentId);
  expect(first.row).toEqual([{ status: 'cancelled', version: 2 }]);
  expect(first.history).toEqual([
    {
      from_status: 'proposed',
      to_status: 'cancelled',
      actor_kind: 'system',
      actor_user_id: null,
      reason_code: 'proposal_expired',
      reason: null,
    },
  ]);
  expect(first.holds).toEqual([{ released: true }]);
  expect(first.events).toEqual([
    {
      id: uuidv5(`${data.appointmentId}/cancelled`, uuidv5.URL),
      event_type: 'appointment.cancelled',
      payload: { appointmentId: data.appointmentId },
    },
  ]);
  expect(first.audit).toEqual([
    {
      actor_kind: 'system',
      after: { from: 'proposed', to: 'cancelled', reasonCode: 'proposal_expired' },
    },
  ]);
  expect(await run(expiry, data)).toBeNull();
  expect(await state(data.appointmentId)).toEqual(first);
});
it.each(['confirmed', 'changed mark'])('leaves a proposal with %s alone', async (kind) => {
  const data = await appointment('proposed');
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      kind === 'confirmed'
        ? sql`UPDATE appointments SET status='confirmed' WHERE id=${data.appointmentId}`
        : sql`UPDATE appointments SET proposed_starts_at=proposed_starts_at+interval '1 minute' WHERE id=${data.appointmentId}`,
    ),
  );
  const before = await state(data.appointmentId);
  expect(await run(expiry, data)).toBeNull();
  expect(await state(data.appointmentId)).toEqual(before);
});
it('delays an unexpired proposal in rounds of at most 300 seconds', async () => {
  const data = await appointment('proposed', 20, 60, 60);
  const before = await state(data.appointmentId);
  expect(await run(expiry, data)).toBe(300000);
  expect(await state(data.appointmentId)).toEqual(before);
});
it('SLA null ends overdue processing without an event', async () => {
  await settings(null);
  const data = await appointment();
  const before = await state(data.appointmentId);
  expect(await run(overdue, { appointmentId: data.appointmentId })).toBeNull();
  expect(await state(data.appointmentId)).toEqual(before);
});
it('re-reads a changed threshold after each wait and emits only once', async () => {
  await settings(60);
  const { appointmentId } = await appointment();
  const data = { appointmentId };
  expect(await run(overdue, data)).toBe(300000);
  expect((await state(appointmentId)).events).toEqual([]);
  await settings(5);
  expect(await run(overdue, data)).toBeNull();
  const first = await state(appointmentId);
  expect(first.row).toEqual([{ status: 'pending', version: 1 }]);
  expect(first.history).toEqual([]);
  expect(first.audit).toEqual([]);
  expect(first.events).toEqual([
    {
      id: uuidv5(`${appointmentId}/pending_overdue/event`, uuidv5.URL),
      event_type: 'appointment.pending_overdue',
      payload: data,
    },
  ]);
  expect(await run(overdue, data)).toBeNull();
  expect(await state(appointmentId)).toEqual(first);
  // S4-11a: the one outbox insert enqueued exactly one appointment.notify job; the rerun, none.
  const notifyJobs = () =>
    withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute(sql`SELECT payload FROM outbox_events WHERE event_type='queue.job'
            AND payload->>'type'='appointment.notify' AND payload->'data'->>'appointmentId'=${appointmentId}`)
        ).rows,
    );
  expect((await notifyJobs()).map((r) => (r.payload as { data: unknown }).data)).toEqual([
    { appointmentId, kind: 'appointment_pending_overdue' },
  ]);
});
it.each(['confirmed', 'past start'])('does not alert or change a %s appointment', async (kind) => {
  await settings(5);
  const { appointmentId } = await appointment(
    kind === 'confirmed' ? 'confirmed' : 'pending',
    20,
    kind === 'past start' ? -1 : 60,
  );
  const before = await state(appointmentId);
  expect(await run(overdue, { appointmentId })).toBeNull();
  expect(await state(appointmentId)).toEqual(before);
});
it.each([expiry, overdue])('%s cannot see or change another tenant appointment', async (type) => {
  await settings(5);
  const data = await appointment(type === expiry ? 'proposed' : 'pending');
  const before = await state(data.appointmentId);
  expect(await run(type, data, f.foreignTenant)).toBeNull();
  expect(await state(data.appointmentId)).toEqual(before);
  expect((await state(data.appointmentId, f.foreignTenant)).row).toEqual([]);
});
it('POST pending enqueues once on retry, confirmed enqueues assignment and reminder, and propose enqueues the marked expiry', async () => {
  const key = uuid();
  const pending = await f.call('sale', 'POST', '/appointments', f.body, key);
  expect(pending.status, pending.text).toBe(200);
  const appointmentId = json(pending.text).id as string;
  expect((await f.call('sale', 'POST', '/appointments', f.body, key)).status).toBe(200);
  const jobs = () =>
    withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute(sql`SELECT id,payload
          FROM outbox_events WHERE event_type='queue.job' AND payload->'data'->>'appointmentId'=${appointmentId}
          ORDER BY payload->>'type'`)
        ).rows,
    );
  expect(await jobs()).toEqual([
    {
      id: uuidv5(
        `${appointmentId.toLowerCase()}/notify/appointment_pending/appointment_pending`,
        uuidv5.URL,
      ),
      payload: {
        tenantId: f.tenant,
        type: 'appointment.notify',
        version: 1,
        jobId: uuidv5(
          `${appointmentId.toLowerCase()}/notify/appointment_pending/appointment_pending`,
          uuidv5.URL,
        ),
        data: { appointmentId, kind: 'appointment_pending' },
      },
    },
    {
      id: uuidv5(`${appointmentId}/pending_overdue`, uuidv5.URL),
      payload: {
        tenantId: f.tenant,
        type: overdue,
        version: 1,
        jobId: uuidv5(`${appointmentId}/pending_overdue`, uuidv5.URL),
        data: { appointmentId },
      },
    },
  ]);
  const proposedStartsAt = new Date(Date.parse(f.body.startsAt) + 3600000).toISOString();
  const proposed = await f.call('owner', 'POST', `/appointments/${appointmentId}/propose`, {
    version: 1,
    startsAt: proposedStartsAt,
  });
  expect(proposed.status, proposed.text).toBe(200);
  expect(await jobs()).toContainEqual({
    id: uuidv5(`${appointmentId}/${proposedStartsAt}`, uuidv5.URL),
    payload: {
      tenantId: f.tenant,
      type: expiry,
      version: 1,
      jobId: uuidv5(`${appointmentId}/${proposedStartsAt}`, uuidv5.URL),
      data: { appointmentId, proposedStartsAt },
    },
  });
  const confirmed = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    status: 'confirmed',
  });
  expect(confirmed.status, confirmed.text).toBe(200);
  const confirmedId = json(confirmed.text).id as string;
  const assignedJobId = uuidv5(
    `${confirmedId}/notify/appointment_assigned/${f.actors.staff.userId}:${json(confirmed.text).version}`,
    uuidv5.URL,
  );
  const customerPushJobId = uuidv5(
    `${confirmedId.toLowerCase()}/customer-push/appointment_confirmed/${json(confirmed.text).version}`,
    uuidv5.URL,
  );
  const reminderJobId = uuidv5(
    `${confirmedId.toLowerCase()}/reminder/${json(confirmed.text).startsAt}/${json(confirmed.text).version}`,
    uuidv5.URL,
  );
  expect(
    await withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute(sql`SELECT id,payload FROM outbox_events
          WHERE event_type='queue.job' AND payload->'data'->>'appointmentId'=${confirmedId}
          ORDER BY payload->>'type'`)
        ).rows,
    ),
  ).toEqual([
    {
      id: assignedJobId,
      payload: {
        tenantId: f.tenant,
        type: 'appointment.notify',
        version: 1,
        jobId: assignedJobId,
        data: { appointmentId: confirmedId, kind: 'appointment_assigned' },
      },
    },
    {
      id: customerPushJobId,
      payload: {
        tenantId: f.tenant,
        type: 'customer_push.appointment',
        version: 1,
        jobId: customerPushJobId,
        data: { appointmentId: confirmedId, kind: 'appointment_confirmed' },
      },
    },
    {
      id: reminderJobId,
      payload: {
        tenantId: f.tenant,
        type: 'reminder.appointment',
        version: 1,
        jobId: reminderJobId,
        data: { appointmentId: confirmedId, startsAt: json(confirmed.text).startsAt },
      },
    },
  ]);
});
