// S28-06; owner decision 22/12/2026 (Q-97): the per-tenant job closing past-due appointments.
import { pastDueCutoffMs } from '@spamkt/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { appointmentPastDueHandlers } from '../../src/modules/booking/appointment-past-due.job.js';
import {
  applyTransition,
  loadForTransition,
} from '../../src/modules/booking/appointment-transition.repository.js';
import type { JobHandlers } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { setTenantStatus } from '../support/bare-tenant-fixture.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';

const JOB = 'booking.appointment_past_due';
let f: Awaited<ReturnType<typeof fixture>>;
let foreign: { branch: string; service: string };
beforeAll(async () => {
  f = await fixture();
  foreign = await withTenant(
    f.foreignTenant,
    async (tx) =>
      (
        await tx.execute<{ branch: string; service: string }>(sql`SELECT
          branch_id::text AS branch,service_id::text AS service
          FROM appointments WHERE id=${f.foreignAppointment}`)
      ).rows[0]!,
  );
});
afterAll(async () => {
  await f?.close();
});

const MINUTE = 60_000;
const past = (extraMinutes = 0) => pastDueCutoffMs(Date.now()) - (1 + extraMinutes) * MINUTE;
const today = () => pastDueCutoffMs(Date.now()) + MINUTE;
const future = () => Date.now() + 2 * 86_400_000;

const registered = (): JobHandlers =>
  WORKER_REGISTRATIONS.find((r) => r.queue === 'maintenance')!.handlers;

async function run(
  tenantId = f.tenant,
  handlers: JobHandlers = registered(),
  jobId: string = uuid(),
) {
  const handler = handlers[JOB]?.[1];
  if (!handler || !('handle' in handler)) throw new Error(`${JOB} must be registered`);
  await withTenant(tenantId, (tx) => handler.handle(tx, {}, { tenantId, jobId }));
}

async function appointment(status: string, startsAt: number, proposedAt = startsAt) {
  const id = uuid();
  const at = (ms: number) => new Date(ms);
  const proposed = status === 'proposed';
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,status,source,created_by,
       starts_at,ends_at,blocked_until,proposed_starts_at,proposed_ends_at,proposed_expires_at)
      VALUES (${id},${f.tenant},${f.customer},${f.branch},${f.service},${f.actors.staff.userId},${f.resource},${status},'staff',${f.actors.owner.userId},
       ${at(startsAt)},${at(startsAt + 30 * MINUTE)},${at(startsAt + 35 * MINUTE)},
       ${proposed ? at(proposedAt) : null},${proposed ? at(proposedAt + 30 * MINUTE) : null},
       ${proposed ? at(proposedAt) : null})`);
    if (proposed)
      await tx.execute(sql`INSERT INTO appointment_holds
        (id,tenant_id,kind,appointment_id,branch_id,performer_user_id,resource_id,starts_at,ends_at,blocked_until,expires_at)
        SELECT ${uuid()},tenant_id,'proposal',id,branch_id,performer_user_id,resource_id,
          proposed_starts_at,proposed_ends_at,proposed_ends_at,now()+interval '1 minute'
        FROM appointments WHERE id=${id}`);
  });
  return id;
}

async function foreignPending() {
  const id = uuid();
  const startsAt = past();
  await withTenant(f.foreignTenant, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.foreignTenant},${foreign.branch},${f.actors.foreign.userId})
      ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${id},${f.foreignTenant},${f.foreignCustomer},${foreign.branch},${foreign.service},${f.actors.foreign.userId},
       ${new Date(startsAt)},${new Date(startsAt + 30 * MINUTE)},${new Date(startsAt + 30 * MINUTE)},
       'pending','staff',${f.actors.foreign.userId})`);
  });
  return id;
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
const statusOf = async (id: string, tenant = f.tenant) => (await state(id, tenant)).row;
const continuations = () =>
  withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ jobId: string }>(sql`SELECT id::text AS "jobId" FROM outbox_events
          WHERE event_type='queue.job' AND payload->>'type'=${JOB}`)
      ).rows,
  );
const customerPushes = (ids: string[]) =>
  withTenant(f.tenant, async (tx) => {
    const found = [];
    for (const id of ids)
      found.push(
        ...(
          await tx.execute(sql`SELECT payload FROM outbox_events
            WHERE payload->>'type' LIKE 'customer_push%' AND payload->'data'->>'appointmentId'=${id}`)
        ).rows,
      );
    return found;
  });

const closed = (from: string, to: string, reasonCode: string) => ({
  row: [{ status: to, version: 2 }],
  history: [
    {
      from_status: from,
      to_status: to,
      actor_kind: 'system',
      actor_user_id: null,
      reason_code: reasonCode,
      reason: null,
    },
  ],
  audit: [{ actor_kind: 'system', after: { from, to, reasonCode } }],
});

