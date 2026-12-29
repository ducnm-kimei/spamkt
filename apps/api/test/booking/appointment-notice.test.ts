import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { v5 as uuidv5 } from 'uuid';
import {
  BOOKING_TEMPLATE_KEYS,
  DEFAULT_BOOKING_TEMPLATES,
  formatAppointmentTime,
  maskPhonesInText,
  renderBookingTemplate,
  type BookingTemplateKey,
} from '@spamkt/shared';
import { queueAppointmentNotice } from '../../src/modules/booking/appointment-notice.js';
import { findLinkByDigest } from '../../src/modules/booking/public/public-booking.repository.js';
import { send } from '../support/http.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let port: number;
let conversation: string;
let channelAccount: string;
let assigneesBefore: number;
let day = 0;
const customerName = 'Lan 0987654321';
const internalNote = 'PRIVATE-INTERNAL-NOTE';
const customerNote = 'PRIVATE-CUSTOMER-NOTE';
const contactPhone = '0912 345 678';
// S35-01e: the customer code is for staff lists only; no notice may carry it.
const customerCode = 'KHLEAK01';
const custom = 'Xin chào {ten_khach}: {dich_vu} lúc {gio_hen} tại {co_so} ĐÃ XÁC NHẬN.';
const secrets = [
  '0987654321',
  '0912345678',
  '+84912345678',
  internalNote,
  customerNote,
  customerCode,
];
const digest = (t: string) => createHash('sha256').update(Buffer.from(t, 'base64url')).digest();
const keyOf = (id: string, kind: BookingTemplateKey) =>
  uuidv5(`${id.toLowerCase()}/${kind}/notice`, uuidv5.URL);
const nextStart = () => {
  day += 1;
  return new Date(Date.parse(f.body.startsAt) + day * 86400000).toISOString();
};
const vars = (startsAt: string) => ({
  ten_khach: maskPhonesInText(customerName),
  dich_vu: 'Treatment',
  gio_hen: formatAppointmentTime(startsAt),
  co_so: 'A',
});
type Notice = { key: string; text: string; sendStatus: string; userId: string | null };
const notices = (id: string, tenant = f.tenant) =>
  withTenant(tenant, async (tx) => {
    const keys = BOOKING_TEMPLATE_KEYS.map((kind) => keyOf(id, kind));
    return (
      await tx.execute<Notice & { conversationId: string; origin: string }>(sql`SELECT
        external_message_id::text AS key, text, send_status AS "sendStatus", origin,
        sent_by_user_id::text AS "userId", conversation_id::text AS "conversationId"
      FROM messages WHERE external_message_id::text IN (${sql.join(keys, sql`,`)})`)
    ).rows;
  });
const flagOf = (id: string) =>
  withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ flag: boolean }>(
          sql`SELECT customer_not_notified AS flag FROM appointments WHERE id=${id}`,
        )
      ).rows[0]!.flag,
  );
const assignees = () =>
  withTenant(f.tenant, async (tx) =>
    Number(
      (await tx.execute<{ n: string }>(sql`SELECT count(*) AS n FROM customer_assignees`)).rows[0]!
        .n,
    ),
  );
async function create(status: 'pending' | 'confirmed', customer = f.customer) {
  const startsAt = nextStart();
  const r = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    customerId: customer,
    startsAt,
    status,
    internalNote,
  });
  expect(r.status, r.text).toBe(200);
  return { id: json(r.text).id as string, startsAt };
}
function expectOne(rows: Notice[], id: string, kind: BookingTemplateKey, text: string) {
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    key: keyOf(id, kind),
    text,
    origin: 'system',
    sendStatus: 'queued',
    userId: null,
    conversationId: conversation,
  });
  for (const secret of secrets) expect(rows[0]!.text).not.toContain(secret);
}

beforeAll(async () => {
  f = await fixture();
  port = (f.app.getHttpServer().address() as AddressInfo).port;
  conversation = uuid();
  await withTenant(f.tenant, async (tx) => {
    const account = uuid();
    channelAccount = account;
    await tx.execute(sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking}',
      ${JSON.stringify({ publicEnabled: true, consentTextVersion: 'v1', messageTemplates: { confirmed: custom } })}::jsonb)`);
    await tx.execute(sql`UPDATE customers SET full_name=${customerName},customer_code=${customerCode}
      WHERE id=${f.customer}`);
    await tx.execute(
      sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by) VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`,
    );
    // The session is lost: notices are still queued, the send queue waits for a reconnect.
    await tx.execute(
      sql`UPDATE channel_accounts SET session_state='disconnected' WHERE id=${account}`,
    );
    await tx.execute(
      sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at) VALUES (${conversation},${f.tenant},${account},${f.branch},'user',${f.customer},${f.customer},'new',now(),now())`,
    );
    // A group thread of the other customer is never a 1-1 target.
    await tx.execute(
      sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,status,status_at,last_message_at) VALUES (${uuid()},${f.tenant},${account},${f.branch},'group',${uuid()},'new',now(),now())`,
    );
  });
  assigneesBefore = await assignees();
});
afterAll(async () => {
  await f?.close();
});

