import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PhoneLookupResult } from '@spamkt/shared';
import { processNoticeLookup } from '../../src/modules/booking/appointment-notice-lookup.job.js';
import { v5 as uuidv5 } from 'uuid';
import {
  listReminders,
  processAppointmentReminders,
  skipPendingReminders,
} from '../../src/modules/booking/appointment-reminder.repository.js';
import {
  enqueueAppointmentReminder,
  APPOINTMENT_REMINDER_HANDLERS,
} from '../../src/modules/booking/appointment-reminder.job.js';
import {
  applyTransition,
  loadForTransition,
} from '../../src/modules/booking/appointment-transition.repository.js';
import {
  emitCreated,
  projection,
  type Row,
} from '../../src/modules/booking/appointment-write.repository.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { fixture, withTenant, sql, uuid } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
const start = '2027-01-15T03:00:00.000Z'; // 10:00 Vietnam
const early = Date.parse('2027-01-13T03:00:00Z');
const due = Date.parse('2027-01-14T03:00:00Z');
const privateName = 'REMINDER-PRIVATE-CUSTOMER';
const privateText = 'REMINDER-PRIVATE-CONTENT {gio_hen}';
beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  await f?.close();
});

async function appointment(startsAt = start, channel: 'active' | 'removed' | 'none' = 'active') {
  const id = uuid(),
    customer = uuid(),
    account = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking}',
      ${JSON.stringify({ reminders: { reminder_24h: true, reminder_2h: true }, messageTemplates: { reminder_24h: privateText } })}::jsonb)`);
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${customer},${f.tenant},'manual',${privateName + ' 0987654321'})`);
    if (channel !== 'none') {
      await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
        VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
      await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
        VALUES (${uuid()},${f.tenant},${account},${f.branch},'user',${customer},${customer},'new',now(),now())`);
      if (channel === 'removed')
        await tx.execute(
          sql`UPDATE channel_accounts SET lifecycle='removed',desired_state='stopped',removed_at=now() WHERE id=${account}`,
        );
    }
    await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,starts_at,ends_at,blocked_until)
      VALUES (${id},${f.tenant},${customer},${f.branch},${f.service},${f.actors.staff.userId},'confirmed','staff',${f.actors.owner.userId},
      ${startsAt}::timestamptz,${startsAt}::timestamptz+interval '30 minutes',${startsAt}::timestamptz+interval '35 minutes')`);
  });
  return { id, startsAt, customer };
}
type Appointment = Pick<Awaited<ReturnType<typeof appointment>>, 'id' | 'startsAt'>;
const run = (a: Appointment, now = early, tenant = f.tenant) =>
  withTenant(tenant, (tx) => processAppointmentReminders(tx, a.id, a.startsAt, now));
const state = (a: Appointment, tenant = f.tenant) =>
  withTenant(tenant, async (tx) => ({
    reminders: (
      await tx.execute<{
        id: string;
        kind: string;
        status: string;
        reason: string | null;
        dueAt: Date | string;
        messageId: string | null;
      }>(sql`
    SELECT id::text,kind,status,reason_code AS reason,due_at AS "dueAt",outbound_message_id::text AS "messageId"
    FROM appointment_reminders WHERE appointment_id=${a.id} ORDER BY due_at,kind`)
    ).rows,
    messages: (
      await tx.execute(sql`SELECT id::text,origin,text FROM messages WHERE conversation_id IN
    (SELECT id FROM conversations WHERE customer_id=(SELECT customer_id FROM appointments WHERE id=${a.id}))`)
    ).rows,
    jobs: (
      await tx.execute<{
        payload: {
          type: string;
          data: {
            messageId?: string;
            priority?: string;
            appointmentId?: string;
            startsAt?: string;
          };
          jobId: string;
        };
      }>(sql`
    SELECT payload FROM outbox_events WHERE event_type='queue.job' AND
    (payload->'data'->>'appointmentId'=${a.id} OR payload->'data'->>'messageId' IN
      (SELECT outbound_message_id::text FROM appointment_reminders WHERE appointment_id=${a.id}))
    AND payload->>'type' <> 'customer_push.appointment'`)
    ).rows,
  }));