it('closes past pending, proposed and confirmed as system without telling the customer', async () => {
  const pending = await appointment('pending', past());
  const proposed = await appointment('proposed', past());
  const confirmed = await appointment('confirmed', past());
  await run();
  expect(await state(pending)).toMatchObject(closed('pending', 'cancelled', 'appointment_expired'));
  expect(await state(proposed)).toMatchObject({
    ...closed('proposed', 'cancelled', 'proposal_expired'),
    holds: [{ released: true }],
  });
  expect(await state(confirmed)).toMatchObject(
    closed('confirmed', 'no_show', 'appointment_auto_no_show'),
  );
  expect(await customerPushes([pending, proposed, confirmed])).toEqual([]);
});

it('leaves started, finished, today, future and re-proposed appointments alone', async () => {
  const ids = [
    await appointment('checked_in', past()),
    await appointment('in_progress', past()),
    await appointment('completed', past()),
    await appointment('pending', today()),
    await appointment('confirmed', today()),
    await appointment('pending', future()),
    await appointment('confirmed', future()),
    await appointment('proposed', past(), future()),
  ];
  const before = await Promise.all(ids.map((id) => state(id)));
  await run();
  expect(await Promise.all(ids.map((id) => state(id)))).toEqual(before);
});

it('still closes an appointment of an archived branch', async () => {
  const id = await appointment('confirmed', past());
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE branches SET status='archived',archived_at=clock_timestamp() WHERE id=${f.branch}`,
    ),
  );
  try {
    await run();
    expect(await statusOf(id)).toEqual([{ status: 'no_show', version: 2 }]);
  } finally {
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`UPDATE branches SET status='active',archived_at=NULL WHERE id=${f.branch}`),
    );
  }
});

it('takes one batch, then continues in a follow-up job', async () => {
  await run();
  const first = await appointment('pending', past(3));
  const second = await appointment('pending', past(2));
  const third = await appointment('pending', past(1));
  await run(f.tenant, appointmentPastDueHandlers(2));
  expect(await statusOf(first)).toEqual([{ status: 'cancelled', version: 2 }]);
  expect(await statusOf(second)).toEqual([{ status: 'cancelled', version: 2 }]);
  expect(await statusOf(third)).toEqual([{ status: 'pending', version: 1 }]);
  const next = await continuations();
  expect(next).toHaveLength(1);
  await run(f.tenant, appointmentPastDueHandlers(2), next[0]!.jobId);
  expect(await statusOf(third)).toEqual([{ status: 'cancelled', version: 2 }]);
  expect(await continuations()).toEqual(next);
});

it('changes nothing on a second run', async () => {
  const id = await appointment('confirmed', past());
  await run();
  const first = await state(id);
  await run();
  expect(await state(id)).toEqual(first);
});

it('skips a row locked by another transaction and closes the others', async () => {
  const held = await appointment('pending', past(1));
  const free = await appointment('pending', past());
  let release!: () => void;
  let locked!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const holder = withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`SELECT id FROM appointments WHERE id=${held} FOR UPDATE`);
    locked();
    await released;
  });
  try {
    await isLocked;
    await run();
    expect(await statusOf(held)).toEqual([{ status: 'pending', version: 1 }]);
    expect(await statusOf(free)).toEqual([{ status: 'cancelled', version: 2 }]);
  } finally {
    release();
    await holder;
  }
});

it('does not touch another tenant', async () => {
  const id = await foreignPending();
  const before = await state(id, f.foreignTenant);
  await run();
  expect(await state(id, f.foreignTenant)).toEqual(before);
});

it.each([
  { name: 'a user expiring', status: 'pending', to: 'cancelled', code: 'appointment_expired' },
  { name: 'the wrong system code', status: 'pending', to: 'cancelled', code: 'proposal_expired' },
  {
    name: 'a user marking an automatic no-show',
    status: 'confirmed',
    to: 'no_show',
    code: 'appointment_auto_no_show',
  },
] as const)('refuses $name without writing', async ({ status, to, code }) => {
  const id = await appointment(status, past());
  const before = await state(id);
  await expect(
    withTenant(f.tenant, async (tx) =>
      applyTransition(tx, new AuditWriter(), {
        row: (await loadForTransition(tx, id, sql`true`))!,
        to,
        version: 1,
        actor:
          code === 'proposal_expired'
            ? { kind: 'system' }
            : { kind: 'user', id: f.actors.owner.userId },
        reasonCode: code,
      }),
    ),
  ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
  expect(await state(id)).toEqual(before);
});

it('keeps the pending -> cancelled edge closed to the owner over HTTP', async () => {
  const id = await appointment('pending', past());
  const before = await state(id);
  const response = await f.call('owner', 'POST', `/appointments/${id}/cancel`, {
    version: 1,
    reasonCode: 'other',
  });
  expect(response.status, response.text).toBe(409);
  expect(json(response.text).code).toBe('INVALID_TRANSITION');
  expect(await state(id)).toEqual(before);
});

// Last: suspension cuts the signed-in sessions of the suspended (here: foreign) tenant for good.
it('still closes appointments of a suspended tenant', async () => {
  const id = await foreignPending();
  await setTenantStatus(f.foreignTenant, 'suspended');
  try {
    await run(f.foreignTenant);
    expect(await statusOf(id, f.foreignTenant)).toEqual([{ status: 'cancelled', version: 2 }]);
  } finally {
    await setTenantStatus(f.foreignTenant, 'active');
  }
});
