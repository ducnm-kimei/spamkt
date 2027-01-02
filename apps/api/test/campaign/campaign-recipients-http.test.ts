// S6-08d: campaign recipients, history and recipient counts over real HTTP: names, phones and
// conversation ids only inside the caller's customer/chat scope, phone always masked; scope, tenant.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';
import { type Key, transitionWorld } from './campaign-transitions.fixture.js';
import { HIDDEN_NAME_PARTS, LIST_NAME_CASES, SET_LIST_NAME } from './list-name.fixture.js';

// messages is partitioned by month (previous month .. +3): fixture instants follow the clock.
const DAY0 = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);

type Item = Record<string, unknown> & { id: string; status: string; shortId: string };
type Page = { items: Item[]; nextCursor: string | null };
let w: Awaited<ReturnType<typeof transitionWorld>>;
let cA: string;
let acc = '';
beforeAll(async () => {
  w = await transitionWorld();
  cA = (await w.create('ma')).id;
  const [row] = (
    await w.exec(`SELECT channel_account_id::text AS a FROM campaigns WHERE id = $1`, [cA])
  ).rows as { a: string }[];
  acc = row!.a;
  const rows: [string, string | null, string][] = [
    ['pending', null, 'NULL, NULL, NULL, NULL'],
    ['queued', null, 'now(), NULL, NULL, NULL'],
    ['sent', null, 'now(), now(), gen_random_uuid(), now()'],
    ['skipped', 'opted_out', 'NULL, now(), NULL, NULL'],
    ['failed', 'not_connected', 'now(), now(), NULL, NULL'],
  ];
  for (const [i, [status, reason, times]] of rows.entries()) {
    const [customer, conversation] = [uuidv7(), uuidv7()];
    await w.exec(
      `INSERT INTO customers (id, tenant_id, source, full_name)
       VALUES ($1, $2, 'manual', $3)`,
      [customer, w.tenant, `Khach nhan ${i}`],
    );
    await w.exec(
      `INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx)
       VALUES ($1, $2, $3, 'phone', $4, decode(md5($5) || md5($4), 'hex'))`,
      [uuidv7(), w.tenant, customer, `+8491234${i}123`, `bidx-${customer}`],
    );
    await w.exec(
      `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
         thread_type, thread_id, status, status_at, last_message_at)
       VALUES ($1, $2, $3, $4, $5, 'user', $6, 'open', now(), now())`,
      [conversation, w.tenant, w.A, acc, customer, `thr-${uuidv7()}`],
    );
    await w.exec(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, status, reason_code, queued_at, decided_at, message_id, message_sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${times})`,
      [uuidv7(), w.tenant, cA, acc, customer, conversation, status, reason],
    );
  }
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const get = (key: Key, url: string) => w.call(key, 'GET', url);
const page = async (key: Key, url: string) => {
  const r = await get(key, url);
  expect(r.status, r.text).toBe(200);
  return json(r.text) as unknown as Page;
};

describe('GET /campaigns/:id/recipients (S6-08d)', () => {
  it('shows names, masked phones and conversations to the owner', async () => {
    const p = await page('owner', `/campaigns/${cA}/recipients`);
    expect(p.items).toHaveLength(5);
    expect(p.nextCursor).toBeNull();
    expect(new Set(p.items.map((i) => i.status))).toEqual(
      new Set(['pending', 'queued', 'sent', 'failed', 'skipped']),
    );
    for (const item of p.items) {
      expect(item.name).toMatch(/^Khach nhan \d$/);
      expect(item.phone).toMatch(/^09xx xxx 123$/);
      expect(item.conversationId).toEqual(expect.any(String));
      expect(item.shortId).toBe((item.customerId as string).slice(0, 4));
      expect(item.enrollmentId).toBeNull();
      expect(item.stepNo).toBe(1);
      expect(item.dueAt).toBeNull();
      expect(item.repliedAt).toBeNull();
    }
    expect(JSON.stringify(p)).not.toContain('+849');
    const skipped = p.items.find((i) => i.status === 'skipped')!;
    expect(skipped.reasonCode).toBe('opted_out');
    expect(skipped.decidedAt).toEqual(expect.any(String));
  });

  it('hides names, phones and conversations outside customer.view and chat.view', async () => {
    const p = await page('mc', `/campaigns/${cA}/recipients`);
    expect(p.items).toHaveLength(5);
    for (const item of p.items) {
      expect(item.name).toBeNull();
      expect(item.phone).toBeNull();
      expect(item.conversationId).toBeNull();
      expect(item.shortId).toHaveLength(4);
    }
  });

  it('filters by status and reason and pages by cursor', async () => {
    const p = await page('owner', `/campaigns/${cA}/recipients?status=skipped&reason=opted_out`);
    expect(p.items.map((i) => i.reasonCode)).toEqual(['opted_out']);
    expect((await page('owner', `/campaigns/${cA}/recipients?reason=nope`)).items).toEqual([]);
    const first = await page('owner', `/campaigns/${cA}/recipients?limit=2`);
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await page(
      'owner',
      `/campaigns/${cA}/recipients?limit=3&cursor=${first.nextCursor}`,
    );
    expect(second.items).toHaveLength(3);
    expect(new Set([...first.items, ...second.items].map((i) => i.id)).size).toBe(5);
  });

  it('refuses a bad query, a missing grant, another scope and another tenant', async () => {
    expect(codeOf(await get('owner', `/campaigns/${cA}/recipients?reason=Opted-Out`))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await get('owner', `/campaigns/${cA}/recipients?status=done`))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await get('owner', `/campaigns/${cA}/recipients?cursor=zz`))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await get('owner', `/campaigns/${cA}/recipients?x=1`))).toBe('400 BAD_REQUEST');
    expect(codeOf(await get('sa', `/campaigns/${cA}/recipients`))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await get('sa', `/campaigns/${cA}/history`))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await get('mb', `/campaigns/${cA}/recipients`))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('mb', `/campaigns/${cA}/history`))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('owner', `/campaigns/${uuidv7()}/recipients`))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('owner', '/campaigns/not-a-uuid/recipients'))).toBe('404 NOT_FOUND');
    const foreign = await w.create('foreign');
    expect(codeOf(await get('owner', `/campaigns/${foreign.id}/recipients`))).toBe('404 NOT_FOUND');
    expect(codeOf(await get('owner', `/campaigns/${foreign.id}/history`))).toBe('404 NOT_FOUND');
  });
});

describe('GET /campaigns/:id/replies', () => {
  let campaign: string;
  const messageIds: string[] = [];
  const conversations: string[] = [];
  const AT = [`${DAY0}T03:00:00.000001Z`, `${DAY0}T04:00:00.000002Z`];

  beforeAll(async () => {
    campaign = (await w.create('ma')).id;
    for (const [i, repliedAt] of AT.entries()) {
      const [customer, conversation, message] = [uuidv7(), uuidv7(), uuidv7()];
      conversations.push(conversation);
      messageIds.push(message);
      await w.exec(
        `INSERT INTO customers (id, tenant_id, source, full_name) VALUES ($1, $2, 'manual', $3)`,
        [customer, w.tenant, `Khach tra loi ${i}`],
      );
      await w.exec(
        `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
           thread_type, thread_id, status, status_at, last_message_at)
         VALUES ($1, $2, $3, $4, $5, 'user', $6, 'open', now(), now())`,
        [conversation, w.tenant, w.A, acc, customer, `thr-${uuidv7()}`],
      );
      await w.exec(
        `INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
           direction, origin, msg_type, content_kind, text, zalo_msg_id, received_at)
         VALUES ($1, $2, $3::timestamptz, $4, $5, 'inbound', 'customer', 'webchat', 'text',
           $6, $7, $3::timestamptz)`,
        [message, w.tenant, repliedAt, conversation, acc, `Goi em 0912345123 ${i}`, uuidv7()],
      );
      await w.exec(
        `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
           customer_id, conversation_id, status, queued_at, decided_at, message_id,
           message_sent_at, replied_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'sent', now(), now(), gen_random_uuid(),
           $7::timestamptz - interval '1 hour', $7::timestamptz)`,
        [uuidv7(), w.tenant, campaign, acc, customer, conversation, repliedAt],
      );
    }
  }, 60_000);

  const url = (query = '') => `/campaigns/${campaign}/replies${query}`;

  it('lists newest reply first with the replying message and masked phones', async () => {
    const p = await page('owner', url());
    expect(p.items.map((i) => i.messageId)).toEqual([messageIds[1], messageIds[0]]);
    expect(p.items.map((i) => i.conversationId)).toEqual([conversations[1], conversations[0]]);
    expect(p.items[0]!.name).toBe('Khach tra loi 1');
    expect(p.items[0]!.contentKind).toBe('text');
    expect(p.items[0]!.text).toContain('Goi em');
    expect(JSON.stringify(p)).not.toContain('0912345123');
  });

  it('pages by cursor without skipping or repeating', async () => {
    const first = await page('owner', url('?limit=1'));
    const second = await page('owner', url(`?limit=1&cursor=${first.nextCursor}`));
    expect([...first.items, ...second.items].map((i) => i.messageId)).toEqual([
      messageIds[1],
      messageIds[0],
    ]);
    expect(second.nextCursor).toBeNull();
  });

  it('keeps no content of a recalled reply', async () => {
    await w.exec(`UPDATE messages SET recalled_at = now() WHERE id = $1`, [messageIds[0]]);
    const item = (await page('owner', url())).items[1]!;
    expect([item.messageId, item.recalled, item.text]).toEqual([messageIds[0], true, null]);
  });

  it('gives no content or link outside chat.view', async () => {
    const p = await page('mc', url());
    expect(p.items).toHaveLength(2);
    for (const item of p.items)
      expect([item.name, item.conversationId, item.messageId, item.text]).toEqual([
        null,
        null,
        null,
        null,
      ]);
  });

  it('refuses a bad query, a missing grant, another scope and another tenant', async () => {
    expect(codeOf(await get('owner', url('?x=1')))).toBe('400 BAD_REQUEST');
    expect(codeOf(await get('owner', url('?cursor=zz')))).toBe('400 BAD_REQUEST');
    expect(codeOf(await get('sa', url()))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await get('mb', url()))).toBe('404 NOT_FOUND');
    const foreign = await w.create('foreign');
    expect(codeOf(await get('owner', `/campaigns/${foreign.id}/replies`))).toBe('404 NOT_FOUND');
  });
});

describe('recipient enrollment and step reads (S7-06f)', () => {
  let parent: string;
  let otherParent: string;
  let enrollment: string;
  let secondEnrollment: string;
  let otherEnrollment: string;
  let foreignEnrollment: string;
  let customer: string;
  let conversation: string;
  const ids: Record<string, string> = {};
  const DUE = '2026-11-01T02:00:00.000Z';
  const REPLIED = '2026-11-01T04:00:00.000Z';
  const PHONE = '+84912345123';
  const PRIVATE = 'PRIVATE-RECIPIENT-S706f';

  beforeAll(async () => {
    [
      parent,
      otherParent,
      enrollment,
      secondEnrollment,
      otherEnrollment,
      foreignEnrollment,
      customer,
      conversation,
    ] = Array.from({ length: 8 }, () => uuidv7()) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    for (const id of [parent, otherParent])
      await w.exec(
        `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name,
           segment_id, template, trigger, steps, ends_at, created_by)
         VALUES ($1, $2, $3, $4, 'drip', 'Recipient steps', $5, NULL,
           '{"type":"new_customer","delayMinutes":60}'::jsonb, $6::jsonb,
           now() + interval '30 days', $7)`,
        [
          id,
          w.tenant,
          w.A,
          acc,
          w.segA,
          JSON.stringify(
            Array.from({ length: 5 }, (_, i) => ({
              delayDays: i,
              template: `Chào {ten_khach} ${PRIVATE}`,
            })),
          ),
          w.actors.ma.userId,
        ],
      );
    await w.exec(
      `INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES ($1, $2, 'manual', $3)`,
      [customer, w.tenant, `Call ${PHONE}`],
    );
    await w.exec(
      `INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx)
      VALUES ($1, $2, $3, 'phone', $4, decode(md5($5) || md5($4), 'hex'))`,
      [uuidv7(), w.tenant, customer, PHONE, `bidx-${customer}`],
    );
    await w.exec(
      `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES ($1, $2, $3, $4, $5, 'user', $6, 'open', now(), now())`,
      [conversation, w.tenant, w.A, acc, customer, `thr-${uuidv7()}`],
    );
    for (const [id, campaign, source, trigger] of [
      [enrollment, parent, 'customer', 'new_customer'],
      [secondEnrollment, parent, 'birthday:2026', 'birthday'],
      [otherEnrollment, otherParent, 'customer', 'new_customer'],
    ])
      await w.exec(
        `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id,
          source_key, trigger_type, anchor_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)`,
        [id, w.tenant, campaign, customer, source, trigger, DUE],
      );
    const add = async (
      key: string,
      campaign: string,
      e: string,
      step: number,
      status: string,
      reason: string | null,
    ) => {
      const id = uuidv7();
      ids[key] = id;
      await w.exec(
        `INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
          channel_account_id, customer_id, conversation_id, enrollment_id, step_no, due_at,
          status, reason_code, queued_at, decided_at, message_id, message_sent_at, replied_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10, $11,
          CASE WHEN $10::text = 'sent' THEN $9::timestamptz END,
          CASE WHEN $10::text IN ('skipped','failed','sent') THEN $9::timestamptz END,
          CASE WHEN $10::text = 'sent' THEN $12::uuid END,
          CASE WHEN $10::text = 'sent' THEN $9::timestamptz END,
          CASE WHEN $10::text = 'sent' THEN $13::timestamptz END)`,
        [
          id,
          w.tenant,
          campaign,
          acc,
          customer,
          conversation,
          e,
          step,
          DUE,
          status,
          reason,
          uuidv7(),
          REPLIED,
        ],
      );
    };
    await add('first', parent, enrollment, 1, 'pending', null);
    await add('second', parent, enrollment, 2, 'skipped', 'opted_out');
    await add('fifth', parent, enrollment, 5, 'sent', null);
    await add('otherSecond', parent, secondEnrollment, 2, 'skipped', 'replied');
    await add('otherFifth', parent, secondEnrollment, 5, 'failed', 'opted_out');
    await add('differentParent', otherParent, otherEnrollment, 2, 'skipped', 'opted_out');
    const foreign = await w.create('foreign');
    await asOwnerTenant(w.otherTenant, async (client) => {
      const foreignCustomer = uuidv7();
      await client.query(
        `INSERT INTO customers (id, tenant_id, source)
        SELECT $1, $2, 'manual' FROM campaigns WHERE id = $3`,
        [foreignCustomer, w.otherTenant, foreign.id],
      );
      await client.query(
        `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id,
          customer_id, source_key, trigger_type, anchor_at)
        VALUES ($1, $2, $3, $4, 'customer', 'new_customer', now())`,
        [foreignEnrollment, w.otherTenant, foreign.id, foreignCustomer],
      );
    });
  }, 60_000);

  const url = (query = '') => `/campaigns/${parent}/recipients${query ? `?${query}` : ''}`;
  const itemIds = (p: Page) => p.items.map((r) => r.id).sort();
  const snapshot = async () =>
    (
      await w.rows(sql`SELECT
    (SELECT count(*)::int FROM campaign_recipients) AS recipients,
    (SELECT md5(COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.id)::text, ''))
      FROM campaign_recipients r) AS recipient_digest,
    (SELECT count(*)::int FROM campaign_enrollments) AS enrollments,
    (SELECT md5(COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.id)::text, ''))
      FROM campaign_enrollments e) AS enrollment_digest,
    (SELECT count(*)::int FROM messages) AS messages,
    (SELECT count(*)::int FROM outbox_events) AS outbox,
    (SELECT count(*)::int FROM audit_logs) AS audits`)
    )[0]!;

  it('accepts step=2 over HTTP and returns only second steps', async () => {
    const p = await page('owner', url('step=2'));
    expect(itemIds(p)).toEqual([ids.second, ids.otherSecond].sort());
    expect(p.items.every((r) => r.stepNo === 2)).toBe(true);
  });

  it('filters steps 1 and 5 and keeps each enrollment distinct', async () => {
    expect(itemIds(await page('owner', url('step=1')))).toEqual([ids.first]);
    expect(itemIds(await page('owner', url('step=5')))).toEqual([ids.fifth, ids.otherFifth].sort());
    expect(itemIds(await page('owner', url(`enrollmentId=${enrollment}`)))).toEqual(
      [ids.first, ids.second, ids.fifth].sort(),
    );
    const sent = (await page('owner', url(`step=5&enrollmentId=${enrollment}`))).items[0]!;
    expect(sent.enrollmentId).toBe(enrollment);
    expect(sent.dueAt).toBe(DUE);
    expect(sent.repliedAt).toBe(REPLIED);
    expect(sent.status).toBe('sent');
    expect(sent.reasonCode).toBeNull();
    expect(sent.queuedAt).toBe(DUE);
    expect(sent.decidedAt).toBe(DUE);
    const pending = (await page('owner', url('step=1'))).items[0]!;
    expect(pending.enrollmentId).toBe(enrollment);
    expect(pending.dueAt).toBe(DUE);
    expect(pending.repliedAt).toBeNull();
    expect(pending.queuedAt).toBeNull();
    expect(pending.decidedAt).toBeNull();
  });

  it('ANDs status, reason, step and enrollment with the authorized campaign', async () => {
    const base = `step=2&enrollmentId=${enrollment}&status=skipped&reason=opted_out`;
    expect(itemIds(await page('owner', url(base)))).toEqual([ids.second]);
    expect(itemIds(await page('owner', url(base.replace('step=2', 'step=5'))))).toEqual([]);
    expect(
      itemIds(await page('owner', url(base.replace('status=skipped', 'status=failed')))),
    ).toEqual([]);
    expect(
      itemIds(await page('owner', url(base.replace('reason=opted_out', 'reason=replied')))),
    ).toEqual([]);
    expect(itemIds(await page('owner', url(base.replace(enrollment, secondEnrollment))))).toEqual(
      [],
    );
    for (const e of [otherEnrollment, foreignEnrollment, uuidv7()])
      expect(
        itemIds(
          await page('owner', url(`step=2&enrollmentId=${e}&status=skipped&reason=opted_out`)),
        ),
      ).toEqual([]);
    expect((await page('owner', `/campaigns/${cA}/recipients?step=2`)).items).toEqual([]);
    expect((await page('owner', `/campaigns/${cA}/recipients?step=1`)).items).toHaveLength(5);
  });

  it.each([
    'step=0',
    'step=6',
    'step=1.5',
    'step=no',
    'step=1&step=2',
    'enrollmentId=not-a-uuid',
    'step%5Bvalue%5D=2',
    'cursor=zz',
    `enrollmentId=${uuidv7()}&enrollmentId=${uuidv7()}`,
    ...[
      'importId',
      'importIds',
      'importBatchId',
      'phones',
      'zaloIds',
      'customerIds',
      'template',
    ].map((key) => `${key}=forbidden`),
  ])('rejects invalid or selector query %s', async (query) => {
    expect(codeOf(await get('owner', url(query)))).toBe('400 BAD_REQUEST');
  });

  it('keeps parent authorization ahead of a valid enrollment ID and malformed step', async () => {
    expect(codeOf(await get('sa', url(`enrollmentId=${enrollment}&step=0`)))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await get('mb', url(`enrollmentId=${enrollment}&step=0`)))).toBe('404 NOT_FOUND');
  });

  it('masks phone-like names even for the owner and emits only recipient metadata', async () => {
    const p = await page('owner', url('step=2'));
    for (const r of p.items) {
      expect(r.name === 'Call 09xx xxx 123').toBe(true);
      expect(r.phone === '09xx xxx 123').toBe(true);
      expect(r.conversationId).toBe(conversation);
      expect(Object.keys(r).sort()).toEqual(
        [
          'id',
          'customerId',
          'shortId',
          'name',
          'phone',
          'conversationId',
          'status',
          'reasonCode',
          'queuedAt',
          'decidedAt',
          'enrollmentId',
          'stepNo',
          'dueAt',
          'repliedAt',
        ].sort(),
      );
    }
    expect([PHONE, PRIVATE, 'birthday:2026'].some((s) => JSON.stringify(p).includes(s))).toBe(
      false,
    );
    for (const r of (await page('mc', url('step=2'))).items) {
      expect(r.name === null).toBe(true);
      expect(r.phone === null).toBe(true);
      expect(r.conversationId).toBeNull();
    }
  });

  it('independently scopes chat links and rechecks chat.view revoked after login', async () => {
    const role = uuidv7();
    await w.exec('DELETE FROM user_branch_roles WHERE user_id = $1', [w.actors.ma2.userId]);
    await w.exec('INSERT INTO roles (id, tenant_id, name) VALUES ($1, $2, $3)', [
      role,
      w.tenant,
      `Recipient ${role}`,
    ]);
    for (const [permission, scope] of [
      ['campaign.create', 'branch'],
      ['customer.view', 'all'],
      ['chat.view', 'assigned'],
    ])
      await w.exec(
        `INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
        VALUES ($1, $2, $3, $4)`,
        [w.tenant, role, permission, scope],
      );
    await w.exec(
      `INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
      VALUES ($1, $2, $3, $4, $5)`,
      [uuidv7(), w.tenant, w.actors.ma2.userId, role, w.A],
    );
    const outside = await page('ma2', url('step=2'));
    expect(outside.items.length).toBe(2);
    expect(outside.items.every((r) => r.conversationId === null && r.name !== null)).toBe(true);
    await w.exec(
      `INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      VALUES ($1, $2, $3, 'sale')`,
      [w.tenant, customer, w.actors.ma2.userId],
    );
    expect(
      (await page('ma2', url('step=2'))).items.every((r) => r.conversationId === conversation),
    ).toBe(true);
    await w.exec('DELETE FROM role_permissions WHERE role_id = $1 AND permission_key = $2', [
      role,
      'chat.view',
    ]);
    const revoked = await page('ma2', url('step=2'));
    expect(itemIds(revoked)).toEqual([ids.second, ids.otherSecond].sort());
    expect(revoked.items.every((r) => r.conversationId === null && r.status === 'skipped')).toBe(
      true,
    );
  });

  it.each(['missing', 'branch'] as const)(
    'hides recipient dueAt with %s customer scope while preserving owner visibility and result times',
    async (scope) => {
      if (scope === 'branch') {
        const role = uuidv7();
        await w.exec('DELETE FROM user_branch_roles WHERE user_id = $1', [w.actors.ma2.userId]);
        await w.exec('INSERT INTO roles (id, tenant_id, name) VALUES ($1, $2, $3)', [
          role,
          w.tenant,
          `Recipient times ${role}`,
        ]);
        for (const [permission, reach] of [
          ['campaign.create', 'all'],
          ['customer.view', 'branch'],
          ['customer.phone.full', 'all'],
        ])
          await w.exec(
            `INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
             VALUES ($1, $2, $3, $4)`,
            [w.tenant, role, permission, reach],
          );
        await w.exec(
          `INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [uuidv7(), w.tenant, w.actors.ma2.userId, role, w.B],
        );
      }
      const before = await snapshot();
      const owner = await page('owner', url());
      expect(owner.items.length).toBe(5);
      expect(owner.items.every((row) => row.dueAt === DUE)).toBe(true);
      const scoped = await page(scope === 'missing' ? 'mc' : 'ma2', url());
      expect(itemIds(scoped)).toEqual(itemIds(owner));
      expect(itemIds(scoped)).toContain(ids.otherSecond);
      expect(itemIds(scoped)).toContain(ids.otherFifth);
      expect(scoped.items.every((row) => row.dueAt === null)).toBe(true);
      expect(scoped.items.every((row) => row.name === null && row.phone === null)).toBe(true);
      expect(
        scoped.items.every((row) => {
          const original = owner.items.find((item) => item.id === row.id);
          return (
            original !== undefined &&
            row.status === original.status &&
            row.queuedAt === original.queuedAt &&
            row.decidedAt === original.decidedAt
          );
        }),
      ).toBe(true);
      expect(await snapshot()).toEqual(before);
    },
  );

  it('does not mutate identity, due/result data, row counts, outbox or audit on masked reads', async () => {
    const before = await snapshot();
    await page('owner', url('step=2'));
    await page('mc', url(`enrollmentId=${enrollment}`));
    await page('owner', url(`enrollmentId=${foreignEnrollment}`));
    expect(codeOf(await get('owner', url('step=0')))).toBe('400 BAD_REQUEST');
    expect(await snapshot()).toEqual(before);
  });
});

