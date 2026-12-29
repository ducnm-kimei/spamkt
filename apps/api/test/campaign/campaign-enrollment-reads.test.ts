// S7-06f: real enrollment reads behind the unmounted route; no mocked DB, RLS or permissions.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as recipients from '../../src/modules/campaign/campaign-recipients.service.js';
import { decodeInboxCursor } from '../../src/modules/chat/inbox-cursor.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { type Key, transitionWorld } from './campaign-transitions.fixture.js';
import { HIDDEN_NAME_PARTS, LIST_NAME_CASES, SET_LIST_NAME } from './list-name.fixture.js';

type Item = {
  id: string;
  customerId: string;
  shortId: string;
  name: string | null;
  phone: string | null;
  triggerType: string;
  currentStep: number;
  status: string;
  stopReason: string | null;
  anchorAt: string | null;
  createdAt: string;
  endedAt: string | null;
};
type Page = { items: Item[]; nextCursor: string | null };
type Reader = (
  actor: { tenantId: string; userId: string },
  id: string,
  raw: unknown,
) => Promise<Page>;
let w: Awaited<ReturnType<typeof transitionWorld>>;
const service = new recipients.CampaignRecipientsService();
const ANCHOR = '2026-11-01T02:00:00.000Z';
const PHONE = '+84912345123';
const PRIVATE = 'PRIVATE-S706f';
const STOP_REASONS = [
  'opted_out',
  'replied',
  'booked',
  'left_segment',
  'merged',
  'appointment_reverted',
  'rebooked',
  'campaign_ended',
  'campaign_cancelled',
  'steps_changed',
  'package_changed',
];

beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const snapshot = async () =>
  (
    await w.rows(sql`SELECT
  (SELECT count(*)::int FROM campaigns) AS campaigns,
  (SELECT count(*)::int FROM campaign_enrollments) AS enrollments,
  (SELECT md5(COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.id)::text, ''))
    FROM campaign_enrollments e) AS enrollment_digest,
  (SELECT count(*)::int FROM campaign_recipients) AS recipients,
  (SELECT md5(COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.id)::text, ''))
    FROM campaign_recipients r) AS recipient_digest,
  (SELECT count(*)::int FROM customers) AS customers,
  (SELECT count(*)::int FROM messages) AS messages,
  (SELECT count(*)::int FROM campaign_status_history) AS history,
  (SELECT count(*)::int FROM outbox_events) AS outbox,
  (SELECT count(*)::int FROM audit_logs) AS audits`)
  )[0]!;

async function read(key: Key, id: string, raw: unknown = {}): Promise<Page> {
  // Import the existing module; missing future behavior must fail an assertion, never an import.
  const helper = Reflect.get(service, 'enrollments') as Reader | undefined;
  expect(helper, 'CampaignRecipientsService.enrollments read helper').toBeTypeOf('function');
  const before = await snapshot();
  try {
    return await helper!.call(
      service,
      {
        tenantId: key === 'foreign' ? w.otherTenant : w.tenant,
        userId: w.actors[key].userId,
      },
      id,
      raw,
    );
  } finally {
    expect(await snapshot()).toEqual(before);
  }
}

async function problem(pending: Promise<unknown>) {
  try {
    await pending;
  } catch (error) {
    if (!(error instanceof AppException)) throw error;
    return { status: error.getStatus(), code: error.code, response: error.getResponse() };
  }
  throw new Error('EXPECTED_ENROLLMENT_READ_PROBLEM');
}

