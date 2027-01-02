// S7-11a: aggregate campaign reports over real HTTP; verify tenant/scope, dates, attribution and
// that no customer/message content or writes cross the report boundary.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';
import { type Key, transitionWorld } from './campaign-transitions.fixture.js';

type Person = { customer: string; conversation: string };
type Report = {
  campaignId: string;
  kind: string;
  timeZone: string;
  from: string | null;
  to: string | null;
  totals: {
    expected: number;
    sent: number;
    waiting: number;
    replied: number;
    repliedRate: number | null;
    unknown: { total: number; byCode: { code: string; count: number }[] };
    failed: { total: number; byCode: { code: string; count: number }[] };
    skipped: { total: number; byReason: { code: string; count: number }[] };
    bookings: number;
    bookingsCompleted: number;
  };
  steps: {
    stepNo: number;
    customersAtStep: number | null;
    expected: number;
    sent: number;
    replied: number;
    unknown: { total: number; byCode: { code: string; count: number }[] };
    bookings: number;
    bookingsCompleted: number;
  }[];
};
let w: Awaited<ReturnType<typeof transitionWorld>>;
let campaignA: string;
let campaignB: string;
let foreignCampaign: string;
let drip: string;
let account: string;
let service: string;

// messages is partitioned by month, so every instant hangs off a recent day V (3 days ago).
const DAY = 86_400_000;
const V = new Date(Date.now() - 3 * DAY).toISOString().slice(0, 10);
const onDay = (offset: number) =>
  new Date(Date.parse(`${V}T00:00:00Z`) + offset * DAY).toISOString().slice(0, 10);
const stamp = (offset: number, time: string) => `${onDay(offset)}T${time}.000Z`;
const sendAt = stamp(-2, '10:00:00');
const sendAt2 = stamp(0, '10:00:00');
const bookingSentAt = stamp(-1, '17:30:00');
async function person(name = `Customer ${uuidv7()}`, withPhone = false): Promise<Person> {
  const customer = uuidv7();
  const conversation = uuidv7();
  await w.exec(
    `INSERT INTO customers (id, tenant_id, source, full_name)
     VALUES ($1, $2, 'manual', $3)`,
    [customer, w.tenant, name],
  );
  if (withPhone)
    await w.exec(
      `INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx)
       VALUES ($1, $2, $3::uuid, 'phone', '+84912345999', decode(md5($4) || md5($5), 'hex'))`,
      [uuidv7(), w.tenant, customer, `report-${customer}`, customer],
    );
  await w.exec(
    `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
       thread_type, thread_id, status, status_at, last_message_at)
     VALUES ($1, $2, $3, $4, $5, 'user', $6, 'open', now(), now())`,
    [conversation, w.tenant, w.A, account, customer, `thread-${uuidv7()}`],
  );
  return { customer, conversation };
}

async function recipient(
  id: string,
  p: Person,
  status: 'sent' | 'failed' | 'skipped' | 'pending' | 'queued',
  options: {
    reason?: string;
    step?: number;
    enrollment?: string;
    sentAt?: string;
    replied?: boolean;
    sendStatus?: string;
  } = {},
) {
  const recipientId = uuidv7();
  const messageId = status === 'sent' ? uuidv7() : null;
  const sentAtValue = status === 'sent' ? (options.sentAt ?? sendAt) : null;
  await w.exec(
    `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
       customer_id, conversation_id, enrollment_id, step_no, due_at, status, reason_code,
       queued_at, decided_at, message_id, message_sent_at, replied_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $7::uuid IS NOT NULL THEN now() END,
       $9, $10, CASE WHEN $9 IN ('queued','sent') THEN COALESCE($11::timestamptz, now()) END,
       CASE WHEN $9 IN ('sent','failed','skipped') THEN now() END, $12,
       $11::timestamptz, CASE WHEN $13 THEN $11::timestamptz END)`,
    [
      recipientId,
      w.tenant,
      id,
      account,
      p.customer,
      p.conversation,
      options.enrollment ?? null,
      options.step ?? 1,
      status,
      options.reason ?? null,
      sentAtValue,
      messageId,
      options.replied ?? false,
    ],
  );
  if (messageId !== null)
    await w.exec(
      `INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
         direction, origin, msg_type, content_kind, text, external_message_id, send_status,
         received_at)
       VALUES ($1, $2, $3::timestamptz, $4, $5, 'outbound', 'campaign', 'webchat', 'text',
         'PRIVATE-TEXT-S711', $6, $7, $3::timestamptz)`,
      [
        messageId,
        w.tenant,
        sentAtValue,
        p.conversation,
        account,
        uuidv7(),
        options.sendStatus ?? 'sent',
      ],
    );
  return { recipientId, messageId, sentAt: sentAtValue };
}

