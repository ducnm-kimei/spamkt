// S7-06g: behavioral HTTP REDs over the prepared e/f services, real Postgres/RLS and sessions.
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Reply } from '../support/http.js';
import { codeOf, json } from '../support/session-http.js';
import { type Key, transitionWorld } from './campaign-transitions.fixture.js';

type Route = 'preview' | 'enrollments';
type Page = { items: shared.CampaignEnrollmentReadDto[]; nextCursor: string | null };
type Fixture = { id: string; branch: string; account: string; segment: string; at: string };
type Customer = { id: string; conversation: string };
const DAY = 86_400_000;
const PHONE = '+84912345123';
const ANCHOR = '2026-11-01T02:00:00.000Z';
const ROW_KEYS = [
  'id',
  'customerId',
  'shortId',
  'name',
  'phone',
  'triggerType',
  'currentStep',
  'status',
  'stopReason',
  'anchorAt',
  'createdAt',
  'endedAt',
].sort();
const SELECTORS = [
  'phone',
  'phones',
  'zalo',
  'zaloId',
  'zaloIds',
  'uid',
  'uids',
  'customerIds',
  'recipients',
  'importId',
  'importIds',
  'importBatchId',
  'filter',
  'source_key',
];
const TRIGGERS = [
  { type: 'appointment_completed', serviceIds: null, delayMinutes: 60 },
  { type: 'birthday' },
  { type: 'new_customer', delayMinutes: 60 },
  { type: 'segment_entry' },
  { type: 'reactivation', inactiveDays: 60 },
];
const MODES = [
  ...TRIGGERS.slice(0, 3).map((trigger) => ({ kind: 'event', trigger })),
  ...TRIGGERS.slice(0, 4).map((trigger) => ({ kind: 'drip', trigger })),
  { kind: 'reactivation', trigger: TRIGGERS[4]! },
];
let w: Awaited<ReturnType<typeof transitionWorld>>;
let treatment: string;
let revocableRole: string;
let creatorRole: string;
let dayNo = 0;

async function grants(key: Key, entries: [string, string][]) {
  const role = uuid();
  await w.exec('INSERT INTO roles (id, tenant_id, name) VALUES ($1, $2, $3)', [
    role,
    w.tenant,
    `Continuous HTTP ${role}`,
  ]);
  for (const [permission, scope] of entries)
    await w.exec(
      'INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES ($1, $2, $3, $4)',
      [w.tenant, role, permission, scope],
    );
  await w.exec('DELETE FROM user_branch_roles WHERE user_id = $1', [w.actors[key].userId]);
  await w.exec(
    'INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id) VALUES ($1, $2, $3, $4, $5)',
    [uuid(), w.tenant, w.actors[key].userId, role, w.A],
  );
  return role;
}

beforeAll(async () => {
  w = await transitionWorld();
  await grants('ma2', [['campaign.approve', 'branch']]);
  await grants('o2', [['report.view', 'all']]);
  revocableRole = await grants('ma', [
    ['campaign.create', 'branch'],
    ['customer.view', 'branch'],
  ]);
  creatorRole = String(
    (await w.exec('SELECT role_id FROM user_branch_roles WHERE user_id = $1', [w.actors.mc.userId]))
      .rows[0]!.role_id,
  );
  treatment = uuid();
  await w.exec(
    'INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES ($1, $2, $3, 60)',
    [treatment, w.tenant, 'Continuous HTTP treatment'],
  );
  for (const branch of [w.A, w.B]) {
    await w.exec(
      'INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)',
      [w.tenant, branch, treatment],
    );
    await w.exec(
      'INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES ($1, $2, $3)',
      [w.tenant, branch, w.actors.sa.userId],
    );
  }
}, 60_000);
afterAll(async () => {
  await w?.close();
});