async function campaign(branch: 'A' | 'B' = 'A') {
  const id = uuidv7();
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name,
       segment_id, template, trigger, steps, ends_at, created_by)
     VALUES ($1, $2, $3, $4, 'drip', 'Enrollment reads', $5, NULL, $6::jsonb,
       $7::jsonb, now() + interval '30 days', $8)`,
    [
      id,
      w.tenant,
      w[branch],
      branch === 'A' ? w.accA : w.accB,
      branch === 'A' ? w.segA : w.segB,
      JSON.stringify({ type: 'new_customer', delayMinutes: 60 }),
      JSON.stringify([
        { delayDays: 0, template: `Chào {ten_khach} ${PRIVATE}` },
        { delayDays: 1, template: 'Hẹn gặp {co_so}' },
      ]),
      w.actors.ma.userId,
    ],
  );
  return id;
}

async function enrollment(
  campaignId: string,
  o: {
    id?: string;
    customerId?: string;
    customerBranch?: 'A' | 'B';
    name?: string;
    status?: 'active' | 'completed' | 'stopped' | 'excluded';
    reason?: string;
    step?: number;
    year?: number;
    createdAt?: string;
  } = {},
) {
  const id = o.id ?? uuidv7();
  const customerId = o.customerId ?? uuidv7();
  if (o.customerId === undefined) {
    await w.exec(
      `INSERT INTO customers (id, tenant_id, source, full_name, birth_date)
       VALUES ($1, $2, 'manual', $3, '1990-03-11')`,
      [customerId, w.tenant, o.name ?? 'Khach enrollment'],
    );
    await w.exec(
      `INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx)
       VALUES ($1, $2, $3, 'phone', $4, decode(md5($5) || md5($4), 'hex'))`,
      [uuidv7(), w.tenant, customerId, PHONE, `bidx-${customerId}`],
    );
    // S15-06b, ADR 0003 M6: branch membership through a 1-1 thread on the branch's account.
    const branchKey = o.customerBranch ?? 'A';
    await w.exec(
      `INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
         thread_type, thread_id, status, status_at, last_message_at)
       VALUES ($1, $2, $3, $4, $5, 'user', $6, 'done', now(), now())`,
      [
        uuidv7(),
        w.tenant,
        w[branchKey],
        branchKey === 'A' ? w.accA : w.accB,
        customerId,
        `enrollment-${customerId}`,
      ],
    );
  }
  const status = o.status ?? 'active';
  await w.exec(
    `INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id, source_key,
       trigger_type, anchor_at, status, stop_reason, current_step, created_at, ended_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10, $11::timestamptz,
       CASE WHEN $8::text <> 'active' THEN $7::timestamptz + interval '1 day' END)`,
    [
      id,
      w.tenant,
      campaignId,
      customerId,
      o.year === undefined ? 'customer' : `birthday:${o.year}`,
      o.year === undefined ? 'new_customer' : 'birthday',
      ANCHOR,
      status,
      o.reason ?? (status === 'excluded' ? 'baseline' : null),
      o.step ?? 1,
      o.createdAt ?? '2026-11-02T02:00:00.123456Z',
    ],
  );
  return { id, customerId };
}

async function grants(key: Key, permissions: [string, 'all' | 'branch' | 'assigned'][]) {
  const role = uuidv7();
  await w.exec('DELETE FROM user_branch_roles WHERE user_id = $1', [w.actors[key].userId]);
  await w.exec('INSERT INTO roles (id, tenant_id, name) VALUES ($1, $2, $3)', [
    role,
    w.tenant,
    `Enrollment ${role}`,
  ]);
  for (const [permission, scope] of permissions)
    await w.exec(
      `INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      VALUES ($1, $2, $3, $4)`,
      [w.tenant, role, permission, scope],
    );
  await w.exec(
    `INSERT INTO user_branch_roles (id, tenant_id, user_id, role_id, branch_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [uuidv7(), w.tenant, w.actors[key].userId, role, w.A],
  );
  return role;
}