const seedPendingRows = (a: Appointment) =>
  withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO appointment_reminders
      (id,tenant_id,branch_id,appointment_id,kind,starts_at,due_at)
      VALUES
        (${uuid()},${f.tenant},${f.branch},${a.id},'reminder_24h',${a.startsAt}::timestamptz,${a.startsAt}::timestamptz-interval '24 hours'),
        (${uuid()},${f.tenant},${f.branch},${a.id},'reminder_2h',${a.startsAt}::timestamptz,${a.startsAt}::timestamptz-interval '2 hours')`),
  );

it('plans both reminders without sending, with the exact next due time', async () => {
  const a = await appointment();
  expect(await run(a)).toBe(due - early);
  const s = await state(a);
  expect(s.reminders.map((r) => [r.kind, r.status, new Date(r.dueAt).toISOString()])).toEqual([
    ['reminder_24h', 'queued', '2027-01-14T03:00:00.000Z'],
    ['reminder_2h', 'queued', '2027-01-15T01:00:00.000Z'],
  ]);
  expect(s.messages).toEqual([]);
});
it.each(['sequential', 'parallel'])('queues one system message for %s due scans', async (mode) => {
  const a = await appointment();
  await run(a);
  if (mode === 'parallel') await Promise.all([run(a, due), run(a, due)]);
  else {
    await run(a, due);
    await run(a, due);
  }
  const s = await state(a);
  expect(s.messages).toHaveLength(1);
  expect(s.messages[0]).toMatchObject({ origin: 'system' });
  expect(s.reminders[0]!.messageId).toBe(s.messages[0]!.id);
  expect(s.jobs).toHaveLength(1);
  expect(s.jobs[0]!.payload).toMatchObject({
    type: 'message.send',
    data: { priority: 'reminder' },
  });
});
it.each([
  ['2027-01-15T01:00:00Z', 'queued', null, '2027-01-15T00:00:00.000Z'],
  ['2027-01-15T00:20:00Z', 'skipped', 'too_late', '2027-01-14T22:20:00.000Z'],
] as const)('applies the 07:00 window for %s', async (startsAt, status, reason, dueAt) => {
  const a = await appointment(startsAt);
  await run(a);
  const r = (await state(a)).reminders.find((r) => r.kind === 'reminder_2h')!;
  expect(r).toMatchObject({ status, reason });
  expect(new Date(r.dueAt).toISOString()).toBe(dueAt);
});
it('skips a 24h reminder when confirmation is after its raw due time', async () => {
  const a = await appointment();
  await run(a, Date.parse('2027-01-14T22:00:00Z')); // D 05:00 Vietnam
  expect((await state(a)).reminders).toContainEqual(
    expect.objectContaining({ kind: 'reminder_24h', status: 'skipped', reason: 'due_passed' }),
  );
});
it('skips an overdue reminder scanned at 22:00 Vietnam', async () => {
  const a = await appointment('2027-01-16T13:00:00Z'); // 20:00 Vietnam
  await run(a);
  await run(a, Date.parse('2027-01-15T15:00:00Z'));
  expect((await state(a)).reminders[0]).toMatchObject({
    status: 'skipped',
    reason: 'outside_window',
  });
  expect((await state(a)).messages).toEqual([]);
});
it.each(['rescheduled', 'not_confirmed'])('invalidates pending rows: %s', async (reason) => {
  const a = await appointment();
  await run(a);
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      reason === 'rescheduled'
        ? sql`UPDATE appointments SET starts_at=starts_at+interval '1 hour',ends_at=ends_at+interval '1 hour',blocked_until=blocked_until+interval '1 hour' WHERE id=${a.id}`
        : sql`UPDATE appointments SET status='cancelled' WHERE id=${a.id}`,
    ),
  );
  expect(await run(a, due)).toBeNull();
  const s = await state(a);
  expect(s.reminders).toHaveLength(2);
  expect(s.reminders.every((r) => r.status === 'skipped' && r.reason === reason)).toBe(true);
  expect(s.messages).toEqual([]);
  await run(a, due);
  const audits = await withTenant(f.tenant, (tx) =>
    tx.execute(sql`SELECT actor_kind,"after" FROM audit_logs
      WHERE object_id=${a.id} AND action='appointment_reminder.skipped'`),
  );
  expect(audits.rows).toHaveLength(2);
  for (const reminder of s.reminders)
    expect(audits.rows).toContainEqual({
      actor_kind: 'system',
      after: { kind: reminder.kind, reminderId: reminder.id, reasonCode: reason },
    });
});
it('immediately skips pending reminders and preserves rows already in the send queue', async () => {
  const a = await appointment();
  await run(a);
  await run(a, due);
  await withTenant(f.tenant, async (tx) => {
    await skipPendingReminders(tx, a.id, 'not_confirmed');
  });
  const s = await state(a);
  expect(s.reminders).toHaveLength(2);
  expect(s.reminders).toContainEqual(
    expect.objectContaining({
      kind: 'reminder_24h',
      status: 'queued',
      messageId: expect.any(String),
    }),
  );
  expect(s.reminders).toContainEqual(
    expect.objectContaining({ kind: 'reminder_2h', status: 'skipped', reason: 'not_confirmed' }),
  );
  const audits = await withTenant(f.tenant, (tx) =>
    tx.execute(sql`SELECT action,"after" FROM audit_logs
      WHERE object_id=${a.id} AND action='appointment_reminder.skipped'`),
  );
  expect(audits.rows).toHaveLength(1);
  expect(audits.rows[0]!.after).toMatchObject({ kind: 'reminder_2h', reasonCode: 'not_confirmed' });
});
it('maps planned and queued reminders to public results without selecting message content', async () => {
  const a = await appointment();
  await run(a);
  const planned = await withTenant(f.tenant, (tx) => listReminders(tx, a.id, a.startsAt));
  expect(planned).toHaveLength(2);
  expect(planned.map((item) => item.status)).toEqual(['scheduled', 'scheduled']);
  expect(planned[0]).toMatchObject({
    kind: 'reminder_24h',
    reasonCode: null,
    dueAt: '2027-01-14T03:00:00.000Z',
    sentAt: null,
  });

  await run(a, due);
  const sentMessage = await withTenant(f.tenant, async (tx) => {
    const id = (
      await tx.execute<{ id: string }>(sql`SELECT outbound_message_id::text AS id
        FROM appointment_reminders WHERE appointment_id=${a.id} AND kind='reminder_24h'`)
    ).rows[0]!.id;
    await tx.execute(sql`UPDATE messages SET send_status='sent' WHERE id=${id}`);
    return (
      await tx.execute<{ sentAt: Date | string }>(
        sql`SELECT sent_at AS "sentAt" FROM messages WHERE id=${id}`,
      )
    ).rows[0]!;
  });
  await run(a, Date.parse('2027-01-15T01:00:00Z'));
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE messages SET send_status='failed'
      WHERE id=(SELECT outbound_message_id FROM appointment_reminders
        WHERE appointment_id=${a.id} AND kind='reminder_2h')`);
  });
  const results = await withTenant(f.tenant, (tx) => listReminders(tx, a.id, a.startsAt));
  expect(results).toEqual([
    {
      kind: 'reminder_24h',
      status: 'sent',
      reasonCode: null,
      dueAt: '2027-01-14T03:00:00.000Z',
      sentAt: new Date(sentMessage.sentAt).toISOString(),
    },
    {
      kind: 'reminder_2h',
      status: 'failed',
      reasonCode: null,
      dueAt: '2027-01-15T01:00:00.000Z',
      sentAt: null,
    },
  ]);
  expect(JSON.stringify(results)).not.toContain(privateText);

  const skipped = await appointment(start, 'none');
  await run(skipped);
  await run(skipped, due);
  const skippedResults = await withTenant(f.tenant, (tx) =>
    listReminders(tx, skipped.id, skipped.startsAt),
  );
  expect(skippedResults).toContainEqual({
    kind: 'reminder_24h',
    status: 'skipped',
    reasonCode: 'no_conversation',
    dueAt: '2027-01-14T03:00:00.000Z',
    sentAt: null,
  });
});
it('reschedules immediately, preserves the old skipped rows, and versions each reminder job', async () => {
  const startAt = new Date(Date.parse(f.body.startsAt) + 90 * 60_000).toISOString();
  const created = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt: startAt,
    status: 'confirmed',
  });
  expect(created.status, created.text).toBe(200);
  const { id } = JSON.parse(created.text) as { id: string };
  const a = { id, startsAt: startAt };
  await seedPendingRows(a);
  const movedAt = new Date(Date.parse(startAt) + 60 * 60_000).toISOString();
  const move = await f.call('owner', 'PATCH', `/appointments/${id}`, {
    version: 1,
    startsAt: movedAt,
  });
  expect(move.status, move.text).toBe(200);
  expect(await withTenant(f.tenant, (tx) => listReminders(tx, id, movedAt))).toEqual([]);
  expect((await state(a)).reminders).toHaveLength(2);
  expect(
    (await state(a)).reminders.every(
      (item) => item.status === 'skipped' && item.reason === 'rescheduled',
    ),
  ).toBe(true);

  const back = await f.call('owner', 'PATCH', `/appointments/${id}`, {
    version: 2,
    startsAt: startAt,
  });
  expect(back.status, back.text).toBe(200);
  const saved = await state(a);
  expect(saved.reminders).toHaveLength(2);
  expect(
    saved.reminders.every((item) => item.status === 'skipped' && item.reason === 'rescheduled'),
  ).toBe(true);
  const reminderJobs = saved.jobs
    .map((item) => item.payload)
    .filter((payload) => payload.type === 'reminder.appointment');
  expect(reminderJobs).toHaveLength(3);
  expect(new Set(reminderJobs.map((job) => job.jobId)).size).toBe(3);
  expect(reminderJobs.map((job) => job.data.startsAt).sort()).toEqual(
    [startAt, startAt, movedAt].sort(),
  );
});
it('does not enqueue a new reminder job for an internal-note-only patch', async () => {
  const startAt = new Date(Date.parse(f.body.startsAt) + 4 * 60 * 60_000).toISOString();
  const created = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt: startAt,
    status: 'confirmed',
  });
  expect(created.status, created.text).toBe(200);
  const { id } = JSON.parse(created.text) as { id: string };
  const a = { id, startsAt: startAt };
  await seedPendingRows(a);
  const before = await state(a);
  const patch = await f.call('owner', 'PATCH', `/appointments/${id}`, {
    version: 1,
    internalNote: 'private staff note',
  });
  expect(patch.status, patch.text).toBe(200);
  const after = await state(a);
  expect(after.reminders).toEqual(before.reminders);
  expect(after.jobs.filter((item) => item.payload.type === 'reminder.appointment')).toEqual(
    before.jobs.filter((item) => item.payload.type === 'reminder.appointment'),
  );
});
it.each(['cancelled', 'checked_in', 'no_show'] as const)(
  'skips pending reminders in the transition transaction: %s',
  async (to) => {
    const a = await appointment();
    await run(a);
    if (to === 'cancelled') await run(a, due);
    await withTenant(f.tenant, async (tx) => {
      const row = (await loadForTransition(tx, a.id, sql`true`))!;
      await applyTransition(tx, new AuditWriter(), {
        row,
        to,
        version: row.version,
        actor: { kind: 'system' },
      });
    });
    const reminders = (await state(a)).reminders;
    expect(reminders).toHaveLength(2);
    if (to === 'cancelled') {
      expect(reminders).toContainEqual(
        expect.objectContaining({
          kind: 'reminder_24h',
          status: 'queued',
          messageId: expect.any(String),
        }),
      );
      expect(reminders).toContainEqual(
        expect.objectContaining({
          kind: 'reminder_2h',
          status: 'skipped',
          reason: 'not_confirmed',
        }),
      );
    } else {
      expect(
        reminders.every((item) => item.status === 'skipped' && item.reason === 'not_confirmed'),
      ).toBe(true);
    }
  },
);
it.each(['rescheduled', 'not_confirmed'] as const)(
  'revives %s rows on returning to A, then sends each reminder once',
  async (reason) => {
    const a = await appointment();
    await run(a);
    const original = (await state(a)).reminders;
    await withTenant(f.tenant, (tx) =>
      tx.execute(
        reason === 'rescheduled'
          ? sql`UPDATE appointments SET starts_at=starts_at+interval '1 hour',ends_at=ends_at+interval '1 hour',blocked_until=blocked_until+interval '1 hour' WHERE id=${a.id}`
          : sql`UPDATE appointments SET status='cancelled' WHERE id=${a.id}`,
      ),
    );
    expect(await run(a)).toBeNull();
    expect(
      (await state(a)).reminders.every((r) => r.status === 'skipped' && r.reason === reason),
    ).toBe(true);
    await withTenant(f.tenant, (tx) =>
      tx.execute(
        reason === 'rescheduled'
          ? sql`UPDATE appointments SET starts_at=starts_at-interval '1 hour',ends_at=ends_at-interval '1 hour',blocked_until=blocked_until-interval '1 hour' WHERE id=${a.id}`
          : sql`UPDATE appointments SET status='confirmed' WHERE id=${a.id}`,
      ),
    );
    expect(await run(a)).toBe(due - early);
    expect((await state(a)).reminders).toEqual(original);
    await run(a, due);
    await run(a, due);
    const first = await state(a);
    expect(first.messages).toHaveLength(1);
    expect(first.jobs).toHaveLength(1);
    expect(first.reminders[0]!.messageId).toBe(first.messages[0]!.id);
    await run(a, Date.parse('2027-01-15T01:00:00Z'));
    await run(a, Date.parse('2027-01-15T01:00:00Z'));
    const both = await state(a);
    expect(both.messages).toHaveLength(2);
    expect(both.jobs).toHaveLength(2);
    expect(new Set(both.reminders.map((r) => r.messageId)).size).toBe(2);
    const audits = await withTenant(f.tenant, (tx) =>
      tx.execute(sql`SELECT action FROM audit_logs WHERE object_id=${a.id}`),
    );
    expect(audits.rows.filter((r) => r.action === 'appointment_reminder.skipped')).toHaveLength(2);
    expect(audits.rows.filter((r) => r.action === 'appointment_reminder.queued')).toHaveLength(2);
  },
);
it.each(['queued', 'sent', 'skipped'] as const)(
  'preserves a %s row already holding a message through A-B-A',
  async (status) => {
    const a = await appointment();
    await run(a);
    await run(a, due);
    const saved = await withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`UPDATE appointment_reminders SET status=${status},reason_code=${status === 'skipped' ? 'rescheduled' : null}
      WHERE appointment_id=${a.id} AND kind='reminder_24h'`);
      return (
        await tx.execute(
          sql`SELECT * FROM appointment_reminders WHERE appointment_id=${a.id} AND kind='reminder_24h'`,
        )
      ).rows;
    });
    await withTenant(f.tenant, (tx) =>
      tx.execute(
        sql`UPDATE appointments SET starts_at=starts_at+interval '1 hour',ends_at=ends_at+interval '1 hour',blocked_until=blocked_until+interval '1 hour' WHERE id=${a.id}`,
      ),
    );
    await run(a, due);
    await withTenant(f.tenant, (tx) =>
      tx.execute(
        sql`UPDATE appointments SET starts_at=starts_at-interval '1 hour',ends_at=ends_at-interval '1 hour',blocked_until=blocked_until-interval '1 hour' WHERE id=${a.id}`,
      ),
    );
    await run(a, due);
    await run(a, due);
    const after = await withTenant(f.tenant, (tx) =>
      tx.execute(
        sql`SELECT * FROM appointment_reminders WHERE appointment_id=${a.id} AND kind='reminder_24h'`,
      ),
    );
    expect(after.rows).toEqual(saved);
    expect((await state(a)).messages).toHaveLength(1);
    expect((await state(a)).jobs).toHaveLength(1);
  },
);
it.each([
  'kind_disabled',
  'no_conversation',
  'channel_removed',
  'due_passed',
  'too_late',
  'outside_window',
  'opted_out',
])('never revives another skip reason: %s', async (reason) => {
  const a = await appointment();
  await run(a);
  const saved = await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE appointment_reminders SET status='skipped',reason_code=${reason}
        WHERE appointment_id=${a.id} AND kind='reminder_24h'`);
    return (
      await tx.execute(
        sql`SELECT * FROM appointment_reminders WHERE appointment_id=${a.id} AND kind='reminder_24h'`,
      )
    ).rows;
  });
  await run(a, due);
  await run(a, due);
  const after = await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`SELECT * FROM appointment_reminders WHERE appointment_id=${a.id} AND kind='reminder_24h'`,
    ),
  );
  expect(after.rows).toEqual(saved);
  expect((await state(a)).messages).toEqual([]);
});
it.each([
  ['none', 'no_conversation'],
  ['removed', 'channel_removed'],
] as const)(
  'skips %s without creating a conversation or changing the notice flag',
  async (channel, reason) => {
    const a = await appointment(start, channel);
    const before = await withTenant(f.tenant, (tx) =>
      tx.execute(sql`SELECT count(*) FROM conversations`),
    );
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`UPDATE appointments SET customer_not_notified=true WHERE id=${a.id}`),
    );
    await run(a);
    await run(a, due);
    const s = await state(a);
    expect(s.reminders[0]).toMatchObject({ status: 'skipped', reason });
    expect(s.messages).toEqual([]);
    const after = await withTenant(f.tenant, (tx) =>
      tx.execute(sql`SELECT count(*) FROM conversations`),
    );
    expect(after.rows).toEqual(before.rows);
    expect(
      (
        await withTenant(f.tenant, (tx) =>
          tx.execute(sql`SELECT customer_not_notified AS flag FROM appointments WHERE id=${a.id}`),
        )
      ).rows[0],
    ).toEqual({ flag: true });
  },
);
it('rechecks disabled kinds at send time', async () => {
  const a = await appointment();
  await run(a);
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking,reminders,reminder_2h}','false')`,
    ),
  );
  await run(a, Date.parse('2027-01-15T01:00:00Z'));
  expect((await state(a)).reminders).toContainEqual(
    expect.objectContaining({ kind: 'reminder_2h', status: 'skipped', reason: 'kind_disabled' }),
  );
});
it('cannot see another tenant appointment', async () => {
  const a = await appointment();
  expect(await run(a, early, f.foreignTenant)).toBeNull();
  expect((await state(a, f.foreignTenant)).reminders).toEqual([]);
  expect((await state(a)).reminders).toEqual([]);
});
it('keeps confirmation notices manual and enqueues reminder jobs on transition and creation', async () => {
  const a = await appointment();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE appointments SET status='pending' WHERE id=${a.id}`);
    const row = (await loadForTransition(tx, a.id, sql`true`))!;
    await applyTransition(tx, new AuditWriter(), {
      row,
      to: 'confirmed',
      version: row.version,
      actor: { kind: 'system' },
    });
    const jobs = (
      await tx.execute<{
        payload: { type: string; data: { priority: string } };
      }>(sql`SELECT payload FROM outbox_events WHERE event_type='queue.job'
      AND (payload->'data'->>'appointmentId'=${a.id} OR payload->'data'->>'messageId' IN
        (SELECT id::text FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE customer_id=(SELECT customer_id FROM appointments WHERE id=${a.id}))))`)
    ).rows;
    expect(
      jobs.filter((j) => j.payload.type === 'message.send').map((j) => j.payload.data.priority),
    ).toEqual(['manual']);
    expect(jobs.filter((j) => j.payload.type === 'reminder.appointment')).toHaveLength(1);
  });
  const b = await appointment();
  await withTenant(f.tenant, async (tx) => {
    const row = (
      await tx.execute<Row>(sql`SELECT ${projection} FROM appointments WHERE id=${b.id}`)
    ).rows[0]!;
    await emitCreated(tx, row);
  });
  expect(
    (await state(b)).jobs.filter((j) => j.payload.type === 'reminder.appointment'),
  ).toHaveLength(1);
});
it('includes version in the normalized job id when moving away and back', async () => {
  const a = await appointment();
  await withTenant(f.tenant, async (tx) => {
    for (const version of [1, 3])
      await enqueueAppointmentReminder(tx, a.id.toUpperCase(), a.startsAt, version);
  });
  expect((await state(a)).jobs.map((j) => j.payload.jobId).sort()).toEqual(
    [1, 3].map((version) => uuidv5(`${a.id}/reminder/${start}/${version}`, uuidv5.URL)).sort(),
  );
  expect(APPOINTMENT_REMINDER_HANDLERS['reminder.appointment']?.[1]).toBeDefined();
});
it('audits only ids and codes, once per changed reminder', async () => {
  const a = await appointment();
  await run(a);
  await run(a, due);
  await run(a, due);
  const audits = await withTenant(f.tenant, (tx) =>
    tx.execute(sql`SELECT actor_kind,action,"after" FROM audit_logs WHERE object_id=${a.id}`),
  );
  expect(audits.rows).toEqual([
    {
      actor_kind: 'system',
      action: 'appointment_reminder.queued',
      after: { kind: 'reminder_24h', reminderId: (await state(a)).reminders[0]!.id },
    },
  ]);
  const all = await withTenant(f.tenant, (tx) =>
    tx.execute(sql`SELECT "after" FROM audit_logs WHERE action LIKE 'appointment_reminder.%'`),
  );
  for (const secret of [privateName, '0987654321', 'REMINDER-PRIVATE-CONTENT']) {
    expect(JSON.stringify(all.rows)).not.toContain(secret);
    expect(f.logs.join('')).not.toContain(secret);
  }
});

const optOut = (tenant: string, customer: string, owner = f.actors.owner.userId) =>
  withTenant(tenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs(tenant_id,customer_id,status,source,changed_by,changed_at)
      VALUES (${tenant},${customer},'opted_out','staff',${owner},now())`),
  );