async function fixture(branch: 'A' | 'B' = 'A'): Promise<Fixture> {
  const day = new Date(Date.UTC(2005, 0, ++dayNo)).toISOString().slice(0, 10);
  const f = {
    id: uuid(),
    branch: w[branch],
    account: branch === 'A' ? w.accA : w.accB,
    segment: uuid(),
    at: `${day}T05:00:00Z`,
  };
  await w.exec(
    `INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, 1, $6)`,
    [
      f.segment,
      w.tenant,
      f.branch,
      `Continuous HTTP ${f.segment}`,
      JSON.stringify({ createdFrom: day, createdTo: day }),
      w.actors.owner.userId,
    ],
  );
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name,
       segment_id, trigger, steps, ends_at, created_by)
     VALUES ($1, $2, $3, $4, 'drip', 'Continuous HTTP campaign', $5,
       '{"type":"segment_entry"}'::jsonb, $6::jsonb, now() + interval '30 days', $7)`,
    [
      f.id,
      w.tenant,
      f.branch,
      f.account,
      f.segment,
      JSON.stringify([
        { delayDays: 0, template: 'Chào {ten_khach}' },
        { delayDays: 1, template: 'Hẹn gặp tại {co_so}' },
      ]),
      w.actors.ma.userId,
    ],
  );
  return f;
}

async function customer(f: Fixture): Promise<Customer> {
  const c = { id: uuid(), conversation: uuid() };
  await w.exec(
    `INSERT INTO customers (id, tenant_id, source, full_name, birth_date, created_at)
     VALUES ($1, $2, 'manual', $3, '1990-03-11', $4::timestamptz)`,
    [c.id, w.tenant, `Call ${PHONE}`, f.at],
  );
  await w.exec(
    `INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx)
     VALUES ($1, $2, $3::uuid, 'phone', $4::text, decode(md5(($3::uuid)::text) || md5($4::text), 'hex'))`,
    [uuid(), w.tenant, c.id, PHONE],
  );
  await thread(f, c);
  const appointment = uuid();
  await w.exec(
    `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
       starts_at, ends_at, blocked_until, status, source, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, now() - interval '100 days',
       now() - interval '100 days' + interval '1 hour', now() - interval '100 days' + interval '1 hour',
       'completed', 'staff', $7)`,
    [appointment, w.tenant, c.id, f.branch, treatment, w.actors.sa.userId, w.actors.owner.userId],
  );
  await w.exec(
    `INSERT INTO appointment_status_history (id, tenant_id, appointment_id, from_status,
       to_status, actor_kind, created_at)
     VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', now() - interval '90 days')`,
    [uuid(), w.tenant, appointment],
  );
  return c;
}

async function thread(f: Fixture, c: Customer, id = c.conversation) {
  await w.exec(
    `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
       thread_type, thread_id, status, status_at, last_message_at)
     VALUES ($1, $2, $3, $4, $5, 'user', $6, 'done', now() - interval '3 days', now() - interval '3 days')`,
    [id, w.tenant, f.branch, f.account, c.id, `continuous-http-${id}`],
  );
}

async function enrollment(
  f: Fixture,
  c: Customer,
  options: {
    status?: 'active' | 'completed' | 'stopped' | 'excluded';
    step?: number;
    reason?: string;
    year?: number;
  } = {},
) {
  const id = uuid();
  const status = options.status ?? 'active';
  await w.exec(
    `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id, source_key,
       trigger_type, anchor_at, status, stop_reason, current_step, ended_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10,
       CASE WHEN $8::text <> 'active' THEN $7::timestamptz + interval '1 day' END)`,
    [
      id,
      w.tenant,
      f.id,
      c.id,
      options.year === undefined ? 'customer' : `birthday:${options.year}`,
      options.year === undefined ? 'segment_entry' : 'birthday',
      ANCHOR,
      status,
      options.reason ?? (status === 'excluded' ? 'baseline' : null),
      options.step ?? 1,
    ],
  );
  return id;
}

const body = (f: Fixture) => ({
  branchId: f.branch,
  channelAccountId: f.account,
  segmentId: f.segment,
  kind: 'drip',
  trigger: { type: 'segment_entry' },
});
const preview = (key: Key, f: Fixture, extra: object = {}) =>
  w.call(key, 'POST', '/campaigns/eligibility-preview', { ...body(f), ...extra });
const list = (key: Key, f: Fixture, query = '') =>
  w.call(key, 'GET', `/campaigns/${f.id}/enrollments${query}`);
const invoke = (route: Route, key: Key, f: Fixture) =>
  route === 'preview' ? preview(key, f) : list(key, f);
