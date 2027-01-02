// S5-16c: reminder scans racing a reschedule leave exactly one live queued reminder per kind.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { processAppointmentReminders } from '../../src/modules/booking/appointment-reminder.repository.js';
import { fixture, json, sql, uuid, withTenant } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let serviceId: string;
// The PATCH below refuses a past start, so the appointment day follows the clock.
const DAY = 86_400_000;
const D = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
const oldStart = `${D}T03:00:00.000Z`; // 10:00 Vietnam
const newStart = `${D}T04:00:00.000Z`; // 11:00 Vietnam
const early = Date.parse(oldStart) - 2 * DAY;
const newDue = Date.parse(newStart) - DAY; // 24h before newStart, inside the 07:00-21:00 window

beforeAll(async () => {
  f = await fixture();
  serviceId = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking}',
      ${JSON.stringify({ reminders: { reminder_24h: true, reminder_2h: true } })}::jsonb)`);
    // No resource kind, so a PATCH of the time needs no room.
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes,cleanup_minutes)
      VALUES (${serviceId},${f.tenant},'Reminder race',30,0)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${f.tenant},${f.branch},${serviceId})`);
    await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
      VALUES (${f.tenant},${f.branch},${f.actors.staff.userId},${serviceId})`);
  });
}, 60_000);
afterAll(async () => {
  await f?.close();
});

async function confirmed(startsAt = oldStart) {
  const id = uuid();
  const customer = uuid();
  const account = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${customer},${f.tenant},'manual','Reminder race customer')`);
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${uuid()},${f.tenant},${account},${f.branch},'user',${customer},${customer},'new',now(),now())`);
    await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,starts_at,ends_at,blocked_until)
      VALUES (${id},${f.tenant},${customer},${f.branch},${serviceId},${f.actors.staff.userId},'confirmed','staff',${f.actors.owner.userId},
        ${startsAt}::timestamptz,${startsAt}::timestamptz+interval '30 minutes',${startsAt}::timestamptz+interval '30 minutes')`);
  });
  return id;
}
const scan = (id: string, startsAt: string, now: number) =>
  withTenant(f.tenant, (tx) => processAppointmentReminders(tx, id, startsAt, now));
const state = (id: string) =>
  withTenant(f.tenant, async (tx) => ({
    reminders: (
      await tx.execute<{
        kind: string;
        status: string;
        reason: string | null;
        startsAt: string;
        messageId: string | null;
      }>(sql`SELECT kind,status,reason_code AS reason,starts_at AS "startsAt",
        outbound_message_id::text AS "messageId"
        FROM appointment_reminders WHERE appointment_id=${id} ORDER BY starts_at,kind`)
    ).rows.map((r) => ({ ...r, startsAt: new Date(r.startsAt).toISOString() })),
    messages: (
      await tx.execute(sql`SELECT id::text FROM messages WHERE conversation_id IN
        (SELECT id FROM conversations WHERE customer_id=(SELECT customer_id FROM appointments WHERE id=${id}))`)
    ).rows,
    // Same send-queue count as appointment-reminder.test.ts: queue.job rows that carry a message.
    sends: (
      await tx.execute<{ type: string }>(sql`SELECT payload->>'type' AS type FROM outbox_events
        WHERE event_type='queue.job' AND payload->>'type'='message.send' AND payload->'data'->>'messageId' IN
          (SELECT outbound_message_id::text FROM appointment_reminders WHERE appointment_id=${id})`)
    ).rows,
  }));

it('leaves one queued reminder per kind for the final start after two scans race a move', async () => {
  const id = await confirmed();
  await scan(id, oldStart, early);
  expect((await state(id)).reminders.filter((r) => r.status === 'queued')).toHaveLength(2);

  const [, , , , patch] = await Promise.all([
    scan(id, oldStart, early),
    scan(id, oldStart, early),
    scan(id, newStart, early),
    scan(id, newStart, early),
    f.call('owner', 'PATCH', `/appointments/${id}`, { version: 1, startsAt: newStart }),
  ]);
  expect(patch.status, patch.text).toBe(200);
  expect(json(patch.text).startsAt).toBe(newStart);
  // The job the PATCH enqueued (and any replay of it) runs after the move committed.
  await Promise.all([scan(id, newStart, early), scan(id, newStart, early)]);

  const settled = await state(id);
  const queued = settled.reminders.filter((r) => r.status === 'queued');
  expect(queued.map((r) => [r.kind, r.startsAt]).sort()).toEqual([
    ['reminder_24h', newStart],
    ['reminder_2h', newStart],
  ]);
  const old = settled.reminders.filter((r) => r.startsAt === oldStart);
  expect(old).toHaveLength(2);
  for (const r of old) expect(r).toMatchObject({ status: 'skipped', reason: 'rescheduled' });
  expect(settled.messages).toEqual([]);
  expect(settled.sends).toEqual([]);

  // A replay is a no-op.
  await Promise.all([scan(id, oldStart, early), scan(id, newStart, early)]);
  expect(await state(id)).toEqual(settled);

  // Once the 24h reminder is due, parallel scans queue exactly one message.
  await Promise.all([scan(id, newStart, newDue), scan(id, newStart, newDue)]);
  const sent = await state(id);
  expect(sent.messages).toHaveLength(1);
  expect(sent.sends).toHaveLength(1);
  expect(
    sent.reminders
      .filter((r) => r.startsAt === newStart && r.messageId !== null)
      .map((r) => r.kind),
  ).toEqual(['reminder_24h']);
  expect(sent.reminders.filter((r) => r.startsAt === oldStart && r.messageId !== null)).toEqual([]);
}, 60_000);

it('creates no live 2h reminder when the move lands within 30 minutes of the scan', async () => {
  const id = await confirmed();
  await scan(id, oldStart, early);
  const now = Date.parse(`${D}T03:10:00Z`);
  const soon = new Date(now + 20 * 60_000).toISOString();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE appointments SET starts_at=${soon}::timestamptz,
      ends_at=${soon}::timestamptz+interval '30 minutes',
      blocked_until=${soon}::timestamptz+interval '30 minutes' WHERE id=${id}`),
  );
  await Promise.all([scan(id, soon, now), scan(id, soon, now)]);
  const s = await state(id);
  expect(s.reminders.filter((r) => r.startsAt === soon && r.status === 'queued')).toEqual([]);
  expect(s.reminders.filter((r) => r.startsAt === oldStart && r.status === 'queued')).toEqual([]);
  expect(s.messages).toEqual([]);
  expect(s.sends).toEqual([]);
});