async function enrollment(
  campaignId: string,
  p: Person,
  status: 'active' | 'stopped' | 'excluded',
  currentStep: number,
  stopReason: string | null = null,
) {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id, source_key,
       trigger_type, anchor_at, status, stop_reason, current_step, ended_at)
     VALUES ($1, $2, $3, $4, 'customer', 'new_customer', now(), $5, $6, $7,
       CASE WHEN $5 = 'active' THEN NULL ELSE now() END)`,
    [id, w.tenant, campaignId, p.customer, status, stopReason, currentStep],
  );
  return id;
}

async function booking(
  campaignId: string,
  p: Person,
  sentAtValue: string,
  createdAt: string,
  status: 'completed' | 'cancelled',
) {
  const link = uuidv7();
  const appointment = uuidv7();
  const linkAt = new Date(Date.parse(sentAtValue) - 1000).toISOString();
  await w.exec(
    `INSERT INTO booking_links (id, tenant_id, customer_id, branch_id, conversation_id,
       purpose, token_digest, expires_at, created_by, campaign_id, created_at)
     VALUES ($1, $2, $3, $4, $5, 'booking', sha256(convert_to(random()::text, 'UTF8')),
       $6::timestamptz + interval '6 days', $7, $8, $6::timestamptz)`,
    [link, w.tenant, p.customer, w.A, p.conversation, linkAt, w.actors.ma.userId, campaignId],
  );
  await w.exec(
    `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
       performer_user_id, starts_at, ends_at, blocked_until, status, source, booking_link_id,
       consent_text_version, consented_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz + interval '1 day',
       $7::timestamptz + interval '1 day 1 hour', $7::timestamptz + interval '1 day 1 hour',
       $8, 'booking_link', $9, 'v1', $7::timestamptz, $7::timestamptz)`,
    [
      appointment,
      w.tenant,
      p.customer,
      w.A,
      service,
      w.actors.owner.userId,
      createdAt,
      status,
      link,
    ],
  );
}

beforeAll(async () => {
  w = await transitionWorld();
  campaignA = (await w.create('ma')).id;
  campaignB = (await w.create('ma')).id;
  const rows = await w.rows<{ a: string }>(sql`SELECT channel_account_id::text AS a
    FROM campaigns WHERE id = ${campaignA}::uuid`);
  account = rows[0]!.a;
  drip = uuidv7();
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name,
       segment_id, template, trigger, steps, ends_at, created_by)
     VALUES ($1, $2, $3, $4, 'drip', 'Report steps', $5, NULL,
       '{"type":"new_customer","delayMinutes":60}'::jsonb,
       '[{"delayDays":0,"template":"Hello"},{"delayDays":1,"template":"Hi"}]'::jsonb,
       now() + interval '30 days', $6)`,
    [drip, w.tenant, w.A, account, w.segA, w.actors.ma.userId],
  );
  service = uuidv7();
  await w.exec(
    'INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES ($1,$2,$3,60)',
    [service, w.tenant, `Report service ${service}`],
  );
  await w.exec('INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1,$2,$3)', [
    w.tenant,
    w.A,
    service,
  ]);
  await w.exec(
    'INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
    [w.tenant, w.A, w.actors.owner.userId],
  );

  const p = await person('PRIVATE-NAME-S711', true);
  await recipient(campaignA, p, 'sent', { sentAt: bookingSentAt, sendStatus: 'unknown' });
  await recipient(campaignA, await person(), 'sent', { sendStatus: 'sent', replied: true });
  const latePerson = await person();
  const lateSent = await recipient(campaignA, latePerson, 'sent', {
    sentAt: stamp(-10, '10:00:00'),
  });
  await recipient(campaignA, await person(), 'failed', { reason: 'not_connected' });
  await recipient(campaignA, await person(), 'failed', { reason: 'temporary' });
  await recipient(campaignA, await person(), 'skipped', { reason: 'opted_out' });
  await recipient(campaignA, await person(), 'pending');
  await recipient(campaignA, await person(), 'queued');
  await booking(campaignA, p, bookingSentAt, bookingSentAt, 'completed');
  await booking(campaignA, p, bookingSentAt, stamp(-1, '18:00:00'), 'cancelled');
  await booking(campaignA, latePerson, lateSent.sentAt!, stamp(-3, '10:00:00'), 'cancelled');
  await booking(campaignA, latePerson, lateSent.sentAt!, stamp(-3, '10:00:01'), 'cancelled');
  const pB = await person();
  const sentB = await recipient(campaignB, pB, 'sent', { sentAt: sendAt });
  await booking(campaignB, pB, sentB.sentAt!, stamp(-1, '17:30:00'), 'completed');
  await w.exec(
    `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
       performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,now()+interval '1 day',now()+interval '1 day 1 hour',
       now()+interval '1 day 1 hour','cancelled','staff',$6,'${stamp(-1, '17:30:00')}')`,
    [uuidv7(), w.tenant, p.customer, w.A, service, w.actors.owner.userId],
  );

  const stepped = await person();
  const activeTwo = await enrollment(drip, stepped, 'active', 2);
  const sentOne = await recipient(drip, stepped, 'sent', {
    enrollment: activeTwo,
    step: 1,
    sentAt: sendAt,
  });
  const sentTwo = await recipient(drip, stepped, 'sent', {
    enrollment: activeTwo,
    step: 2,
    sentAt: sendAt2,
  });
  await enrollment(drip, await person(), 'active', 1);
  await enrollment(drip, await person(), 'excluded', 1, 'baseline');
  await enrollment(drip, await person(), 'stopped', 1, 'campaign_ended');
  await booking(drip, stepped, sentOne.sentAt!, stamp(-1, '12:00:00'), 'completed');
  await booking(drip, stepped, sentTwo.sentAt!, stamp(1, '12:00:00'), 'cancelled');

  const foreign = await w.create('foreign');
  foreignCampaign = foreign.id;
  await asOwnerTenant(w.otherTenant, async (client) => {
    const { rows } = await client.query<{
      branch: string;
      account: string;
    }>(
      'SELECT branch_id::text AS branch, channel_account_id::text AS account FROM campaigns WHERE id = $1',
      [foreignCampaign],
    );
    const foreignBranch = rows[0]!.branch;
    const foreignAccount = rows[0]!.account;
    const foreignCustomer = uuidv7();
    const foreignConversation = uuidv7();
    const foreignService = uuidv7();
    const foreignRecipient = uuidv7();
    const foreignMessage = uuidv7();
    const foreignLink = uuidv7();
    await client.query(
      `INSERT INTO customers (id, tenant_id, source)
      VALUES ($1, $2, 'manual')`,
      [foreignCustomer, w.otherTenant],
    );
    await client.query(
      `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES ($1,$2,$3,$4,$5,'user',$6,'open',now(),now())`,
      [
        foreignConversation,
        w.otherTenant,
        foreignBranch,
        foreignAccount,
        foreignCustomer,
        `foreign-${uuidv7()}`,
      ],
    );
    await client.query(
      `INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES ($1,$2,$3,60)`,
      [foreignService, w.otherTenant, `Foreign report ${foreignService}`],
    );
    await client.query(
      `INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES ($1,$2,$3)`,
      [w.otherTenant, foreignBranch, foreignService],
    );
    await client.query(
      `INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [w.otherTenant, foreignBranch, w.actors.foreign.userId],
    );
    await client.query(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
      channel_account_id, customer_id, conversation_id, status, reason_code, decided_at,
      message_id, message_sent_at, queued_at, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,'sent',NULL,now(),$7,'${stamp(-1, '17:30:00')}',now(),now())`,
      [
        foreignRecipient,
        w.otherTenant,
        foreignCampaign,
        foreignAccount,
        foreignCustomer,
        foreignConversation,
        foreignMessage,
      ],
    );
    await client.query(
      `INSERT INTO booking_links (id, tenant_id, customer_id, branch_id,
      conversation_id, purpose, token_digest, expires_at, created_by, campaign_id, created_at)
      VALUES ($1,$2,$3,$4,$5,'booking',sha256(convert_to(random()::text,'UTF8')),
      '${stamp(5, '10:00:00')}',$6,$7,'${stamp(-1, '17:29:59')}')`,
      [
        foreignLink,
        w.otherTenant,
        foreignCustomer,
        foreignBranch,
        foreignConversation,
        w.actors.foreign.userId,
        foreignCampaign,
      ],
    );
    await client.query(
      `INSERT INTO appointments (id, tenant_id, customer_id, branch_id,
      service_id, performer_user_id, starts_at, ends_at, blocked_until, status, source,
      booking_link_id, consent_text_version, consented_at, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,now()+interval '1 day',now()+interval '1 day 1 hour',
      now()+interval '1 day 1 hour','completed','booking_link',$7,'v1',now(),'${stamp(-1, '18:00:00')}')`,
      [
        uuidv7(),
        w.otherTenant,
        foreignCustomer,
        foreignBranch,
        foreignService,
        w.actors.foreign.userId,
        foreignLink,
      ],
    );
  });
}, 60_000);

