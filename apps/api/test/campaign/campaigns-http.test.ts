// S6-08a: campaign drafts over real HTTP: roles, scope, tenant, plan, validation, audit, paging.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { giveCampaignPlan } from '../support/campaign-plan.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'ma' | 'mb' | 'sa' | 'mr' | 'creator' | 'foreign' | 'noPlan';
type Campaign = Record<string, unknown> & { id: string; branchId: string; status: string };
type Page = { items: Campaign[]; nextCursor: string | null };
let server: Server;
let tenant: string;
let otherTenant: string;
let planless: string;
let A: string;
let B: string;
let P: string;
let accA: string;
let accB: string;
let accP: string;
let accRemoved: string;
let foreignAccount: string;
let foreignSegment: string;
let foreignCampaign: string;
let segA: string;
let segAll: string;
let continuousCampaign: string;
let actors: Record<Key, SignedIn>;
const HOST = {
  a: `cp-${uuidv7()}.spa.localhost`,
  b: `cp-b-${uuidv7()}.spa.localhost`,
  c: `cp-c-${uuidv7()}.spa.localhost`,
};
const DAY = '2011-03-10';
const FILTER = { createdFrom: DAY, createdTo: DAY };
const hostOf = (key: Key) => (key === 'foreign' ? HOST.b : key === 'noPlan' ? HOST.c : HOST.a);
const call = (key: Key, method: string, url: string, body?: unknown) =>
  send(server.port, method, `${hostOf(key)}:${server.port}`, url, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
/** `HH:MM` local (Asia/Ho_Chi_Minh) tomorrow, with its +07:00 offset. */
const localTomorrow = (hm: string) =>
  `${new Date(Date.now() + 7 * 3_600_000 + 86_400_000).toISOString().slice(0, 10)}T${hm}:00+07:00`;
const draft = (extra: Record<string, unknown> = {}) => ({
  name: `Chiến dịch ${uuidv7()}`,
  branchId: A,
  channelAccountId: accA,
  segmentId: segA,
  template: 'Chào {ten_khach}, {co_so} có ưu đãi mới.',
  startsAt: localTomorrow('09:00'),
  ...extra,
});
const create = async (key: Key, extra: Record<string, unknown> = {}) => {
  const r = await call(key, 'POST', '/campaigns', draft(extra));
  expect(r.status, r.text).toBe(201);
  return json(r.text) as unknown as Campaign;
};
const createCode = async (key: Key, extra: Record<string, unknown> = {}) =>
  codeOf(await call(key, 'POST', '/campaigns', draft(extra)));
const listAll = async (key: Key, query = '') => {
  const r = await call(key, 'GET', `/campaigns?limit=50${query}`);
  expect(r.status, r.text).toBe(200);
  return json(r.text) as unknown as Page;
};

async function account(tenantId: string, branch: string, removed = false) {
  const id = uuidv7();
  await asOwnerTenant(tenantId, (c) =>
    c.query(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, lifecycle, desired_state, removed_at)
       VALUES ($1, $2, $3, 'zalo_personal', $4::text,
               CASE WHEN $4 = 'removed' THEN 'stopped' ELSE 'running' END,
               CASE WHEN $4 = 'removed' THEN now() END)`,
      [id, tenantId, branch, removed ? 'removed' : 'active'],
    ),
  );
  return id;
}
async function segment(key: Key, branchId: string | null) {
  const r = await call(key, 'POST', '/segments', {
    name: `Nhóm ${uuidv7()}`,
    branchId,
    filterVersion: 1,
    filter: FILTER,
  });
  expect(r.status, r.text).toBe(201);
  return (json(r.text) as { id: string }).id;
}

beforeAll(async () => {
  [tenant, otherTenant, planless] = [
    await createTestTenant(),
    await createTestTenant(),
    await createTestTenant(),
  ];
  await giveCampaignPlan(tenant);
  await giveCampaignPlan(otherTenant);
  await giveCampaignPlan(planless, false);
  const keys: Key[] = ['owner', 'ma', 'mb', 'sa', 'mr', 'creator', 'foreign', 'noPlan'];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys) {
    const t = key === 'foreign' ? otherTenant : key === 'noPlan' ? planless : tenant;
    entries.push([key, await signedIn(t, `Staff ${key}`)]);
  }
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B, P] = [uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
      { id: P, tenantId: tenant, name: 'P' },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    const creatorRole = uuidv7();
    await tx.insert(roles).values({ id: creatorRole, tenantId: tenant, name: `C ${creatorRole}` });
    await tx.insert(rolePermissions).values({
      tenantId: tenant,
      roleId: creatorRole,
      permissionKey: 'campaign.create',
      scope: 'branch',
    });
    for (const [key, roleId, branchId] of [
      ['owner', ids.owner, null],
      ['ma', ids.manager, A],
      ['mb', ids.manager, B],
      ['sa', ids.sale, A],
      ['mr', ids.manager, A],
      ['creator', creatorRole, A],
    ] as const)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tenant, userId: actors[key].userId, roleId, branchId });
  });
  for (const [t, key] of [
    [otherTenant, 'foreign'],
    [planless, 'noPlan'],
  ] as const)
    await withTenant(t, async (tx) => {
      const ids = await seedSystemRoles(tx, t);
      await tx.insert(userBranchRoles).values({
        tenantId: t,
        userId: actors[key].userId,
        roleId: ids.owner,
        branchId: null,
      });
    });
  [accA, accB, accP, accRemoved] = [
    await account(tenant, A),
    await account(tenant, B),
    await account(tenant, P),
    await account(tenant, A, true),
  ];
  const F = uuidv7();
  await withTenant(otherTenant, (tx) =>
    tx.insert(branches).values({ id: F, tenantId: otherTenant, name: 'F' }),
  );
  foreignAccount = await account(otherTenant, F);
  [foreignSegment, foreignCampaign] = [uuidv7(), uuidv7()];
  await asOwnerTenant(otherTenant, async (c) => {
    await c.query(
      `INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
       VALUES ($1, $2, $3, 'Foreign', '{}'::jsonb, 1, $4)`,
      [foreignSegment, otherTenant, F, actors.foreign.userId],
    );
    await c.query(
      `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
       VALUES ($1, $2, $3, $4, 'Foreign', $5, 'Hello', $6)`,
      [foreignCampaign, otherTenant, F, foreignAccount, foreignSegment, actors.foreign.userId],
    );
  });
  await withTenant(tenant, async (tx) => {
    for (let i = 0; i < 3; i++) {
      const customer = uuidv7();
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, created_at, full_name)
        VALUES (${customer}, ${tenant}, ${A}, 'manual', ${`${DAY}T05:00:00Z`}::timestamptz, ${`Khach ${i}`})`);
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at)
        VALUES (${uuidv7()}, ${tenant}, ${A}, ${accA}, ${customer}, 'user', ${`thr-${uuidv7()}`},
          'open', now(), now())`);
    }
  });
  const app = await createApp(config, createLogger('silent'), [], {
    tenantResolver: {
      resolve: async (req) => {
        const host = (req.headers.host ?? '').split(':')[0];
        return host === HOST.b ? otherTenant : host === HOST.c ? planless : tenant;
      },
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  segA = await segment('owner', A);
  segAll = await segment('owner', null);
  continuousCampaign = uuidv7();
  await asOwnerTenant(tenant, (pg) =>
    pg.query(
      `INSERT INTO campaigns
         (id, tenant_id, branch_id, channel_account_id, kind, name, status,
          segment_id, template, trigger, steps, starts_at, ends_at,
          segment_baseline_at, last_tick_at, created_by)
       VALUES ($1, $2, $3, $4, 'event', 'Continuous fixture', 'draft',
               NULL, NULL, $5::jsonb, $6::jsonb, $7::timestamptz, $8::timestamptz,
               $9::timestamptz, $10::timestamptz, $11)`,
      [
        continuousCampaign,
        tenant,
        A,
        accA,
        JSON.stringify({ type: 'birthday' }),
        JSON.stringify([{ delayDays: 0, template: 'Chào {ten_khach}' }]),
        '2030-12-01T02:00:00.123456Z',
        '2030-12-31T02:00:00.654321Z',
        '2030-12-01T02:00:00.111222Z',
        '2030-12-02T02:00:00.333444Z',
        actors.creator.userId,
      ],
    ),
  );
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('campaign drafts: create', () => {
  it('creates a draft with one history row and an audit row without name or template', async () => {
    const r = await call('ma', 'POST', '/campaigns', draft());
    expect(r.status, r.text).toBe(201);
    expect(r.headers['cache-control']).toBe('no-store');
    const c = json(r.text) as unknown as Campaign;
    expect(c).toMatchObject({
      status: 'draft',
      version: 1,
      kind: 'broadcast',
      branchId: A,
      segmentId: segA,
      template: draft().template,
      recipientCounts: { pending: 0, queued: 0, sent: 0, failed: 0, skipped: 0 },
    });
    expect(c).not.toHaveProperty('tenantId');
    const { history, audits } = await withTenant(tenant, async (tx) => ({
      history: (
        await tx.execute(sql`SELECT from_status, to_status, actor_user_id::text AS actor
          FROM campaign_status_history WHERE campaign_id = ${c.id}::uuid`)
      ).rows,
      audits: (
        await tx.execute<{ after: Record<string, unknown> }>(sql`SELECT after FROM audit_logs
          WHERE action = 'campaign.created' AND object_id = ${c.id}::uuid`)
      ).rows,
    }));
    expect(history).toEqual([{ from_status: null, to_status: 'draft', actor: actors.ma.userId }]);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.after).toEqual({ kind: 'broadcast', branchIds: [A] });
    expect(await createCode('ma', { startsAt: null })).toBe('201');
  });

  it('refuses a role without campaign permissions, on create and read', async () => {
    expect(await createCode('sa')).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call('sa', 'GET', '/campaigns'))).toBe('403 PERMISSION_DENIED');
  });

  it('hides branches and segments outside scope or tenant', async () => {
    expect(await createCode('ma', { branchId: B, channelAccountId: accB })).toBe('404 NOT_FOUND');
    expect(await createCode('ma', { segmentId: segAll })).toBe('404 NOT_FOUND');
    expect(await createCode('ma', { segmentId: foreignSegment })).toBe('404 NOT_FOUND');
    expect(
      await createCode('owner', { branchId: B, channelAccountId: accB, segmentId: segAll }),
    ).toBe('201');
  });

  it('refuses an account of another tenant, branch or removed', async () => {
    for (const channelAccountId of [foreignAccount, accB, accRemoved])
      expect(await createCode('ma', { channelAccountId })).toBe('422 CAMPAIGN_CHANNEL_UNAVAILABLE');
  });

  it('validates template, start time, kind and keys', async () => {
    for (const template of ['{la}', '', 'a'.repeat(1001)])
      expect(await createCode('ma', { template })).toBe('422 TEMPLATE_INVALID');
    for (const startsAt of [
      new Date(Date.now() - 3_600_000).toISOString(),
      localTomorrow('07:59'),
      localTomorrow('20:00'),
    ])
      expect(await createCode('ma', { startsAt })).toBe('422 OUTSIDE_SEND_WINDOW');
    // S7-09c: a complete segment-entry drip can now be created.
    const drip = await call('ma', 'POST', '/campaigns', {
      name: `Drip ${uuidv7()}`,
      branchId: A,
      channelAccountId: accA,
      kind: 'drip',
      segmentId: segA,
      trigger: { type: 'segment_entry' },
      steps: [
        { delayDays: 0, template: 'Chào {ten_khach}' },
        { delayDays: 7, template: 'Hẹn gặp tại {co_so}: {link_dat_lich}' },
      ],
      endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    expect(codeOf(drip)).toBe('201');
    expect(json(drip.text)).toMatchObject({
      kind: 'drip',
      status: 'draft',
      trigger: { type: 'segment_entry' },
    });
    expect(await createCode('ma', { kind: 'broadcast' })).toBe('201');
    expect(await createCode('ma', { customerIds: [] })).toBe('400 BAD_REQUEST');
  });

  it('refuses a plan without campaign, even on read', async () => {
    expect(codeOf(await call('noPlan', 'GET', '/campaigns'))).toBe('403 CAMPAIGN_DISABLED');
    expect(codeOf(await call('noPlan', 'GET', `/campaigns/${uuidv7()}`))).toBe(
      '403 CAMPAIGN_DISABLED',
    );
    expect(await createCode('noPlan')).toBe('403 CAMPAIGN_DISABLED');
  });
});

describe('campaign drafts: read', () => {
  it('returns stored continuous configuration without a tenant id', async () => {
    const r = await call('creator', 'GET', `/campaigns/${continuousCampaign}`);
    expect(r.status, r.text).toBe(200);
    const c = json(r.text) as Campaign;
    expect(c).toMatchObject({
      id: continuousCampaign,
      branchId: A,
      channelAccountId: accA,
      kind: 'event',
      template: null,
      segmentId: null,
      trigger: { type: 'birthday' },
      steps: [{ delayDays: 0, template: 'Chào {ten_khach}' }],
      startsAt: '2030-12-01T02:00:00.123Z',
      endsAt: '2030-12-31T02:00:00.654Z',
      segmentBaselineAt: '2030-12-01T02:00:00.111Z',
      lastTickAt: '2030-12-02T02:00:00.333Z',
    });
    expect(c).not.toHaveProperty('tenantId');
  });

  it('keeps continuous reads scoped by permission, branch and tenant', async () => {
    expect(codeOf(await call('sa', 'GET', `/campaigns/${continuousCampaign}`))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await call('mb', 'GET', `/campaigns/${continuousCampaign}`))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await call('foreign', 'GET', `/campaigns/${continuousCampaign}`))).toBe(
      '404 NOT_FOUND',
    );
  });

  it('keeps broadcast fields and recipient counts unchanged on list and detail', async () => {
    const created = await create('ma');
    const expected = {
      id: created.id,
      kind: 'broadcast',
      segmentId: segA,
      template: draft().template,
      status: 'draft',
      recipientCounts: { pending: 0, queued: 0, sent: 0, failed: 0, skipped: 0 },
    };
    expect(
      (await listAll('ma')).items.find((campaign) => campaign.id === created.id),
    ).toMatchObject(expected);
    expect(json((await call('ma', 'GET', `/campaigns/${created.id}`)).text)).toMatchObject(
      expected,
    );
  });

  it('lists by scope and tenant', async () => {
    const onA = await create('ma');
    const onB = await create('owner', { branchId: B, channelAccountId: accB, segmentId: segAll });
    const mb = (await listAll('mb')).items.map((c) => c.id);
    expect(mb).toContain(onB.id);
    expect(mb).not.toContain(onA.id);
    const owner = (await listAll('owner')).items.map((c) => c.id);
    expect(owner).toEqual(expect.arrayContaining([onA.id, onB.id]));
    expect(owner).not.toContain(foreignCampaign);
    expect((await listAll('ma', `&branchId=${B}`)).items).toEqual([]);
  });

  it('answers the same 404 outside scope, in another tenant and for an unknown id', async () => {
    const onA = await create('ma');
    expect((await call('ma', 'GET', `/campaigns/${onA.id}`)).status).toBe(200);
    for (const [key, id] of [
      ['mb', onA.id],
      ['owner', foreignCampaign],
      ['owner', uuidv7()],
      ['owner', 'not-a-uuid'],
    ] as const)
      expect(codeOf(await call(key, 'GET', `/campaigns/${id}`))).toBe('404 NOT_FOUND');
  });

  it('shows the rejection reason only to its creator and approvers', async () => {
    const c = await create('owner');
    await asOwnerTenant(tenant, (pg) =>
      pg.query(`UPDATE campaigns SET rejection_reason = 'Sai giờ' WHERE id = $1`, [c.id]),
    );
    const reason = async (key: Key) =>
      (json((await call(key, 'GET', `/campaigns/${c.id}`)).text) as Campaign).rejectionReason;
    expect(await reason('owner')).toBe('Sai giờ');
    expect(await reason('ma')).toBe('Sai giờ');
    expect(await reason('creator')).toBeNull();
    const listed = (await listAll('ma')).items.find((x) => x.id === c.id);
    expect(listed?.rejectionReason).toBeNull();
  });

  it('refuses a user whose role was removed', async () => {
    expect((await call('mr', 'GET', '/campaigns')).status).toBe(200);
    expect((await call('mr', 'GET', `/campaigns/${continuousCampaign}`)).status).toBe(200);
    await withTenant(tenant, (tx) =>
      tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id = ${actors.mr.userId}::uuid`),
    );
    expect(codeOf(await call('mr', 'GET', '/campaigns'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call('mr', 'GET', `/campaigns/${continuousCampaign}`))).toBe(
      '403 PERMISSION_DENIED',
    );
  });

  it('pages 31 campaigns as 30 + 1 without duplicates', async () => {
    for (let i = 0; i < 31; i++)
      await create('owner', { branchId: P, channelAccountId: accP, segmentId: segAll });
    const first = json(
      (await call('owner', 'GET', `/campaigns?branchId=${P}`)).text,
    ) as unknown as Page;
    expect(first.items).toHaveLength(30);
    expect(first.nextCursor).not.toBeNull();
    const second = json(
      (await call('owner', 'GET', `/campaigns?branchId=${P}&cursor=${first.nextCursor}`)).text,
    ) as unknown as Page;
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const ids = [...first.items, ...second.items].map((c) => c.id);
    expect(new Set(ids).size).toBe(31);
    expect(codeOf(await call('owner', 'GET', '/campaigns?cursor=bad'))).toBe('400 BAD_REQUEST');
  });
});