const sendCount = async (a: Appointment) => {
  const s = await state(a);
  return { messages: s.messages.length, jobs: s.jobs.length };
};
const r24 = async (a: Appointment) =>
  (await state(a)).reminders.find((r) => r.kind === 'reminder_24h')!;

it('skips a due reminder for an opted-out customer without message or job', async () => {
  const a = await appointment();
  await run(a);
  await optOut(f.tenant, a.customer);
  await run(a, due);
  expect(await r24(a)).toMatchObject({ status: 'skipped', reason: 'opted_out' });
  expect(await sendCount(a)).toEqual({ messages: 0, jobs: 0 });
  const audits = await withTenant(f.tenant, (tx) =>
    tx.execute(sql`SELECT "after" FROM audit_logs
      WHERE object_id=${a.id} AND action='appointment_reminder.skipped'`),
  );
  const reminder = await r24(a);
  expect(audits.rows).toContainEqual({
    after: { kind: 'reminder_24h', reminderId: reminder.id, reasonCode: 'opted_out' },
  });
});
it('skips when the opt-out is on a merged profile of the same chain', async () => {
  const a = await appointment();
  const merged = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${merged},${f.tenant},'manual','merged profile')`);
    await tx.execute(
      sql`UPDATE customers SET merged_into_id=${a.customer},merged_at=now() WHERE id=${merged}`,
    );
  });
  await run(a);
  await optOut(f.tenant, merged);
  await run(a, due);
  expect(await r24(a)).toMatchObject({ status: 'skipped', reason: 'opted_out' });
});
it('skips when the appointment sits on a merged profile and the kept one opted out', async () => {
  const a = await appointment();
  const kept = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${kept},${f.tenant},'manual','kept profile')`);
    await tx.execute(
      sql`UPDATE customers SET merged_into_id=${kept},merged_at=now() WHERE id=${a.customer}`,
    );
  });
  await run(a);
  await optOut(f.tenant, kept);
  await run(a, due);
  expect(await r24(a)).toMatchObject({ status: 'skipped', reason: 'opted_out' });
});
it('sends again after the customer opts back in', async () => {
  const a = await appointment();
  await run(a);
  await optOut(f.tenant, a.customer);
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE opt_outs SET status='opted_in',source='staff',changed_at=now()
      WHERE customer_id=${a.customer}`),
  );
  await run(a, due);
  expect(await sendCount(a)).toEqual({ messages: 1, jobs: 1 });
  expect((await r24(a)).status).not.toBe('skipped');
});
it('ignores an opt-out of a customer in another tenant', async () => {
  const a = await appointment();
  await run(a);
  await optOut(f.foreignTenant, f.foreignCustomer, f.actors.foreign.userId);
  await run(a, due);
  expect(await sendCount(a)).toEqual({ messages: 1, jobs: 1 });
});
it('applies opt-out only at send time, not before the reminder is due', async () => {
  const a = await appointment();
  await run(a);
  await optOut(f.tenant, a.customer);
  await run(a, early);
  expect(await r24(a)).toMatchObject({ status: 'queued' });
});
it('leaves a reminder already handed to the send queue untouched by a later opt-out', async () => {
  const a = await appointment();
  await run(a);
  await run(a, due);
  await optOut(f.tenant, a.customer);
  await run(a, due);
  const reminder = await r24(a);
  expect(reminder.messageId).not.toBeNull();
  expect(reminder.status).not.toBe('skipped');
  expect(await sendCount(a)).toEqual({ messages: 1, jobs: 1 });
});

// S12-02b: a due reminder with a phone and no thread waits for the lookup job.
async function lookupCase() {
  const id = uuid(),
    customer = uuid(),
    account = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking}',
      ${JSON.stringify({ reminders: { reminder_24h: true, reminder_2h: true }, messageTemplates: { reminder_24h: privateText } })}::jsonb)`);
    // The branch needs an active default account; unset any earlier default so the branch_link trigger marks this one.
    await tx.execute(
      sql`UPDATE channel_account_branches SET is_default=false WHERE branch_id=${f.branch} AND is_default`,
    );
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${customer},${f.tenant},'manual',${privateName + ' 0987654321'})`);
    await tx.execute(sql`INSERT INTO customer_identities(id,tenant_id,customer_id,kind,value,value_bidx)
      VALUES (${uuid()},${f.tenant},${customer},'phone',${`+8490${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`},${randomBytes(32)})`);
    await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,starts_at,ends_at,blocked_until)
      VALUES (${id},${f.tenant},${customer},${f.branch},${f.service},${f.actors.staff.userId},'confirmed','staff',${f.actors.owner.userId},
      ${start}::timestamptz,${start}::timestamptz+interval '30 minutes',${start}::timestamptz+interval '35 minutes')`);
  });
  const a = { id, startsAt: start, customer };
  await run(a);
  await run(a, due);
  return a;
}
const lookupJobs = async (a: Appointment) =>
  (await state(a)).jobs.filter((j) => j.payload.type === 'appointment.notice_lookup');