function ok<T>(reply: Reply): T {
  expect(codeOf(reply)).toBe('200');
  expect(reply.headers['cache-control']).toBe('no-store');
  return JSON.parse(reply.text) as T;
}
function shape(reply: Reply) {
  expect(codeOf(reply)).toBe('404 NOT_FOUND');
  const raw = json(reply.text);
  expect(
    ['items', 'total', 'afterExclusions', 'sample', 'customerId'].filter((key) =>
      Object.hasOwn(raw, key),
    ).length,
  ).toBe(0);
  expect([PHONE, '912345123'].filter((value) => reply.text.includes(value)).length).toBe(0);
  const p = shared.problemSchema.parse(raw);
  return { type: p.type, title: p.title, status: p.status, code: p.code, detail: p.detail };
}
async function snapshot() {
  const rows = [];
  for (const table of [
    'campaigns',
    'segments',
    'campaign_enrollments',
    'campaign_recipients',
    'campaign_status_history',
    'customers',
    'conversations',
    'appointments',
    'appointment_status_history',
    'messages',
    'audit_logs',
    'outbox_events',
    'notifications',
  ])
    rows.push({
      table,
      ...(
        await w.rows(sql`SELECT count(*)::int AS n,
    md5(coalesce(string_agg(to_jsonb(r)::text, '' ORDER BY to_jsonb(r)::text), '')) AS digest
    FROM ${sql.raw(table)} r`)
      )[0]!,
    });
  return rows;
}

describe('S7-06g continuous read HTTP authorization', () => {
  it.each(['preview', 'enrollments'] as const)(
    '%s has a nonempty in-scope positive control',
    async (route) => {
      const f = await fixture();
      const c = await customer(f);
      const id = await enrollment(f, c);
      const reply = await invoke(route, 'ma', f);
      if (route === 'preview') {
        const p = ok<shared.CampaignEligibilityPreviewDto>(reply);
        expect(shared.campaignEligibilityPreviewDtoSchema.safeParse(p).success).toBe(true);
        expect([p.total, p.afterExclusions]).toEqual([1, 1]);
        expect(p.sample?.map((row) => row.id)).toEqual([c.id]);
      } else {
        const p = ok<Page>(reply);
        expect(p.items.map((row) => row.id)).toEqual([id]);
        expect(Object.keys(p.items[0]!).sort()).toEqual(ROW_KEYS);
        expect(p.items[0]!.customerId).toBe(c.id);
        expect(p.items[0]!.currentStep).toBe(1);
        expect(p.nextCursor).toBeNull();
      }
    },
  );

  it.each(['preview', 'enrollments'] as const)(
    '%s denies Sale and a report-only actor',
    async (route) => {
      const f = await fixture();
      await enrollment(f, await customer(f));
      for (const key of ['sa', 'o2'] as const)
        expect(codeOf(await invoke(route, key, f))).toBe('403 PERMISSION_DENIED');
    },
  );

  it.each(['preview', 'enrollments'] as const)(
    '%s hides other branches and foreign IDs like absent resources',
    async (route) => {
      const f = await fixture();
      await enrollment(f, await customer(f));
      const foreign = await w.create('foreign');
      const foreignTarget = {
        ...f,
        id: foreign.id,
        branch: String(foreign.branchId),
        account: String(foreign.channelAccountId),
        segment: String(foreign.segmentId),
      };
      for (const [key, target] of [
        ['mb', f],
        ['foreign', f],
        ['owner', foreignTarget],
      ] as const) {
        const absent = { ...target, id: uuid(), account: uuid(), segment: uuid() };
        expect(shape(await invoke(route, key, target))).toEqual(
          shape(await invoke(route, key, absent)),
        );
      }
      if (route === 'preview') {
        const other = await fixture('B');
        const missing = shape(await preview('owner', f, { segmentId: uuid() }));
        for (const segmentId of [other.segment, foreignTarget.segment])
          expect(shape(await preview('owner', f, { segmentId }))).toEqual(missing);
      }
    },
  );

  it.each(['preview', 'enrollments'] as const)(
    '%s rechecks a revoked grant and a planless actor',
    async (route) => {
      const f = await fixture();
      await enrollment(f, await customer(f));
      ok(await invoke(route, 'ma', f));
      await w.exec('DELETE FROM role_permissions WHERE role_id = $1 AND permission_key = $2', [
        revocableRole,
        'campaign.create',
      ]);
      try {
        // Keep the authenticated session and any warmed guard cache; the real service must re-read.
        expect(codeOf(await invoke(route, 'ma', f))).toBe('403 PERMISSION_DENIED');
      } finally {
        await w.exec(
          `INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
         VALUES ($1, $2, 'campaign.create', 'branch')`,
          [w.tenant, revocableRole],
        );
      }
      const planless = { ...f, id: await w.planlessCampaign() };
      expect(codeOf(await invoke(route, 'noPlan', planless))).toBe('403 CAMPAIGN_DISABLED');
    },
  );

  it('allows creators to preview and creators or approvers to read enrollments', async () => {
    const f = await fixture();
    const id = await enrollment(f, await customer(f));
    for (const mode of [
      { kind: 'reactivation', trigger: { type: 'reactivation' } },
      { kind: 'drip', trigger: { type: 'segment_entry' } },
    ]) {
      expect(ok<shared.CampaignEligibilityPreviewDto>(await preview('ma', f, mode)).total).toBe(1);
      expect(codeOf(await preview('ma2', f, mode))).toBe('403 PERMISSION_DENIED');
    }
    for (const key of ['mc', 'ma2'] as const)
      expect(ok<Page>(await list(key, f)).items.map((row) => row.id)).toEqual([id]);
  });
});