// S15-08b (ADR 0003 M11): a campaign sends through a set of accounts selectable in the creator's
// campaign.create scope (active account linked to an active branch in scope).
describe('campaign drafts: account set', () => {
  const campaignCount = async () =>
    withTenant(tenant, async (tx) => {
      const { rows } = await tx.execute<{ n: number }>(
        sql`SELECT (SELECT count(*) FROM campaigns)::int + (SELECT count(*) FROM campaign_channel_accounts)::int AS n`,
      );
      return rows[0]!.n;
    });
  const storedSet = async (id: string) =>
    withTenant(tenant, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT channel_account_id::text AS id FROM campaign_channel_accounts
          WHERE campaign_id = ${id}::uuid ORDER BY channel_account_id`,
      );
      return rows.map((r) => r.id);
    });
  const linkTo = (accountId: string, branchId: string) =>
    withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
        VALUES (${tenant}, ${accountId}, ${branchId})`),
    );

  it('owner (all) creates with accounts of two branches, primary first', async () => {
    const c = await create('owner', {
      channelAccountId: undefined,
      channelAccountIds: [accA, accB],
    });
    expect(c.channelAccountId).toBe(accA);
    expect(c.channelAccountIds).toEqual([accA, accB]);
    expect(await storedSet(c.id)).toEqual([accA, accB].sort());
    const read = json((await call('owner', 'GET', `/campaigns/${c.id}`)).text) as Campaign;
    expect(read.channelAccountIds).toEqual([accA, accB]);
  });

  it('a branch manager selects an account linked to their branch and another', async () => {
    const shared = await account(tenant, B);
    await linkTo(shared, A);
    const c = await create('ma', {
      channelAccountId: undefined,
      channelAccountIds: [shared, accA],
    });
    expect(c.channelAccountId).toBe(shared);
    expect(c.channelAccountIds).toEqual([shared, accA]);
    expect(await create('ma', { channelAccountId: shared })).toMatchObject({
      channelAccountIds: [shared],
    });
  });

  it('refuses any account outside the scope, tenant or lifecycle, writing nothing', async () => {
    const before = await campaignCount();
    for (const other of [accB, foreignAccount, accRemoved, uuidv7()])
      expect(
        await createCode('ma', { channelAccountId: undefined, channelAccountIds: [accA, other] }),
      ).toBe('422 CAMPAIGN_CHANNEL_UNAVAILABLE');
    expect(await campaignCount()).toBe(before);
  });

  it('keeps 403 without campaign.create and 404 outside the branch scope', async () => {
    const set = { channelAccountId: undefined, channelAccountIds: [accA] };
    expect(await createCode('sa', set)).toBe('403 PERMISSION_DENIED');
    expect(await createCode('ma', { ...set, branchId: B })).toBe('404 NOT_FOUND');
  });

  it('answers 400 for both forms, an empty set or duplicates', async () => {
    expect(await createCode('ma', { channelAccountIds: [accA] })).toBe('400 BAD_REQUEST');
    for (const channelAccountIds of [[], [accA, accA.toUpperCase()]])
      expect(await createCode('ma', { channelAccountId: undefined, channelAccountIds })).toBe(
        '400 BAD_REQUEST',
      );
  });

  it('old body channelAccountId still returns a one-account set', async () => {
    expect((await create('ma')).channelAccountIds).toEqual([accA]);
  });
});
