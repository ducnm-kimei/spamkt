// S7-11c: real PostgreSQL/RLS; report nudges commit independently of inbound message ingestion.
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { attributeInboundMessage } from '../../src/modules/campaign/campaign-reply.repository.js';
import {
  campaignBookingProgressSubscriptions,
  createCampaignBookingProgressSubscriptions,
} from '../../src/modules/campaign/campaign-report-progress.consumer.js';
import { withTenant } from '../../src/platform/db/index.js';
import { WORKER_SUBSCRIPTIONS } from '../../src/platform/queue/worker.module.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const HOUR = 3_600_000;
const NOW = Date.now() - HOUR;
const iso = (at: number) => new Date(at).toISOString();
type Person = { customer: string; conversation: string };
type Inbound = { messageId: string; sentAt: string };
type Progress = { id: string; version: number; payload: { campaignId: string } };
let w: Awaited<ReturnType<typeof transitionWorld>>;
let service: string;
let bookingNumber = 0;

beforeAll(async () => {
  w = await transitionWorld();
  service = uuidv7();
  await w.exec(
    `INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES ($1, $2, 'Report service', 60)`,
    [service, w.tenant],
  );
  await w.exec(
    `INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)`,
    [w.tenant, w.A, service],
  );
  await w.exec(
    `INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES ($1, $2, $3)`,
    [w.tenant, w.A, w.actors.sa.userId],
  );
}, 60_000);
afterAll(async () => {
  await w?.close();
});

async function campaign() {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, name, segment_id,
       template, created_by) VALUES ($1, $2, $3, $4, 'Report progress', $5, 'Campaign text', $6)`,
    [id, w.tenant, w.A, w.accA, w.segA, w.actors.owner.userId],
  );
  return id;
}

async function person(): Promise<Person> {
  const customer = uuidv7();
  const conversation = uuidv7();
  await w.exec(
    `INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name)
     VALUES ($1, $2, $3, 'manual', 'Report customer')`,
    [customer, w.tenant, w.A],
  );
  await w.exec(
    `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
       thread_type, thread_id, status, status_at, last_message_at)
     VALUES ($1, $2, $3, $4, $5, 'user', $6, 'done', now(), now())`,
    [conversation, w.tenant, w.A, w.accA, customer, `report-${conversation}`],
  );
  return { customer, conversation };
}

async function storedMessage(
  p: Person,
  at: number,
  { outbound = false, text = 'Thank you' } = {},
): Promise<Inbound> {
  const messageId = uuidv7();
  const sentAt = iso(at);
  await w.exec(
    `INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
       direction, origin, msg_type, content_kind, text, zalo_msg_id, external_message_id,
       send_status, received_at)
     VALUES ($1, $2, $3::timestamptz, $4, $5, $6, $7, 'webchat', 'text', $8, $9, $10, $11,
       $3::timestamptz)`,
    [
      messageId,
      w.tenant,
      sentAt,
      p.conversation,
      w.accA,
      outbound ? 'outbound' : 'inbound',
      outbound ? 'campaign' : 'customer',
      text,
      outbound ? null : uuidv7(),
      outbound ? uuidv7() : null,
      outbound ? 'sent' : null,
    ],
  );
  return { messageId, sentAt };
}

async function recipient(campaignId: string, p: Person) {
  const id = uuidv7();
  const sent = await storedMessage(p, NOW, { outbound: true });
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
       conversation_id, status, step_no, queued_at, decided_at, message_id, message_sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'sent', 1, $7::timestamptz, $7::timestamptz, $8,
       $7::timestamptz)`,
    [id, w.tenant, campaignId, w.accA, p.customer, p.conversation, sent.sentAt, sent.messageId],
  );
  return id;
}

const attribute = (data: Inbound) =>
  withTenant(w.tenant, (tx) => attributeInboundMessage(tx, data));
const events = (campaignId: string, tenantId = w.tenant) =>
  withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<Progress>(sql`SELECT id::text AS id, payload_version AS version, payload
      FROM outbox_events WHERE event_type = 'campaign.progress'
        AND payload->>'campaignId' = ${campaignId}`)
      ).rows,
  );
const repliedAt = (id: string) =>
  withTenant(
    w.tenant,
    async (tx) =>
      (
        await tx.execute<{ at: number | null }>(sql`SELECT
      (extract(epoch FROM replied_at) * 1000)::float8 AS at
      FROM campaign_recipients WHERE id = ${id}::uuid`)
      ).rows[0]!.at,
  );