describe('recipientCounts (S6-08d)', () => {
  it('counts each status on detail and list', async () => {
    // The seeded sent row has no stored message (old row): it stays `sent`.
    const counts = { pending: 1, queued: 1, sent: 1, unknown: 0, failed: 1, skipped: 1 };
    const r = await get('owner', `/campaigns/${cA}`);
    expect(r.status, r.text).toBe(200);
    expect(json(r.text).recipientCounts).toEqual(counts);
    const list = json((await get('owner', '/campaigns?limit=50')).text) as unknown as Page;
    expect(list.items.find((i) => i.id === cA)?.recipientCounts).toEqual(counts);
    const fresh = await w.create('ma');
    expect(fresh.recipientCounts).toEqual({
      pending: 0,
      queued: 0,
      sent: 0,
      unknown: 0,
      failed: 0,
      skipped: 0,
    });
  });
});

describe('unknown send results (S35-02c)', () => {
  let campaign: string;
  const ids: Record<'sent' | 'unknown', string[]> = { sent: [], unknown: [] };
  const messages: string[] = [];
  const url = (query = '') => `/campaigns/${campaign}/recipients${query}`;
  const countsOf = async () => json((await get('owner', `/campaigns/${campaign}`)).text);

  beforeAll(async () => {
    campaign = (await w.create('ma')).id;
    for (const [i, result] of (
      ['unknown', 'sent', 'unknown', 'sent', 'unknown'] as const
    ).entries()) {
      const [customer, conversation, message, id] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
      const at = `${DAY0}T0${i}:00:00.000Z`;
      ids[result].push(id);
      if (result === 'unknown') messages.push(message);
      await w.exec(
        `INSERT INTO customers (id, tenant_id, source, full_name) VALUES ($1, $2, 'manual', $3)`,
        [customer, w.tenant, `Khach ket qua ${i}`],
      );
      await w.exec(
        `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
           thread_type, thread_id, status, status_at, last_message_at)
         VALUES ($1, $2, $3, $4, $5, 'user', $6, 'open', now(), now())`,
        [conversation, w.tenant, w.A, acc, customer, `thr-${uuidv7()}`],
      );
      await w.exec(
        `INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
           direction, origin, msg_type, content_kind, text, external_message_id, send_status,
           send_sdk_code, received_at)
         VALUES ($1, $2, $3::timestamptz, $4, $5, 'outbound', 'campaign', 'webchat', 'text',
           'Xin chao', $6, $7, $8, $3::timestamptz)`,
        [
          message,
          w.tenant,
          at,
          conversation,
          acc,
          uuidv7(),
          result,
          result === 'unknown' ? 216 : null,
        ],
      );
      await w.exec(
        `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
           customer_id, conversation_id, status, queued_at, decided_at, message_id,
           message_sent_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'sent', now(), now(), $7, $8::timestamptz)`,
        [id, w.tenant, campaign, acc, customer, conversation, message, at],
      );
    }
  }, 60_000);

  it('counts them apart from sent on detail and list', async () => {
    const counts = { pending: 0, queued: 0, sent: 2, unknown: 3, failed: 0, skipped: 0 };
    expect((await countsOf()).recipientCounts).toEqual(counts);
    const list = json((await get('owner', '/campaigns?limit=50')).text) as unknown as Page;
    expect(list.items.find((i) => i.id === campaign)?.recipientCounts).toEqual(counts);
  });

  it('shows and filters them as unknown, never as sent, without the Zalo code', async () => {
    const all = await page('owner', url());
    expect(all.items).toHaveLength(5);
    for (const status of ['sent', 'unknown'] as const) {
      const expected = [...ids[status]].sort();
      const shown = all.items.filter((i) => i.status === status).map((i) => i.id);
      expect(shown.sort()).toEqual(expected);
      const filtered = await page('owner', url(`?status=${status}`));
      expect(filtered.items.map((i) => i.id).sort()).toEqual(expected);
      expect(new Set(filtered.items.map((i) => i.status))).toEqual(new Set([status]));
    }
    expect((await page('owner', url('?status=failed'))).items).toEqual([]);
    expect(JSON.stringify(all)).not.toMatch(/sdk/i);
  });

  it('pages the unknown filter without skipping or repeating, twice the same', async () => {
    const walk = async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const p: Page = await page(
          'owner',
          url(`?status=unknown&limit=1${cursor === null ? '' : `&cursor=${cursor}`}`),
        );
        seen.push(...p.items.map((i) => i.id));
        cursor = p.nextCursor;
      } while (cursor !== null && seen.length < 10);
      return seen;
    };
    const first = await walk();
    expect([...first].sort()).toEqual([...ids.unknown].sort());
    expect(await walk()).toEqual(first);
  });

  it('refuses a missing grant, another scope and another tenant without any status', async () => {
    const query = '?status=unknown';
    const foreign = await w.create('foreign');
    for (const [response, code] of [
      [await get('sa', url(query)), '403 PERMISSION_DENIED'],
      [await get('mb', url(query)), '404 NOT_FOUND'],
      [await get('owner', `/campaigns/${foreign.id}/recipients${query}`), '404 NOT_FOUND'],
    ] as const) {
      expect(codeOf(response)).toBe(code);
      expect(response.text).not.toContain('"unknown"');
    }
  });

  it('moves a recipient back to sent when its message is confirmed later', async () => {
    await w.exec(`UPDATE messages SET send_status = 'sent', send_sdk_code = NULL WHERE id = $1`, [
      messages[0],
    ]);
    expect((await countsOf()).recipientCounts).toMatchObject({ sent: 3, unknown: 2 });
    const unknown = await page('owner', url('?status=unknown'));
    expect(unknown.items.map((i) => i.id)).not.toContain(ids.unknown[0]);
    const sent = await page('owner', url('?status=sent'));
    expect(sent.items.map((i) => i.id)).toContain(ids.unknown[0]);
  });
});