it('queues the received notice once for a booking-link request (default template)', async () => {
  const token = randomBytes(32).toString('base64url');
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO booking_links
    (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
    VALUES (${uuid()},${f.tenant},${f.customer},${f.branch},${conversation},'booking',${digest(token)},now()+interval '1 day',${f.actors.owner.userId})`),
  );
  const startsAt = nextStart();
  const post = (route: string, body: unknown) =>
    send(port, 'POST', 'write.spa.localhost', `/public/booking/${token}/${route}`, {
      body: JSON.stringify(body),
      headers: { 'idempotency-key': 'notice-key-001' },
    });
  expect((await post('hold', { serviceId: f.service, startsAt })).status).toBe(200);
  const body = {
    serviceId: f.service,
    consent: true,
    consentTextVersion: 'v1',
    contactPhone,
    note: customerNote,
  };
  const r = await post('requests', body);
  expect(r.status, r.text).toBe(201);
  expect((await post('requests', body)).status).toBe(201);
  const id = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`SELECT id::text FROM appointments
        WHERE booking_link_id=(SELECT id FROM booking_links WHERE token_digest=${digest(token)})`)
      ).rows[0]!.id,
  );
  const text = renderBookingTemplate(
    'received',
    DEFAULT_BOOKING_TEMPLATES.received,
    vars(startsAt),
  );
  expectOne(await notices(id), id, 'received', text);
  expect(await flagOf(id)).toBe(false);
});

it('staff pending sends nothing; approval sends the tenant template once', async () => {
  const { id, startsAt } = await create('pending');
  expect(await notices(id)).toEqual([]);
  const r = await f.call('owner', 'POST', `/appointments/${id}/confirm`, { version: 1 });
  expect(r.status, r.text).toBe(200);
  const rows = await notices(id);
  expectOne(rows, id, 'confirmed', renderBookingTemplate('confirmed', custom, vars(startsAt)));
  const jobs = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(sql`SELECT payload FROM outbox_events WHERE event_type='queue.job'
        AND payload->>'type'='message.send' AND payload->'data'->>'messageId' IN
          (SELECT id::text FROM messages WHERE external_message_id=${keyOf(id, 'confirmed')})`)
      ).rows,
  );
  expect(jobs).toHaveLength(1);
  expect(
    await withTenant(f.tenant, (tx) =>
      queueAppointmentNotice(tx, { appointmentId: id, kind: 'confirmed' }),
    ),
  ).toBe('replayed');
  expect(await notices(id)).toHaveLength(1);
  expect(await flagOf(id)).toBe(false);
  expect(await assignees()).toBe(assigneesBefore);
});

it('staff creating a confirmed appointment sends the confirmed notice', async () => {
  const { id, startsAt } = await create('confirmed');
  expectOne(
    await notices(id),
    id,
    'confirmed',
    renderBookingTemplate('confirmed', custom, vars(startsAt)),
  );
});

it('proposal sends the proposal link, and the customer confirmation sends confirmed', async () => {
  const { id } = await create('pending');
  const proposedStart = new Date(Date.parse(nextStart()) + 3600000).toISOString();
  const r = await f.call('owner', 'POST', `/appointments/${id}/propose`, {
    version: 1,
    startsAt: proposedStart,
  });
  expect(r.status, r.text).toBe(200);
  const token = json(r.text).proposalLink as string;
  const rows = await notices(id);
  expect(rows).toHaveLength(1);
  const url = /https?:\/\/[^\s]+\/dat-lich\/([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(
    rows[0]!.text,
  );
  expect(url?.[1]).toBe(token);
  const stored = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ digest: Buffer }>(sql`SELECT token_digest AS digest FROM booking_links
        WHERE appointment_id=${id} AND purpose='proposal'`)
      ).rows,
  );
  expect(stored).toHaveLength(1);
  expect(stored[0]!.digest).toEqual(digest(url![1]!));
  const text = renderBookingTemplate('proposed', DEFAULT_BOOKING_TEMPLATES.proposed, {
    ...vars(proposedStart),
    link: url![0],
  });
  expectOne(rows, id, 'proposed', text);
  expect(f.logs.join('')).not.toContain(token);

  const c = await send(
    port,
    'POST',
    'write.spa.localhost',
    `/public/booking/${token}/proposal/confirm`,
    { body: '{}' },
  );
  expect(c.status, c.text).toBe(200);
  const confirmed = (await notices(id)).filter((n) => n.key === keyOf(id, 'confirmed'));
  expectOne(
    confirmed,
    id,
    'confirmed',
    renderBookingTemplate('confirmed', custom, vars(proposedStart)),
  );
  expect(await notices(id)).toHaveLength(2);
});

it('rejection sends the fixed sentence of the reason code, never the typed note', async () => {
  const { id, startsAt } = await create('pending');
  const note = 'Hết phòng, gọi 0912345678';
  const r = await f.call('owner', 'POST', `/appointments/${id}/reject`, {
    version: 1,
    reasonCode: 'unavailable',
    note,
  });
  expect(r.status, r.text).toBe(200);
  const text = renderBookingTemplate('rejected', DEFAULT_BOOKING_TEMPLATES.rejected, {
    ...vars(startsAt),
    ly_do: 'khung giờ này đã kín lịch',
  });
  expect(text).toContain('khung giờ này đã kín lịch');
  const rows = await notices(id);
  expectOne(rows, id, 'rejected', text);
  expect(rows[0]!.text).not.toContain('Hết phòng');
});

it('proposal for a merged customer links and notifies on the kept conversation', async () => {
  const merged = uuid();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${merged},${f.tenant},'manual','Merged duplicate')`),
  );
  const { id } = await create('pending', merged);
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE customers SET merged_into_id=${f.customer},merged_at=now()
      WHERE id=${merged}`),
  );
  const proposedStart = new Date(Date.parse(nextStart()) + 3600000).toISOString();
  const r = await f.call('owner', 'POST', `/appointments/${id}/propose`, {
    version: 1,
    startsAt: proposedStart,
  });
  expect(r.status, r.text).toBe(200);
  const token = json(r.text).proposalLink as string;
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const links = await withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ conversationId: string; customerId: string }>(sql`SELECT
          conversation_id::text AS "conversationId", customer_id::text AS "customerId"
          FROM booking_links WHERE appointment_id=${id} AND purpose='proposal'`)
      ).rows,
  );
  // The link must belong to the kept customer: the public lookup ignores merged customers.
  expect(links).toEqual([{ conversationId: conversation, customerId: f.customer }]);
  const resolved = await withTenant(f.tenant, (tx) => findLinkByDigest(tx, digest(token)));
  expect(resolved).toMatchObject({ kind: 'proposal', customerId: f.customer });
  const rows = await notices(id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ key: keyOf(id, 'proposed'), conversationId: conversation });
  expect(rows[0]!.text).toContain(token);
  expect(await flagOf(id)).toBe(false);
});

it('no 1-1 conversation: no message and the not-notified flag', async () => {
  const { id } = await create('confirmed', f.unassigned);
  expect(await notices(id)).toEqual([]);
  expect(await flagOf(id)).toBe(true);
  const r = await f.call('owner', 'GET', `/appointments/${id}`, undefined);
  expect(r.status, r.text).toBe(200);
  expect(json(r.text).customerNotNotified).toBe(true);
});

it('removed channel account: no message and the not-notified flag', async () => {
  const id = uuid();
  await withTenant(f.tenant, async (tx) => {
    const account = uuid();
    await tx.execute(
      sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by) VALUES (${account},${f.tenant},${f.other},'zalo_personal',${f.actors.owner.userId})`,
    );
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${uuid()},${f.tenant},${account},${f.other},'user',${uuid()},${f.customer},'new',now(),now())`);
    await tx.execute(sql`UPDATE channel_accounts SET lifecycle='removed',desired_state='stopped',
      removed_at=now() WHERE id=${account}`);
    const start = new Date(nextStart());
    const end = new Date(start.getTime() + 1800000);
    const owner = f.actors.owner.userId;
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${f.tenant},${f.other},${f.service}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${f.other},${owner}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${id},${f.tenant},${f.customer},${f.other},${f.service},${owner},${start},${end},${end},'confirmed','staff',${owner})`);
  });
  expect(
    await withTenant(f.tenant, (tx) =>
      queueAppointmentNotice(tx, { appointmentId: id, kind: 'confirmed' }),
    ),
  ).toBe('not_notified');
  expect(await notices(id)).toEqual([]);
  expect(await flagOf(id)).toBe(true);
});