describe('campaign enrollment reads (S7-06f)', () => {
  it('exposes a read helper on the existing recipients service', () => {
    expect(Reflect.get(service, 'enrollments')).toBeTypeOf('function');
  });

  it('returns public statuses and exact DTO keys, preserving separate enrollments of a customer', async () => {
    const parent = await campaign();
    const active = await enrollment(parent);
    const completed = await enrollment(parent, {
      customerId: active.customerId,
      year: 2025,
      status: 'completed',
    });
    const stopped = await enrollment(parent, {
      customerId: active.customerId,
      year: 2026,
      status: 'stopped',
      reason: 'replied',
      step: 2,
    });
    await enrollment(parent, { status: 'excluded' });
    const other = await campaign();
    await enrollment(other, { customerId: active.customerId });
    const page = await read('owner', parent);
    expect(page.items.map((r) => r.id).sort()).toEqual(
      [active.id, completed.id, stopped.id].sort(),
    );
    expect(new Set(page.items.map((r) => r.status))).toEqual(
      new Set(['active', 'completed', 'stopped']),
    );
    expect(new Set(page.items.map((r) => r.customerId)).size).toBe(1);
    expect(page.nextCursor).toBeNull();
    for (const row of page.items) {
      expect(Object.keys(row).sort()).toEqual(
        [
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
        ].sort(),
      );
      expect(row.shortId).toBe(row.customerId.slice(0, 4));
      expect(row.anchorAt).toBe(ANCHOR);
      expect(row.createdAt).toMatch(/^2026-11-02T02:00:00\.123(?:456)?Z$/);
      expect(row.endedAt === null).toBe(row.status === 'active');
      expect(row.phone === '09xx xxx 123').toBe(true);
    }
    const text = JSON.stringify(page);
    expect(
      [PHONE, PRIVATE, 'birthday:2026', '1990-03-11', 'baseline'].some((s) => text.includes(s)),
    ).toBe(false);
  });

  it('allows create or approve alone and hides parents with identical not-found problems before parsing', async () => {
    const parent = await campaign();
    const row = await enrollment(parent);
    expect((await read('ma', parent)).items.map((r) => r.id)).toEqual([row.id]);
    await grants('ma2', [['campaign.approve', 'branch']]);
    expect((await read('ma2', parent)).items.map((r) => r.id)).toEqual([row.id]);
    expect(await problem(read('sa', parent, { status: 'excluded' }))).toMatchObject({
      status: 403,
      code: 'PERMISSION_DENIED',
    });
    const foreign = await w.create('foreign');
    const hidden = await campaign('B');
    const missing = await problem(read('owner', uuidv7(), { currentStep: 0 }));
    expect(missing).toEqual({ status: 404, code: 'NOT_FOUND', response: { code: 'NOT_FOUND' } });
    for (const [key, id] of [
      ['mb', parent],
      ['owner', foreign.id],
      ['ma', hidden],
      ['foreign', parent],
      ['owner', 'bad-id'],
    ] as const)
      expect(await problem(read(key, id, { currentStep: 0 }))).toEqual(missing);
  });

  it('rejects report-only and rechecks campaign permissions revoked after a successful read', async () => {
    const parent = await campaign();
    await enrollment(parent);
    const role = await grants('ma2', [
      ['campaign.create', 'branch'],
      ['report.view', 'all'],
    ]);
    expect((await read('ma2', parent)).items.length).toBe(1);
    await w.exec('DELETE FROM role_permissions WHERE role_id = $1 AND permission_key = $2', [
      role,
      'campaign.create',
    ]);
    expect(await problem(read('ma2', parent))).toMatchObject({
      status: 403,
      code: 'PERMISSION_DENIED',
    });
  });

  it('rechecks a disabled plan after permission and before parent visibility or query validation', async () => {
    const parent = await campaign();
    expect((await read('owner', parent)).items.map((r) => r.id)).toEqual([]);
    const [plan] = (
      await w.exec(
        `SELECT p.id, p.features FROM plans p
      JOIN subscriptions s ON s.plan_id = p.id WHERE s.tenant_id = $1`,
        [w.tenant],
      )
    ).rows as { id: string; features: string[] }[];
    await w.exec('UPDATE plans SET features = $2::text[] WHERE id = $1', [plan!.id, []]);
    try {
      expect(await problem(read('owner', uuidv7(), { currentStep: 0 }))).toMatchObject({
        status: 403,
        code: 'CAMPAIGN_DISABLED',
      });
      expect(await problem(read('sa', parent))).toMatchObject({
        status: 403,
        code: 'PERMISSION_DENIED',
      });
    } finally {
      await w.exec('UPDATE plans SET features = $2::text[] WHERE id = $1', [
        plan!.id,
        plan!.features,
      ]);
    }
  });

  it('ANDs currentStep, public status and reason without exposing baseline or other parents', async () => {
    const parent = await campaign();
    const wanted = await enrollment(parent, { step: 2, status: 'stopped', reason: 'opted_out' });
    await enrollment(parent, { step: 1, status: 'stopped', reason: 'opted_out' });
    await enrollment(parent, { step: 2, status: 'stopped', reason: 'replied' });
    await enrollment(parent, { step: 2, status: 'completed' });
    await enrollment(parent, { step: 2, status: 'excluded' });
    await enrollment(await campaign(), { step: 2, status: 'stopped', reason: 'opted_out' });
    const query = { currentStep: '2', status: 'stopped', reason: 'opted_out' };
    expect((await read('owner', parent, query)).items.map((r) => r.id)).toEqual([wanted.id]);
    expect(
      (await read('owner', parent, { ...query, status: 'active' })).items.map((r) => r.id),
    ).toEqual([]);
    expect((await read('owner', parent, { currentStep: '5' })).items.map((r) => r.id)).toEqual([]);
  });

  it.each(STOP_REASONS)(
    'accepts only the public stop reason %s and returns its row',
    async (reason) => {
      const parent = await campaign();
      const row = await enrollment(parent, { status: 'stopped', reason });
      const page = await read('owner', parent, { reason });
      expect(page.items.map((r) => [r.id, r.stopReason])).toEqual([[row.id, reason]]);
    },
  );

  it.each([
    { currentStep: '0' },
    { currentStep: '6' },
    { currentStep: '1.5' },
    { status: 'excluded' },
    { status: 'pending' },
    { reason: 'baseline' },
    { reason: 'unknown' },
    { reason: "opted_out' OR true --" },
    { limit: '0' },
    { limit: '51' },
    { limit: '1.5' },
    { cursor: 'zz' },
    { cursor: 'x'.repeat(201) },
    {
      cursor: Buffer.from(
        `2026-02-31T02:00:00.123456Z|01900000-0000-7000-8000-000000000001`,
      ).toString('base64url'),
    },
    { status: ['active', 'excluded'] },
    { currentStep: { value: 2 } },
    { importId: uuidv7() },
    { importIds: [uuidv7()] },
    { importBatchId: uuidv7() },
    { phones: [PHONE] },
    { zaloIds: ['private-id'] },
    { customerIds: [uuidv7()] },
    { filter: { status: 'active' } },
    { template: PRIVATE },
    { source_key: 'customer' },
  ])('refuses an invalid or selector query %#', async (query) => {
    expect(await problem(read('owner', await campaign(), query))).toMatchObject({
      status: 400,
      code: 'BAD_REQUEST',
    });
  });

  it('pages 31 rows at equal/sub-millisecond timestamps with the microsecond inbox cursor', async () => {
    const parent = await campaign();
    const ids = Array.from({ length: 31 }, () => uuidv7()).sort();
    const expected: { id: string; at: string }[] = [];
    for (const [i, id] of ids.entries()) {
      const at = `2026-11-02T02:00:00.${String(123499 - Math.floor(i / 2)).padStart(6, '0')}Z`;
      await enrollment(parent, { id, createdAt: at });
      expected.push({ id, at });
    }
    expected.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
    const first = await read('owner', parent);
    expect(first.items.map((r) => r.id)).toEqual(expected.slice(0, 30).map((r) => r.id));
    expect(first.nextCursor).toBeTypeOf('string');
    expect(decodeInboxCursor(first.nextCursor!)).toEqual(expected[29]);
    const second = await read('owner', parent, { cursor: first.nextCursor });
    expect(second.items.map((r) => r.id)).toEqual([expected[30]!.id]);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map((r) => r.id)).size).toBe(31);
    expect((await read('owner', parent, { limit: '50' })).items.length).toBe(31);
  }, 30_000);

  it.each(['missing', 'branch'] as const)(
    'hides birthday anchorAt with %s customer scope while preserving owner visibility',
    async (scope) => {
      const parent = await campaign();
      const visible = await enrollment(parent, { year: 2026 });
      const outside = await enrollment(parent, { year: 2026, customerBranch: 'B' });
      if (scope === 'branch')
        await grants('ma2', [
          ['campaign.create', 'branch'],
          ['customer.view', 'branch'],
          ['customer.phone.full', 'all'],
        ]);
      const owner = await read('owner', parent);
      expect(owner.items.map((row) => row.id).sort()).toEqual([visible.id, outside.id].sort());
      expect(owner.items.every((row) => row.anchorAt === ANCHOR)).toBe(true);
      const scoped = await read(scope === 'missing' ? 'mc' : 'ma2', parent);
      expect(scoped.items.map((row) => row.id).sort()).toEqual([visible.id, outside.id].sort());
      for (const row of scoped.items) {
        expect(row.triggerType).toBe('birthday');
        expect(row.status).toBe('active');
        if (scope === 'branch' && row.id === visible.id) {
          expect(row.anchorAt === ANCHOR).toBe(true);
          expect(row.name !== null && row.phone !== null).toBe(true);
        } else {
          expect(row.anchorAt === null).toBe(true);
          expect(row.name === null && row.phone === null).toBe(true);
        }
      }
    },
  );

  it('keeps aggregate status visible without customer.view and scopes/masks PII independently', async () => {
    const parent = await campaign();
    const mine = await enrollment(parent, { customerBranch: 'B', name: `Call ${PHONE}` });
    const outside = await enrollment(parent);
    const aggregate = await read('mc', parent);
    expect(aggregate.items.length).toBe(2);
    for (const row of aggregate.items) {
      expect(row.name === null).toBe(true);
      expect(row.phone === null).toBe(true);
      expect(row.status).toBe('active');
      expect(row.shortId).toBe(row.customerId.slice(0, 4));
    }
    const role = await grants('ma2', [
      ['campaign.create', 'all'],
      ['customer.view', 'assigned'],
      ['customer.phone.full', 'all'],
    ]);
    await w.exec(
      `INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      VALUES ($1, $2, $3, 'sale')`,
      [w.tenant, mine.customerId, w.actors.ma2.userId],
    );
    const scoped = await read('ma2', parent);
    expect(scoped.items.map((r) => r.id).sort()).toEqual([mine.id, outside.id].sort());
    expect(scoped.items.find((r) => r.id === mine.id)?.name === 'Call 09xx xxx 123').toBe(true);
    expect(scoped.items.find((r) => r.id === mine.id)?.phone === '09xx xxx 123').toBe(true);
    expect(scoped.items.find((r) => r.id === outside.id)?.name === null).toBe(true);
    expect(scoped.items.find((r) => r.id === outside.id)?.phone === null).toBe(true);
    expect(JSON.stringify(scoped).includes(PHONE)).toBe(false);
    await w.exec('DELETE FROM role_permissions WHERE role_id = $1 AND permission_key = $2', [
      role,
      'customer.view',
    ]);
    for (const row of (await read('ma2', parent)).items) {
      expect(row.name === null).toBe(true);
      expect(row.phone === null).toBe(true);
    }
    const owner = await read('owner', parent);
    expect(JSON.stringify(owner).includes(PHONE)).toBe(false);
    expect(owner.items.find((r) => r.id === mine.id)?.name === 'Call 09xx xxx 123').toBe(true);
  });

  it('applies the list name rule and keeps alias and code inside customer.view', async () => {
    const parent = await campaign();
    const expected: { id: string; name: string }[] = [];
    for (const c of LIST_NAME_CASES) {
      const e = await enrollment(parent);
      await w.exec(SET_LIST_NAME, [e.customerId, ...c.values]);
      expected.push({ id: e.id, name: c.name });
    }
    const owner = await read('owner', parent);
    const byId = new Map(owner.items.map((r) => [r.id, r.name]));
    expect(expected.map((e) => byId.get(e.id))).toEqual(expected.map((e) => e.name));
    const hidden = await read('mc', parent);
    expect(hidden.items.map((r) => r.name)).toEqual(expected.map(() => null));
    expect(JSON.stringify(hidden)).not.toMatch(HIDDEN_NAME_PARTS);
  });
});