afterAll(async () => {
  await w?.close();
});

const get = (key: Key, id = campaignA, query = '') =>
  w.call(key, 'GET', `/campaigns/${id}/report${query ? `?${query}` : ''}`);
const report = async (key: Key, id = campaignA, query = '') => {
  const response = await get(key, id, query);
  expect(response.status, response.text).toBe(200);
  return json(response.text) as unknown as Report;
};

describe('GET /api/campaigns/:id/report (S7-11a)', () => {
  it('counts recipient outcomes and booking attribution without private data', async () => {
    const result = await report('ma');
    expect(result.totals).toMatchObject({
      expected: 8,
      sent: 2,
      waiting: 2,
      replied: 1,
      repliedRate: 1 / 2,
      unknown: { total: 1, byCode: [{ code: 'no_code', count: 1 }] },
      failed: {
        total: 2,
        byCode: [
          { code: 'not_connected', count: 1 },
          { code: 'temporary', count: 1 },
        ],
      },
      skipped: { total: 1, byReason: [{ code: 'opted_out', count: 1 }] },
      bookings: 2,
      bookingsCompleted: 1,
    });
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({
      expected: 8,
      sent: 2,
      replied: 1,
      unknown: { total: 1, byCode: [{ code: 'no_code', count: 1 }] },
    });
    const messages = (
      await w.rows<{ sent: number; unknown: number }>(sql`SELECT
        (count(*) FILTER (WHERE m.send_status = 'sent'))::int AS sent,
        (count(*) FILTER (WHERE m.send_status = 'unknown'))::int AS unknown
      FROM messages m WHERE (m.id, m.sent_at) IN (SELECT message_id, message_sent_at
        FROM campaign_recipients WHERE campaign_id = ${campaignA}::uuid)`)
    )[0]!;
    expect(result.totals.sent).toBe(messages.sent);
    expect(result.totals.unknown.total).toBe(messages.unknown);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE-NAME-S711|\+84912345999|PRIVATE-TEXT-S711/);
    expect(Object.keys(result).sort()).toEqual(
      ['campaignId', 'from', 'kind', 'steps', 'timeZone', 'to', 'totals'].sort(),
    );
    for (const key of ['customerId', 'name', 'phone', 'text'])
      expect(JSON.stringify(result)).not.toContain(`"${key}"`);
  });

  it('splits unknown results by Zalo code, and moves one to sent once it is confirmed', async () => {
    const id = (await w.create('owner')).id;
    const zero = { total: 0, byCode: [] };
    expect((await report('owner', id)).totals).toMatchObject({
      expected: 0,
      sent: 0,
      replied: 0,
      repliedRate: null,
      unknown: zero,
    });

    await recipient(id, await person(), 'sent', { replied: true });
    await recipient(id, await person(), 'sent', { sendStatus: 'unknown', replied: true });
    const coded: Awaited<ReturnType<typeof recipient>>[] = [];
    for (const code of [216, 216, -3]) {
      const row = await recipient(id, await person(), 'sent', { sendStatus: 'unknown' });
      await w.exec('UPDATE messages SET send_sdk_code = $1 WHERE id = $2', [code, row.messageId]);
      coded.push(row);
    }
    const before = await report('owner', id);
    for (const metrics of [before.totals, before.steps[0]])
      expect(metrics).toMatchObject({
        expected: 5,
        sent: 1,
        replied: 1,
        repliedRate: 1,
        failed: zero,
        unknown: {
          total: 4,
          byCode: [
            { code: 'no_code', count: 1 },
            { code: 'sdk_216', count: 2 },
            { code: 'sdk_m3', count: 1 },
          ],
        },
      });
    // The reply itself is not hidden: both customers stay in the replies list.
    const replies = await w.call('owner', 'GET', `/campaigns/${id}/replies`);
    expect(replies.status, replies.text).toBe(200);
    expect((json(replies.text) as { items: unknown[] }).items).toHaveLength(2);

    // An echo confirms one of the 216 messages (send_sdk_code is cleared with it).
    await w.exec(`UPDATE messages SET send_status = 'sent', send_sdk_code = NULL WHERE id = $1`, [
      coded[0]!.messageId,
    ]);
    expect((await report('owner', id)).totals).toMatchObject({
      expected: 5,
      sent: 2,
      replied: 1,
      repliedRate: 1 / 2,
      unknown: {
        total: 3,
        byCode: [
          { code: 'no_code', count: 1 },
          { code: 'sdk_216', count: 1 },
          { code: 'sdk_m3', count: 1 },
        ],
      },
    });
  });

  it('counts a sent recipient without a stored message as sent', async () => {
    const id = (await w.create('owner')).id;
    const row = await recipient(id, await person(), 'sent');
    await w.exec('UPDATE campaign_recipients SET message_id = gen_random_uuid() WHERE id = $1', [
      row.recipientId,
    ]);
    expect((await report('owner', id)).totals).toMatchObject({
      expected: 1,
      sent: 1,
      unknown: { total: 0, byCode: [] },
    });
  });

  it('counts only active non-baseline enrollments at their current step', async () => {
    const result = await report('ma', drip);
    expect(
      result.steps.map((s: { stepNo: number; customersAtStep: number | null }) => [
        s.stepNo,
        s.customersAtStep,
      ]),
    ).toEqual([
      [1, 1],
      [2, 1],
    ]);
  });

  it('attributes bookings to the earliest eligible sent step and excludes staff and late bookings', async () => {
    const result = await report('ma', drip);
    expect(
      result.steps.map((s: { stepNo: number; bookings: number; bookingsCompleted: number }) => [
        s.stepNo,
        s.bookings,
        s.bookingsCompleted,
      ]),
    ).toEqual([
      [1, 1, 1],
      [2, 1, 0],
    ]);
    expect((await report('ma', campaignB)).totals).toMatchObject({
      bookings: 1,
      bookingsCompleted: 1,
    });
  });

  it('uses Vietnam calendar-day bounds and requires a complete valid range', async () => {
    expect((await report('ma', campaignA, `from=${V}&to=${V}`)).totals.bookings).toBe(2);
    expect(
      (await report('ma', campaignA, `from=${onDay(-1)}&to=${onDay(-1)}`)).totals.bookings,
    ).toBe(0);
    for (const query of [
      'from=2026-11-30',
      'to=2026-11-30',
      'from=1999-12-31&to=2000-01-01',
      'from=9999-12-31&to=9999-12-31',
      'from=2026-02-30&to=2026-03-01',
      'from=2026-12-01&to=2026-11-30',
      'from=2026-01-01&to=2026-04-03',
      'from=2026-11-30&to=2026-11-30&extra=x',
    ])
      expect(codeOf(await get('ma', campaignA, query))).toBe('400 BAD_REQUEST');
  });

  it('checks campaign permission, plan, branch and tenant scope before returning data', async () => {
    expect(codeOf(await get('sa'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await get('rv'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await get('mb'))).toBe('404 NOT_FOUND');
    for (const key of ['sa', 'mb'] as const)
      expect((await get(key)).text).not.toMatch(/totals|no_code|sdk_/);
    expect(codeOf(await get('owner', 'not-a-uuid'))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('owner', uuidv7()))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('owner', foreignCampaign))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('noPlan', await w.planlessCampaign()))).toBe('403 CAMPAIGN_DISABLED');
    const creatorRole = uuidv7();
    await w.exec('DELETE FROM user_branch_roles WHERE user_id = $1', [w.actors.ma.userId]);
    await w.exec('INSERT INTO roles (id, tenant_id, name) VALUES ($1, $2, $3)', [
      creatorRole,
      w.tenant,
      `Report creator ${creatorRole}`,
    ]);
    await w.exec(
      `INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      VALUES ($1, $2, 'campaign.create', 'branch')`,
      [w.tenant, creatorRole],
    );
    await w.exec(
      `INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
      VALUES ($1, $2, $3, $4, $5)`,
      [uuidv7(), w.tenant, w.actors.ma.userId, creatorRole, w.A],
    );
    expect((await get('ma')).status).toBe(200);
    await w.exec(
      `DELETE FROM role_permissions rp USING user_branch_roles ubr
      WHERE ubr.user_id = $1 AND ubr.role_id = rp.role_id AND rp.permission_key = 'campaign.create'`,
      [w.actors.ma.userId],
    );
    expect(codeOf(await get('ma'))).toBe('403 PERMISSION_DENIED');
  });

  it('does not change recipient, booking, message, audit or outbox rows', async () => {
    const before = (
      await w.rows(sql`SELECT
      (SELECT count(*)::int FROM campaign_recipients) AS recipients,
      (SELECT count(*)::int FROM booking_links) AS links,
      (SELECT count(*)::int FROM appointments) AS appointments,
      (SELECT count(*)::int FROM messages) AS messages,
      (SELECT count(*)::int FROM outbox_events) AS outbox,
      (SELECT count(*)::int FROM audit_logs) AS audits`)
    )[0];
    await report('owner');
    expect(
      (
        await w.rows(sql`SELECT
      (SELECT count(*)::int FROM campaign_recipients) AS recipients,
      (SELECT count(*)::int FROM booking_links) AS links,
      (SELECT count(*)::int FROM appointments) AS appointments,
      (SELECT count(*)::int FROM messages) AS messages,
      (SELECT count(*)::int FROM outbox_events) AS outbox,
      (SELECT count(*)::int FROM audit_logs) AS audits`)
      )[0],
    ).toEqual(before);
  });

  it('filters recipients by decision time, not by when a drip step row was created', async () => {
    const all = (await report('owner', campaignA)).totals.sent;
    expect(all).toBeGreaterThan(0);
    await w.exec(
      `UPDATE campaign_recipients SET created_at = '2020-01-01T00:00:00Z' WHERE campaign_id = $1`,
      [campaignA],
    );
    const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    const decidedToday = await report('owner', campaignA, `from=${today}&to=${today}`);
    expect(decidedToday.totals.sent).toBe(all);
    const old = await report('owner', campaignA, 'from=2020-01-01&to=2020-01-01');
    expect(old.totals.sent).toBe(0);
  });
});
