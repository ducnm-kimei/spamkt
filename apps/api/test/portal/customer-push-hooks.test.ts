// S12-03c; CLAUDE.md invariants 1, 7, 8: every appointment change the customer is told about
// enqueues exactly one `customer_push.appointment` job in the change's own transaction (rolled back
// with it), keyed by appointment + kind + mark so a state that comes back (confirm -> cancel ->
// confirm) is a new job. Fixtures of booking/appointment-jobs.test.ts and appointment-reminder.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { v5 as uuidv5 } from 'uuid';
import { processAppointmentReminders } from '../../src/modules/booking/appointment-reminder.repository.js';
import { enqueueCustomerPushForStatus } from '../../src/modules/portal/push/customer-push.job.js';
import { fixture, json, sql, uuid, withTenant } from '../booking/appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  await f?.close();
});

const JOB = 'customer_push.appointment';
let day = 0;
/** A start no other test of this file uses (the performer would otherwise overlap). */
const startAt = (extraMs = 0) =>
  new Date(Date.parse(f.body.startsAt) + ++day * 86_400_000 + extraMs).toISOString();

interface Created {
  readonly id: string;
  readonly version: number;
  readonly startsAt: string;
}
async function create(status?: 'confirmed'): Promise<Created> {
  const reply = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt: startAt(),
    ...(status === undefined ? {} : { status }),
  });
  expect(reply.status, reply.text).toBe(200);
  return json(reply.text) as unknown as Created;
}
const post = async (id: string, action: string, body: Record<string, unknown>) => {
  const reply = await f.call('owner', 'POST', `/appointments/${id}/${action}`, body);
  expect(reply.status, reply.text).toBe(200);
  return json(reply.text) as unknown as Created;
};
const jobs = (id: string) =>
  withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ id: string; kind: string; payload: Record<string, unknown> }>(sql`
        SELECT id::text, payload->'data'->>'kind' AS kind, payload
          FROM outbox_events
         WHERE event_type = 'queue.job' AND payload->>'type' = ${JOB}
           AND payload->'data'->>'appointmentId' = ${id}
         ORDER BY payload->'data'->>'kind', id`)
      ).rows,
  );
const kinds = async (id: string) => (await jobs(id)).map((j) => j.kind);
const jobIdOf = (id: string, kind: string, mark: string | number) =>
  uuidv5(`${id.toLowerCase()}/customer-push/${kind}/${mark}`, uuidv5.URL);