describe('S7-06g continuous read data and privacy', () => {
  it('returns reconciled zeros for empty fixtures and allows null/omitted reactivation segments', async () => {
    const f = await fixture();
    const p = ok<shared.CampaignEligibilityPreviewDto>(await preview('owner', f));
    expect(p).toEqual({
      total: 0,
      afterExclusions: 0,
      sample: [],
      exclusions: [
        'no_thread',
        'opted_out',
        'open_conversation',
        'recent_contact',
        'frequency_cap',
      ].map((reason) => ({ reason, count: 0 })),
    });
    expect(ok<Page>(await list('owner', f))).toEqual({ items: [], nextCursor: null });
    for (const segmentId of [undefined, null]) {
      const reply = await preview('owner', f, {
        kind: 'reactivation',
        trigger: { type: 'reactivation' },
        segmentId,
      });
      expect(shared.campaignEligibilityPreviewDtoSchema.safeParse(ok(reply)).success).toBe(true);
    }
  });

  it('deduplicates thread candidates, hides baselines, preserves multiple enrollments and ANDs filters', async () => {
    const f = await fixture();
    const c = await customer(f);
    await thread(f, c, uuid());
    const active = await enrollment(f, c);
    const completed = await enrollment(f, c, { year: 2025, step: 2, status: 'completed' });
    const stopped = await enrollment(f, c, {
      year: 2026,
      step: 2,
      status: 'stopped',
      reason: 'replied',
    });
    await enrollment(f, c, { year: 2024, status: 'excluded' });
    await enrollment(await fixture(), c);
    const p = ok<shared.CampaignEligibilityPreviewDto>(await preview('owner', f));
    expect([p.total, p.afterExclusions]).toEqual([1, 1]);
    expect(p.sample?.map((row) => row.id)).toEqual([c.id]);
    const page = ok<Page>(await list('owner', f));
    expect(page.items.map((row) => row.id).sort()).toEqual([active, completed, stopped].sort());
    expect(
      page.items.filter((row) => row.status === 'stopped').map((row) => row.stopReason),
    ).toEqual(['replied']);
    expect(
      ok<Page>(await list('owner', f, '?currentStep=2&status=stopped&reason=replied')).items.map(
        (row) => row.id,
      ),
    ).toEqual([stopped]);
    expect(
      ok<Page>(await list('owner', f, '?currentStep=1&status=stopped&reason=replied')).items,
    ).toEqual([]);
    expect(ok<Page>(await list('owner', f, '?currentStep=5')).items).toEqual([]);
    expect(page.items.every((row) => Object.keys(row).sort().join() === ROW_KEYS.join())).toBe(
      true,
    );
  });

  it('uses default 30, bounded limits and cursor pagination without duplicate enrollment rows', async () => {
    const f = await fixture();
    const c = await customer(f);
    const ids = [];
    for (let i = 0; i < 31; i++) ids.push(await enrollment(f, c, { year: 2000 + i }));
    const first = ok<Page>(await list('owner', f));
    expect(first.items.length).toBe(30);
    expect(typeof first.nextCursor).toBe('string');
    const second = ok<Page>(
      await list('owner', f, `?cursor=${encodeURIComponent(first.nextCursor!)}`),
    );
    expect(second.items.length).toBe(1);
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((row) => row.id).sort()).toEqual(ids.sort());
    expect(ok<Page>(await list('owner', f, '?limit=1')).items.length).toBe(1);
    expect(ok<Page>(await list('owner', f, '?limit=50')).items.length).toBe(31);
  }, 30_000);

  it('scopes samples and enrollment PII independently, masks full-phone holders, and rechecks chat links', async () => {
    const f = await fixture();
    const mine = await customer(f);
    const outside = await customer(f);
    const mineId = await enrollment(f, mine, { year: 2026 });
    const outsideId = await enrollment(f, outside);
    expect(ok<shared.CampaignEligibilityPreviewDto>(await preview('mc', f)).sample).toBeNull();
    for (const row of ok<Page>(await list('mc', f)).items)
      expect([row.name, row.phone, row.anchorAt]).toEqual([null, null, null]);
    for (const [permission, scope] of [
      ['customer.view', 'assigned'],
      ['customer.phone.full', 'all'],
      ['chat.view', 'all'],
    ])
      await w.exec(
        'INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES ($1, $2, $3, $4)',
        [w.tenant, creatorRole, permission, scope],
      );
    await w.exec(
      'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
      [w.tenant, mine.id, w.actors.mc.userId, 'sale'],
    );
    await w.exec(
      `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id,
         conversation_id, enrollment_id, step_no, due_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, now(), 'pending')`,
      [uuid(), w.tenant, f.id, f.account, mine.id, mine.conversation, mineId],
    );
    try {
      expect(ok<shared.CampaignEligibilityPreviewDto>(await preview('mc', f)).sample).toEqual([
        {
          id: mine.id,
          name: 'Call 09xx xxx 123',
          greetingName: 'Quý khách',
          phone: '09xx xxx 123',
        },
      ]);
      const page = ok<Page>(await list('mc', f));
      expect(page.items.find((row) => row.id === mineId)).toMatchObject({
        name: 'Call 09xx xxx 123',
        phone: '09xx xxx 123',
        anchorAt: ANCHOR,
      });
      expect(page.items.find((row) => row.id === outsideId)).toMatchObject({
        name: null,
        phone: null,
        anchorAt: null,
      });
      for (const reply of [
        await preview('owner', f),
        await list('owner', f),
        await list('mc', f),
      ]) {
        ok(reply);
        expect(
          [PHONE, '912345123', '1990-03-11'].filter((value) => reply.text.includes(value)).length,
        ).toBe(0);
      }
      const recipientUrl = `/campaigns/${f.id}/recipients?step=1&enrollmentId=${mineId}`;
      const linked = ok<{ items: { conversationId: string | null }[] }>(
        await w.call('mc', 'GET', recipientUrl),
      );
      expect(linked.items.map((row) => row.conversationId)).toEqual([mine.conversation]);
      await w.exec(
        "DELETE FROM role_permissions WHERE role_id = $1 AND permission_key IN ('chat.view', 'chat.queue', 'customer.view')",
        [creatorRole],
      );
      const unlinked = ok<{ items: { conversationId: string | null }[] }>(
        await w.call('mc', 'GET', recipientUrl),
      );
      expect(unlinked.items.map((row) => row.conversationId)).toEqual([null]);
      expect(ok<shared.CampaignEligibilityPreviewDto>(await preview('mc', f)).sample).toBeNull();
      expect(
        ok<Page>(await list('mc', f)).items.every(
          (row) => row.name === null && row.phone === null && row.anchorAt === null,
        ),
      ).toBe(true);
    } finally {
      await w.exec(
        "DELETE FROM role_permissions WHERE role_id = $1 AND permission_key <> 'campaign.create'",
        [creatorRole],
      );
    }
  });

  it('leaves stored sources, baselines, enrollments, recipients, jobs and audits unchanged', async () => {
    const f = await fixture();
    await enrollment(f, await customer(f));
    const before = await snapshot();
    const enabled = [...shared.ENABLED_CONTINUOUS_TRIGGERS];
    for (const key of ['owner', 'mc', 'ma2', 'sa', 'mb', 'foreign', 'noPlan'] as const) {
      await preview(key, f);
      await list(key, f);
    }
    expect(await snapshot()).toEqual(before);
    expect(shared.ENABLED_CONTINUOUS_TRIGGERS).toEqual(enabled);
  });
});