describe('GET /campaigns/:id/history (S6-08d)', () => {
  it('lists transitions in order without the rejection reason', async () => {
    const c = await w.create('ma');
    expect((await w.call('ma', 'POST', `/campaigns/${c.id}/submit`, { version: 1 })).status).toBe(
      200,
    );
    const rej = await w.call('owner', 'POST', `/campaigns/${c.id}/reject`, {
      version: 2,
      reason: 'Ly do bi mat 7781',
    });
    expect(rej.status, rej.text).toBe(200);
    const r = await get('mc', `/campaigns/${c.id}/history`);
    expect(r.status, r.text).toBe(200);
    expect(r.text).not.toContain('7781');
    const rows = (json(r.text) as { items: Record<string, unknown>[] }).items;
    expect(rows.map((h) => [h.fromStatus, h.toStatus])).toEqual([
      [null, 'draft'],
      ['draft', 'pending_approval'],
      ['pending_approval', 'rejected'],
    ]);
    for (const h of rows)
      expect(Object.keys(h).sort()).toEqual(
        ['actorUserId', 'createdAt', 'fromStatus', 'reasonCode', 'toStatus'].sort(),
      );
    expect(rows[0]!.actorUserId).toBe(w.actors.ma.userId);
    expect(codeOf(await get('sa', `/campaigns/${c.id}/history`))).toBe('403 PERMISSION_DENIED');
  });
});