async function appointment(
  campaignId: string | null,
  source: 'booking_link' | 'staff' = 'booking_link',
) {
  const p = await person();
  const id = uuidv7();
  const link = source === 'booking_link' ? uuidv7() : null;
  if (link !== null)
    await w.exec(
      `INSERT INTO booking_links (id, tenant_id, customer_id, branch_id, conversation_id,
         purpose, token_digest, expires_at, created_by, campaign_id)
       VALUES ($1, $2, $3, $4, $5, 'booking', sha256(convert_to($1::uuid::text, 'UTF8')),
         now() + interval '7 days', $6, $7)`,
      [link, w.tenant, p.customer, w.A, p.conversation, w.actors.owner.userId, campaignId],
    );
  const startsAt = NOW + ++bookingNumber * 2 * HOUR;
  await w.exec(
    `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
       performer_user_id, starts_at, ends_at, blocked_until, status, source, booking_link_id,
       consent_text_version, consented_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $8::timestamptz,
       'pending', $9, $10, 'v1', now(), $11)`,
    [
      id,
      w.tenant,
      p.customer,
      w.A,
      service,
      w.actors.sa.userId,
      iso(startsAt),
      iso(startsAt + HOUR),
      source,
      link,
      source === 'staff' ? w.actors.owner.userId : null,
    ],
  );
  return { appointmentId: id, customerId: p.customer, serviceId: service, branchId: w.A };
}

type Appointment = Awaited<ReturnType<typeof appointment>>;
async function complete(data: Appointment) {
  await w.exec(`UPDATE appointments SET status = 'completed' WHERE id = $1`, [data.appointmentId]);
  await w.exec(
    `INSERT INTO appointment_status_history (id, tenant_id, appointment_id, from_status,
       to_status, actor_kind, created_at)
     VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4::timestamptz)`,
    [uuidv7(), w.tenant, data.appointmentId, iso(NOW)],
  );
}
async function deliver(type: string, data: Appointment, tenantId = w.tenant, upperCase = false) {
  const subscription = createCampaignBookingProgressSubscriptions().find((s) => s.type === type)!;
  const payload = type === 'appointment.pending' ? { appointmentId: data.appointmentId } : data;
  await subscription.handle({
    eventId: uuidv7(),
    tenantId,
    data: subscription.schema.parse({
      ...payload,
      appointmentId: upperCase ? data.appointmentId.toUpperCase() : data.appointmentId,
    }),
  });
}

it('registers one strict versioned worker subscription per booking event without replacing enrollment', () => {
  expect(campaignBookingProgressSubscriptions.map((s) => [s.type, s.version])).toEqual([
    ['appointment.pending', 1],
    ['appointment.completed', 1],
  ]);
  for (const s of campaignBookingProgressSubscriptions) {
    expect(WORKER_SUBSCRIPTIONS.filter((worker) => worker.type === s.type)).toHaveLength(1);
    const data = {
      appointmentId: uuidv7(),
      customerId: uuidv7(),
      serviceId: uuidv7(),
      branchId: uuidv7(),
    };
    const payload = s.type === 'appointment.pending' ? { appointmentId: data.appointmentId } : data;
    expect(s.schema.safeParse(payload).success).toBe(true);
    expect(s.schema.safeParse({ ...payload, text: 'PRIVATE' }).success).toBe(false);
    expect(s.schema.safeParse({ ...payload, appointmentId: 'invalid' }).success).toBe(false);
    if (s.type === 'appointment.completed')
      expect(s.schema.safeParse({ appointmentId: data.appointmentId }).success).toBe(false);
  }
});

it('attributes a reply and writes exactly one campaignId-only progress event across repeated deliveries', async () => {
  const id = await campaign();
  const p = await person();
  const r = await recipient(id, p);
  const incoming = await storedMessage(p, NOW + HOUR);
  expect(await attribute(incoming)).toBe('attributed');
  expect(await repliedAt(r)).toBe(NOW + HOUR);
  expect(await events(id)).toEqual([
    {
      id: uuidv5(`${r}/campaign-progress-reply`, uuidv5.URL),
      version: 1,
      payload: { campaignId: id },
    },
  ]);
  expect(await attribute(incoming)).toBe('none');
  expect(await events(id)).toHaveLength(1);
});

it.each(['late reply', 'opt-out', 'no recipient'] as const)(
  'does not emit progress for %s',
  async (kind) => {
    const id = await campaign();
    const p = await person();
    const r = kind === 'no recipient' ? null : await recipient(id, p);
    const incoming = await storedMessage(p, NOW + (kind === 'late reply' ? 72 * HOUR + 1 : HOUR), {
      text: kind === 'opt-out' ? 'STOP' : 'Reply',
    });
    expect(await attribute(incoming)).toBe('none');
    if (r !== null) expect(await repliedAt(r)).toBeNull();
    expect(await events(id)).toEqual([]);
  },
);