describe('customer push hooks', () => {
  it('a new pending appointment enqueues nothing', async () => {
    const a = await create();
    expect(await jobs(a.id)).toEqual([]);
  });

  it('silent delete has no customer push when notifyCustomer is false', async () => {
    const cancelled = await create('confirmed');
    const reply = await f.call('owner', 'POST', `/appointments/${cancelled.id}/cancel`, {
      version: cancelled.version,
      reasonCode: 'other',
      notifyCustomer: false,
    });
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text).status).toBe('cancelled');
    expect(await kinds(cancelled.id)).toEqual(['appointment_confirmed']);
  });

  it('confirm enqueues one appointment_confirmed job keyed by the new version', async () => {
    const a = await create();
    const saved = await post(a.id, 'confirm', { version: a.version });
    const rows = await jobs(a.id);
    expect(rows.map((j) => j.kind)).toEqual(['appointment_confirmed']);
    expect(rows[0]!.id).toBe(jobIdOf(a.id, 'appointment_confirmed', saved.version));
    expect(rows[0]!.payload).toMatchObject({
      tenantId: f.tenant,
      type: JOB,
      version: 1,
      data: { appointmentId: a.id, kind: 'appointment_confirmed' },
    });
  });

  it('reject, propose and cancel each enqueue one job of their kind', async () => {
    const rejected = await create();
    await post(rejected.id, 'reject', { version: rejected.version, reasonCode: 'other' });
    expect(await kinds(rejected.id)).toEqual(['appointment_rejected']);

    const proposed = await create();
    await post(proposed.id, 'propose', {
      version: proposed.version,
      startsAt: new Date(Date.parse(proposed.startsAt) + 3_600_000).toISOString(),
    });
    expect(await kinds(proposed.id)).toEqual(['appointment_proposed']);

    const cancelled = await create('confirmed');
    await post(cancelled.id, 'cancel', { version: cancelled.version, reasonCode: 'other' });
    expect(await kinds(cancelled.id)).toEqual(['appointment_cancelled', 'appointment_confirmed']);
  });

  it('a confirmed appointment created by staff enqueues one appointment_confirmed job', async () => {
    const a = await create('confirmed');
    const rows = await jobs(a.id);
    expect(rows.map((j) => j.kind)).toEqual(['appointment_confirmed']);
    expect(rows[0]!.id).toBe(jobIdOf(a.id, 'appointment_confirmed', a.version));
  });

  it('rescheduling a confirmed appointment enqueues one appointment_rescheduled job', async () => {
    const a = await create('confirmed');
    const reply = await f.call('owner', 'PATCH', `/appointments/${a.id}`, {
      version: a.version,
      startsAt: startAt(),
    });
    expect(reply.status, reply.text).toBe(200);
    const saved = json(reply.text) as unknown as Created;
    const rows = await jobs(a.id);
    expect(rows.map((j) => j.kind)).toEqual(['appointment_confirmed', 'appointment_rescheduled']);
    expect(rows.find((j) => j.kind === 'appointment_rescheduled')!.id).toBe(
      jobIdOf(a.id, 'appointment_rescheduled', saved.version),
    );
  });

  it('a performer, resource or note edit enqueues nothing', async () => {
    const a = await create('confirmed');
    const reply = await f.call('owner', 'PATCH', `/appointments/${a.id}`, {
      version: a.version,
      internalNote: 'a private note',
    });
    expect(reply.status, reply.text).toBe(200);
    expect(await kinds(a.id)).toEqual(['appointment_confirmed']); // the creation only
  });

  it('confirm -> cancel -> confirm again makes distinct jobs', async () => {
    const a = await create();
    const confirmed = await post(a.id, 'confirm', { version: a.version });
    const cancelled = await post(a.id, 'cancel', {
      version: confirmed.version,
      reasonCode: 'other',
    });
    // A state that comes back (the version is in the key) is a new job; the same one twice is not.
    await withTenant(f.tenant, async (tx) => {
      await enqueueCustomerPushForStatus(tx, a.id, 'confirmed', cancelled.version + 1);
      await enqueueCustomerPushForStatus(tx, a.id, 'confirmed', cancelled.version + 1);
    });
    const ids = (await jobs(a.id)).map((j) => j.id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids)).toEqual(
      new Set([
        jobIdOf(a.id, 'appointment_confirmed', confirmed.version),
        jobIdOf(a.id, 'appointment_cancelled', cancelled.version),
        jobIdOf(a.id, 'appointment_confirmed', cancelled.version + 1),
      ]),
    );
  });

  it('a status the customer is not told about enqueues nothing', async () => {
    const a = await create('confirmed');
    await withTenant(f.tenant, async (tx) => {
      for (const to of ['pending', 'checked_in', 'in_progress', 'completed', 'no_show'] as const)
        await enqueueCustomerPushForStatus(tx, a.id, to, 9);
    });
    expect(await kinds(a.id)).toEqual(['appointment_confirmed']);
  });

  it('a rolled-back change leaves no job', async () => {
    const a = await create();
    await expect(
      withTenant(f.tenant, async (tx) => {
        await enqueueCustomerPushForStatus(tx, a.id, 'rejected', 5);
        throw new Error('ROLLBACK');
      }),
    ).rejects.toThrow('ROLLBACK');
    expect(await jobs(a.id)).toEqual([]);
  });
});

describe('customer push hook of the reminder scan', () => {
  const start = '2027-01-15T03:00:00.000Z'; // 10:00 Vietnam
  const early = Date.parse('2027-01-13T03:00:00Z');
  const due = Date.parse('2027-01-14T03:00:00Z'); // the 24h reminder is due
  async function reminderAppointment() {
    const id = uuid();
    const customer = uuid();
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`UPDATE tenants SET settings = jsonb_set(settings, '{booking}',
        ${JSON.stringify({ reminders: { reminder_24h: true, reminder_2h: true } })}::jsonb)`);
      await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
        VALUES (${customer},${f.tenant},'manual','Reminder customer')`);
      await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,starts_at,ends_at,blocked_until)
        VALUES (${id},${f.tenant},${customer},${f.branch},${f.service},${f.actors.staff.userId},'confirmed','staff',${f.actors.owner.userId},
        ${start}::timestamptz,${start}::timestamptz+interval '30 minutes',${start}::timestamptz+interval '35 minutes')`);
    });
    return { id, customer };
  }
  const scan = (id: string, now: number) =>
    withTenant(f.tenant, (tx) => processAppointmentReminders(tx, id, start, now));
  const reminderId = (id: string) =>
    withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute<{ id: string }>(sql`SELECT id::text FROM appointment_reminders
          WHERE appointment_id = ${id} AND kind = 'reminder_24h'`)
        ).rows[0]!.id,
    );

  it('a due reminder enqueues exactly one job, however often it is scanned', async () => {
    const a = await reminderAppointment();
    await scan(a.id, early);
    expect(await jobs(a.id)).toEqual([]); // planned, not due
    await scan(a.id, due);
    await scan(a.id, due);
    const rows = await jobs(a.id);
    expect(rows.map((j) => j.kind)).toEqual(['appointment_reminder']);
    expect(rows[0]!.id).toBe(jobIdOf(a.id, 'appointment_reminder', await reminderId(a.id)));
  });

  it('an opted-out customer gets no job', async () => {
    const a = await reminderAppointment();
    await scan(a.id, early);
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`INSERT INTO opt_outs(tenant_id,customer_id,status,source,changed_by,changed_at)
        VALUES (${f.tenant},${a.customer},'opted_out','staff',${f.actors.owner.userId},now())`),
    );
    await scan(a.id, due);
    expect(await jobs(a.id)).toEqual([]);
  });
});