it('another tenant cannot read or notify an appointment (RLS)', async () => {
  const { id } = await create('pending');
  expect(
    await withTenant(f.foreignTenant, (tx) =>
      queueAppointmentNotice(tx, { appointmentId: id, kind: 'confirmed' }),
    ),
  ).toBe('not_found');
  expect(await notices(id)).toEqual([]);
  expect(await notices(id, f.foreignTenant)).toEqual([]);
  expect(await flagOf(id)).toBe(false);
});

it('never logs phones, notes or notice text', async () => {
  const lines = f.logs.join('');
  for (const secret of [...secrets, 'ĐÃ XÁC NHẬN', 'Hết phòng'])
    expect(lines).not.toContain(secret);
  expect(await assignees()).toBe(assigneesBefore);
});

it('names the customer by the surviving profile first, Zalo name included (ten_khach)', async () => {
  const kept = uuid();
  const merged = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,display_name)
      VALUES (${kept},${f.tenant},'zalo','Survivor Zalo')`);
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${merged},${f.tenant},'manual','Old Full Name')`);
    await tx.execute(
      sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at) VALUES (${uuid()},${f.tenant},${channelAccount},${f.branch},'user',${kept},${kept},'new',now(),now())`,
    );
  });
  const { id } = await create('pending', merged);
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE customers SET merged_into_id=${kept},merged_at=now() WHERE id=${merged}`),
  );
  const r = await f.call('owner', 'POST', `/appointments/${id}/confirm`, { version: 1 });
  expect(r.status, r.text).toBe(200);
  const rows = await notices(id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.text).toContain('Xin chào Survivor Zalo:');
  expect(rows[0]!.text).not.toContain('Old Full Name');
});