describe('recipient and reply list names (S35-01d)', () => {
  let campaign: string;
  const rows: { recipient: string; customer: string; name: string }[] = [];

  beforeAll(async () => {
    campaign = (await w.create('ma')).id;
    for (const c of LIST_NAME_CASES) {
      const [customer, conversation, recipient] = [uuidv7(), uuidv7(), uuidv7()];
      rows.push({ recipient, customer, name: c.name });
      await w.exec(`INSERT INTO customers (id, tenant_id, source) VALUES ($1, $2, 'manual')`, [
        customer,
        w.tenant,
      ]);
      await w.exec(SET_LIST_NAME, [customer, ...c.values]);
      await w.exec(
        `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
           thread_type, thread_id, status, status_at, last_message_at)
         VALUES ($1, $2, $3, $4, $5, 'user', $6, 'open', now(), now())`,
        [conversation, w.tenant, w.A, acc, customer, `thr-${uuidv7()}`],
      );
      await w.exec(
        `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id,
           customer_id, conversation_id, status, queued_at, decided_at, message_id,
           message_sent_at, replied_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'sent', now(), now(), gen_random_uuid(), now(), now())`,
        [recipient, w.tenant, campaign, acc, customer, conversation],
      );
    }
  }, 60_000);

  const names = async (key: Key, path: 'recipients' | 'replies') => {
    const p = await page(key, `/campaigns/${campaign}/${path}`);
    return { body: JSON.stringify(p), byId: new Map(p.items.map((i) => [i.id, i.name])) };
  };

  it.each(['recipients', 'replies'] as const)(
    'shows alias, else code and name, else name on %s',
    async (path) => {
      const { byId } = await names('owner', path);
      expect(rows.map((r) => byId.get(r.recipient))).toEqual(rows.map((r) => r.name));
    },
  );

  it.each(['recipients', 'replies'] as const)(
    'gives no name, alias or code outside customer.view on %s',
    async (path) => {
      const { body, byId } = await names('mc', path);
      expect([...byId.values()]).toEqual(rows.map(() => null));
      expect(body).not.toMatch(HIDDEN_NAME_PARTS);
    },
  );

  it('scopes the name per row and drops it once customer.view is withdrawn', async () => {
    const role = uuidv7();
    await w.exec('DELETE FROM user_branch_roles WHERE user_id = $1', [w.actors.ma2.userId]);
    await w.exec('INSERT INTO roles (id, tenant_id, name) VALUES ($1, $2, $3)', [
      role,
      w.tenant,
      `Recipient names ${role}`,
    ]);
    for (const [permission, scope] of [
      ['campaign.create', 'all'],
      ['customer.view', 'assigned'],
    ])
      await w.exec(
        `INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
         VALUES ($1, $2, $3, $4)`,
        [w.tenant, role, permission, scope],
      );
    await w.exec(
      `INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [uuidv7(), w.tenant, w.actors.ma2.userId, role, w.A],
    );
    const mine = rows[1]!;
    await w.exec(
      `INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
       VALUES ($1, $2, $3, 'sale')`,
      [w.tenant, mine.customer, w.actors.ma2.userId],
    );
    for (const path of ['recipients', 'replies'] as const) {
      const { body, byId } = await names('ma2', path);
      expect(rows.map((r) => byId.get(r.recipient))).toEqual(
        rows.map((r) => (r === mine ? r.name : null)),
      );
      expect(body).not.toMatch(/Alias Bay|KH-ALIAS|KH-DISPLAY|KH-ONLY|Le Dung|KH-PHONE/);
    }
    await w.exec('DELETE FROM role_permissions WHERE role_id = $1 AND permission_key = $2', [
      role,
      'customer.view',
    ]);
    for (const path of ['recipients', 'replies'] as const) {
      const { body, byId } = await names('ma2', path);
      expect([...byId.values()]).toEqual(rows.map(() => null));
      expect(body).not.toMatch(HIDDEN_NAME_PARTS);
    }
  });
});