const lookupStub = (status: 'found' | 'not_found') => async (i: Record<string, unknown>) =>
  ({
    ...i,
    status,
    ...(status === 'found' ? { uid: `uid-${uuid()}`, globalId: null } : {}),
  }) as PhoneLookupResult;
const lookupNow = (a: Appointment, status: 'found' | 'not_found', reminderId: string) =>
  processNoticeLookup(
    (fn) => withTenant(f.tenant, fn),
    lookupStub(status) as never,
    { appointmentId: a.id, kind: 'reminder_24h', reminderId, reasonCode: null },
    { tenantId: f.tenant, attempt: 1 },
  );

it('a due reminder with a phone and no thread enqueues one lookup job and stays queued', async () => {
  const a = await lookupCase();
  const s = await state(a);
  expect(s.messages).toEqual([]);
  expect(s.reminders[0]).toMatchObject({ status: 'queued', reason: null, messageId: null });
  const jobs = await lookupJobs(a);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.payload.jobId).toBe(
    uuidv5(`${s.reminders[0]!.id.toLowerCase()}/reminder-lookup`, uuidv5.URL),
  );
  await run(a, due);
  expect(await lookupJobs(a)).toHaveLength(1);
  expect((await state(a)).reminders[0]).toMatchObject({ status: 'queued', messageId: null });
});
it('after the lookup finds the customer the next scan queues one reminder message', async () => {
  const a = await lookupCase();
  const id = (await state(a)).reminders[0]!.id;
  expect(await lookupNow(a, 'found', id)).toBe('done');
  await run(a, due);
  const s = await state(a);
  expect(s.messages).toHaveLength(1);
  expect(s.reminders[0]!.messageId).toBe((s.messages[0] as { id: string }).id);
});
it('after the lookup finds nothing the reminder is skipped as no_conversation', async () => {
  const a = await lookupCase();
  const id = (await state(a)).reminders[0]!.id;
  expect(await lookupNow(a, 'not_found', id)).toBe('not_notified');
  const s = await state(a);
  expect(s.reminders[0]).toMatchObject({ status: 'skipped', reason: 'no_conversation' });
  expect(s.messages).toEqual([]);
});