it('emits once for a campaign booking despite replay, a new event id and uppercase appointment UUIDs', async () => {
  const id = await campaign();
  const data = await appointment(id);
  await deliver('appointment.pending', data);
  await deliver('appointment.pending', data, w.tenant, true);
  expect(await events(id)).toEqual([
    {
      id: uuidv5(`${data.appointmentId}/appointment.pending/campaign-progress`, uuidv5.URL),
      version: 1,
      payload: { campaignId: id },
    },
  ]);
});

it.each(['appointment.pending', 'appointment.completed'])(
  '%s ignores ordinary links and staff bookings',
  async (type) => {
    const count = () =>
      w.rows(sql`SELECT count(*)::int AS total
    FROM outbox_events WHERE event_type = 'campaign.progress'`);
    const before = await count();
    for (const source of ['booking_link', 'staff'] as const) {
      const data = await appointment(null, source);
      if (type === 'appointment.completed') await complete(data);
      await deliver(type, data);
    }
    expect(await count()).toEqual(before);
  },
);

it('uses separate pending and completed keys and deduplicates completion replay', async () => {
  const id = await campaign();
  const data = await appointment(id);
  await deliver('appointment.pending', data);
  await complete(data);
  await deliver('appointment.completed', data);
  await deliver('appointment.completed', data, w.tenant, true);
  const progress = await events(id);
  expect(progress.map((row) => row.id).sort()).toEqual(
    [
      uuidv5(`${data.appointmentId}/appointment.pending/campaign-progress`, uuidv5.URL),
      uuidv5(`${data.appointmentId}/appointment.completed/campaign-progress`, uuidv5.URL),
    ].sort(),
  );
  for (const row of progress)
    expect(row).toMatchObject({ version: 1, payload: { campaignId: id } });
});

it.each(['appointment.pending', 'appointment.completed'])(
  '%s cannot see another tenant appointment under RLS',
  async (type) => {
    const id = await campaign();
    const data = await appointment(id);
    if (type === 'appointment.completed') await complete(data);
    await expect(deliver(type, data, w.otherTenant)).resolves.toBeUndefined();
    expect(await events(id)).toEqual([]);
    expect(await events(id, w.otherTenant)).toEqual([]);
  },
);

it('keeps the inbound commit while attribution and its outbox roll back together, then retries once', async () => {
  class Rollback extends Error {}
  const id = await campaign();
  const p = await person();
  const r = await recipient(id, p);
  const incoming = await storedMessage(p, NOW + HOUR);
  await expect(
    withTenant(w.tenant, async (tx) => {
      expect(await attributeInboundMessage(tx, incoming)).toBe('attributed');
      throw new Rollback();
    }),
  ).rejects.toBeInstanceOf(Rollback);
  expect(
    await w.rows(sql`SELECT id::text AS id FROM messages
    WHERE id = ${incoming.messageId}::uuid AND sent_at = ${incoming.sentAt}::timestamptz`),
  ).toEqual([{ id: incoming.messageId }]);
  expect(await repliedAt(r)).toBeNull();
  expect(await events(id)).toEqual([]);
  expect(await attribute(incoming)).toBe('attributed');
  expect(await repliedAt(r)).toBe(NOW + HOUR);
  expect(await attribute(incoming)).toBe('none');
  expect(await events(id)).toHaveLength(1);
});

it('preserves appointment enrollment alongside booking report progress in the production worker', async () => {
  const id = await campaign();
  const data = await appointment(id);
  await complete(data);
  const trigger = uuidv7();
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
       trigger, steps, starts_at, ends_at, created_by, filter_snapshot, filter_version,
       rules_snapshot, approved_by, approved_at)
     VALUES ($1, $2, $3, $4, 'event', 'Completion enrollment', 'running',
       '{"type":"appointment_completed","serviceIds":null,"delayMinutes":60}'::jsonb,
       '[{"delayDays":0,"template":"Follow up"}]'::jsonb,
       $5::timestamptz - interval '1 day', $5::timestamptz + interval '7 days', $6,
       '{}'::jsonb, 1, '{}'::jsonb, $6, $5::timestamptz - interval '1 day')`,
    [trigger, w.tenant, w.A, w.accA, iso(NOW), w.actors.owner.userId],
  );
  await w.exec(
    `INSERT INTO campaign_status_history (id, tenant_id, campaign_id, from_status, to_status, created_at)
     VALUES ($1, $2, $3, 'pending_approval', 'running', $4::timestamptz - interval '1 day')`,
    [uuidv7(), w.tenant, trigger, iso(NOW)],
  );
  const worker = WORKER_SUBSCRIPTIONS.find((s) => s.type === 'appointment.completed')!;
  await worker.handle({ eventId: uuidv7(), tenantId: w.tenant, data });
  expect(await events(id)).toHaveLength(1);
  expect(
    await w.rows(sql`SELECT appointment_id::text AS appointment FROM campaign_enrollments
    WHERE campaign_id = ${trigger}::uuid`),
  ).toEqual([{ appointment: data.appointmentId }]);
});