describe('S7-06g strict HTTP inputs and producer activation gates', () => {
  it.each(SELECTORS)(
    'rejects caller selector %s at the root, trigger and every step',
    async (key) => {
      const f = await fixture();
      const value = [uuid()];
      for (const mode of MODES) {
        const steps = Array.from({ length: mode.kind === 'drip' ? 2 : 1 }, (_, i) => ({
          delayDays: i,
          template: 'Chào {ten_khach}',
        }));
        const config = { ...mode, steps, endsAt: new Date(Date.now() + 30 * DAY).toISOString() };
        for (const invalid of [
          { ...config, [key]: value },
          { ...config, trigger: { ...mode.trigger, [key]: value } },
          ...steps.map((_, index) => ({
            ...config,
            steps: steps.map((step, i) => (i === index ? { ...step, [key]: value } : step)),
          })),
        ]) {
          expect(
            codeOf(
              await w.call('owner', 'POST', '/campaigns', {
                ...body(f),
                name: 'Reject selector',
                ...invalid,
              }),
            ),
          ).toBe('400 BAD_REQUEST');
        }
      }
      for (const invalid of [
        { [key]: value },
        ...TRIGGERS.map((trigger) => ({ trigger: { ...trigger, [key]: value } })),
        {
          steps: [
            { delayDays: 0, template: 'Hello', [key]: value },
            { delayDays: 1, template: 'Hello' },
          ],
        },
        {
          steps: [
            { delayDays: 0, template: 'Hello' },
            { delayDays: 1, template: 'Hello', [key]: value },
          ],
        },
      ])
        expect(
          codeOf(await w.call('owner', 'PATCH', `/campaigns/${f.id}`, { version: 1, ...invalid })),
        ).toBe('400 BAD_REQUEST');
      for (const mode of [
        { kind: 'drip', trigger: { type: 'segment_entry' } },
        { kind: 'reactivation', trigger: { type: 'reactivation' } },
      ])
        for (const invalid of [{ [key]: value }, { trigger: { ...mode.trigger, [key]: value } }])
          expect(codeOf(await preview('owner', f, { ...mode, ...invalid }))).toBe(
            '400 BAD_REQUEST',
          );
      expect(codeOf(await list('owner', f, `?${key}=${uuid()}`))).toBe('400 BAD_REQUEST');
    },
    30_000,
  );

  it('keeps builder semantic codes for invalid triggers, steps and preview segment identities', async () => {
    const f = await fixture();
    for (const trigger of [
      undefined,
      null,
      {},
      { type: 'birthday' },
      { type: 'reactivation', inactiveDays: 29 },
    ])
      expect(codeOf(await preview('owner', f, { kind: 'reactivation', trigger }))).toBe(
        '400 TRIGGER_INVALID',
      );
    for (const segmentId of [undefined, null, 'bad-id'])
      expect(codeOf(await preview('owner', f, { segmentId }))).toBe('400 TRIGGER_INVALID');
    for (const steps of [
      [],
      [{ delayDays: 0, template: 'Hello' }],
      [
        { delayDays: 0, template: 'Hello' },
        { delayDays: 61, template: 'Hello' },
      ],
    ]) {
      expect(
        codeOf(
          await w.call('owner', 'POST', '/campaigns', {
            ...body(f),
            name: 'Malformed steps',
            steps,
            endsAt: new Date(Date.now() + 30 * DAY).toISOString(),
          }),
        ),
      ).toBe('422 STEPS_INVALID');
      expect(
        codeOf(await w.call('owner', 'PATCH', `/campaigns/${f.id}`, { version: 1, steps })),
      ).toBe('422 STEPS_INVALID');
    }
  });

  it.each([
    'currentStep=0',
    'currentStep=6',
    'currentStep=1.5',
    'currentStep=bad',
    'currentStep=1&currentStep=2',
    'currentStep[value]=2',
    'status=excluded',
    'status=pending',
    'reason=baseline',
    'reason=unknown',
    'limit=0',
    'limit=51',
    'limit=1.5',
    'cursor=zz',
    `cursor=${'x'.repeat(201)}`,
    'step=1',
    `enrollmentId=${uuid()}`,
    `cursor=${Buffer.from(`2026-02-31T02:00:00.123456Z|01900000-0000-7000-8000-000000000001`).toString('base64url')}`,
  ])('rejects malformed or undocumented enrollment query %#', async (query) => {
    expect(codeOf(await list('owner', await fixture(), `?${query}`))).toBe('400 BAD_REQUEST');
  });

  it.each(['expired', 'missing'] as const)(
    'rejects %s end dates at continuous draft submission without writes',
    async (endDate) => {
      const f = await fixture();
      const endsAt = endDate === 'expired' ? new Date(Date.now() - 60_000).toISOString() : null;
      await w.exec(`UPDATE campaigns SET ends_at = $2::timestamptz WHERE id = $1`, [f.id, endsAt]);
      const before = await snapshot();
      const reply = await w.call('owner', 'POST', `/campaigns/${f.id}/submit`, { version: 1 });
      expect(codeOf(reply), reply.text).toBe('422 END_DATE_INVALID');
      expect(await snapshot()).toEqual(before);
    },
  );

  it('opens enabled create/edit/submit/approve/schedule/resume after successful reads', async () => {
    const f = await fixture();
    await enrollment(f, await customer(f));
    ok(await preview('owner', f));
    ok(await list('owner', f));
    const enabled = [...shared.ENABLED_CONTINUOUS_TRIGGERS];
    for (const mode of MODES) {
      const before = await snapshot();
      const reply = await w.call('owner', 'POST', '/campaigns', {
        ...body(f),
        name: 'Continuous producer rollout',
        ...mode,
        steps: Array.from({ length: mode.kind === 'drip' ? 2 : 1 }, (_, delayDays) => ({
          delayDays,
          template: 'Hello',
        })),
        endsAt: new Date(Date.now() + 30 * DAY).toISOString(),
      });
      if (shared.isCampaignTriggerAvailable(mode.trigger.type)) {
        expect(codeOf(reply)).toBe('201');
        expect(json(reply.text)).toMatchObject({
          kind: mode.kind,
          trigger: mode.trigger,
          status: 'draft',
        });
      } else {
        expect(codeOf(reply)).toBe('422 CAMPAIGN_KIND_UNAVAILABLE');
        expect(await snapshot()).toEqual(before);
      }
    }
    for (const [state, action] of [
      ['draft', 'submit'],
      ['pending_approval', 'approve'],
      ['draft', 'schedule'],
      ['paused', 'resume'],
    ]) {
      const target = await fixture();
      await w.force(target.id, state!);
      const reply = await w.call('owner', 'POST', `/campaigns/${target.id}/${action}`, {
        version: 1,
      });
      expect(codeOf(reply)).toBe('200');
      expect(json(reply.text)).toMatchObject({
        status: action === 'submit' ? 'pending_approval' : 'running',
        version: 2,
      });
    }
    await w.force(f.id, 'running');
    const edit = await w.call('owner', 'PATCH', `/campaigns/${f.id}`, {
      version: 1,
      steps: [
        { delayDays: 0, template: 'Changed' },
        { delayDays: 1, template: 'Changed' },
      ],
    });
    expect(codeOf(edit)).toBe('200');
    expect(json(edit.text)).toMatchObject({ status: 'pending_approval', version: 2 });
    expect(shared.ENABLED_CONTINUOUS_TRIGGERS).toEqual(enabled);
  }, 30_000);
});
