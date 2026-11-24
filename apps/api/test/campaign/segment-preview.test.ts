// S6-07b: POST /segments/preview over real HTTP: roles, scope, tenant, safety exclusions, sample, cost.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { maskPhone } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { giveCampaignPlan } from '../support/campaign-plan.js';
import { countStatements } from '../support/count-statements.js';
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

type Key = 'owner' | 'manager' | 'none' | 'revoked' | 'noView' | 'assigned' | 'foreign' | 'noPlan';
type Preview = {
  total: number;
  afterExclusions: number;
  exclusions: { reason: string; count: number }[];
  notEvaluated: string[];
  sample: { id: string; name: string | null; phone: string | null }[] | null;
};
let server: Server;
let tenant: string;
let otherTenant: string;
let planless: string;
let A: string;
let B: string;
let accountA: string;
let accountB: string;
let foreignAccount: string;
let actors: Record<Key, SignedIn>;
const HOST = {
  a: `sp-${uuidv7()}.spa.localhost`,
  b: `sp-b-${uuidv7()}.spa.localhost`,
  c: `sp-c-${uuidv7()}.spa.localhost`,
};
const hostOf = (key: Key) => (key === 'foreign' ? HOST.b : key === 'noPlan' ? HOST.c : HOST.a);
const call = (key: Key, body: unknown) =>
  send(server.port, 'POST', `${hostOf(key)}:${server.port}`, '/segments/preview', {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    body: JSON.stringify(body),
  });
// Every test owns one calendar day (Asia/Ho_Chi_Minh): customers created that day are its segment.
let dayNo = 0;
const nextDay = () => {
  dayNo += 1;
  const d = `20${String(dayNo).padStart(2, '0')}-03-10`;
  return { day: d, at: `${d}T05:00:00Z`, filter: { createdFrom: d, createdTo: d } };
};
type World = ReturnType<typeof nextDay>;
const ago = (hours: number, minutes = 0) =>
  new Date(Date.now() - (hours * 60 + minutes) * 60_000).toISOString();

async function customer(w: World, extra: { merged?: string; phone?: string } = {}) {
  const id = uuidv7();
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, created_at,
        full_name, merged_into_id, merged_at)
      VALUES (${id}, ${tenant}, ${A}, 'manual', ${w.at}::timestamptz, 'Khach ' || ${id},
        ${extra.merged ?? null}::uuid, CASE WHEN ${extra.merged ?? null}::uuid IS NULL THEN NULL ELSE now() END)`);
    if (extra.phone !== undefined)
      await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value,
          value_bidx) VALUES (${uuidv7()}, ${tenant}, ${id}, 'phone', ${extra.phone},
          decode(md5(${id}) || md5(${extra.phone}), 'hex'))`);
  });
  return id;
}
async function thread(
  customerId: string,
  o: { status: string; inboundAgo?: [number, number]; staffAgoHours?: number; account?: string },
) {
  const id = uuidv7();
  const account = o.account ?? accountA;
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_inbound_at)
      VALUES (${id}, ${tenant}, ${account === accountB ? B : A}, ${account}, ${customerId}, 'user', ${`thr-${uuidv7()}`},
        ${o.status}, now(), now(), ${o.inboundAgo ? ago(...o.inboundAgo) : null}::timestamptz)`);
    if (o.staffAgoHours !== undefined) {
      const at = ago(o.staffAgoHours);
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
          send_status, sent_by_user_id, received_at)
        VALUES (${uuidv7()}, ${tenant}, ${at}::timestamptz, ${id}, ${account}, 'outbound', 'staff',
          'webchat', 'text', 'xin chao', ${uuidv7()}, 'sent', ${actors.owner.userId}, ${at}::timestamptz)`);
    }
  });
}
const optOut = (customerId: string) =>
  withTenant(tenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs (tenant_id, customer_id, status, source, changed_by, changed_at)
      VALUES (${tenant}, ${customerId}, 'opted_out', 'staff', ${actors.owner.userId}, now())`),
  );
const preview = async (key: Key, w: World, extra: Record<string, unknown> = {}) => {
  const r = await call(key, {
    channelAccountId: accountA,
    filterVersion: 1,
    filter: w.filter,
    ...extra,
  });
  return { r, body: r.status === 200 ? (json(r.text) as unknown as Preview) : undefined };
};
const count = (p: Preview, reason: string) => p.exclusions.find((e) => e.reason === reason)?.count;

async function account(branch: string, tenantId = tenant) {
  const id = uuidv7();
  await asOwnerTenant(tenantId, (c) =>
    c.query(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES ($1, $2, $3, 'zalo_personal')`,
      [id, tenantId, branch],
    ),
  );
  return id;
}

beforeAll(async () => {
  [tenant, otherTenant, planless] = [
    await createTestTenant(),
    await createTestTenant(),
    await createTestTenant(),
  ];
  await giveCampaignPlan(tenant);
  await giveCampaignPlan(otherTenant);
  const keys: Key[] = [
    'owner',
    'manager',
    'none',
    'revoked',
    'noView',
    'assigned',
    'foreign',
    'noPlan',
  ];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys) {
    const t = key === 'foreign' ? otherTenant : key === 'noPlan' ? planless : tenant;
    entries.push([key, await signedIn(t, `Staff ${key}`)]);
  }
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B] = [uuidv7(), uuidv7()];
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: tenant, name: 'A' },
      { id: B, tenantId: tenant, name: 'B' },
    ]);
    const ids = await seedSystemRoles(tx, tenant);
    const custom = async (name: string, grants: [string, 'all' | 'branch' | 'assigned'][]) => {
      const roleId = uuidv7();
      await tx.insert(roles).values({ id: roleId, tenantId: tenant, name: `${name} ${roleId}` });
      for (const [permissionKey, scope] of grants)
        await tx.insert(rolePermissions).values({ tenantId: tenant, roleId, permissionKey, scope });
      return roleId;
    };
    const revokedRole = await custom('Revoked', [['campaign.create', 'branch']]);
    const noViewRole = await custom('NoView', [['campaign.create', 'all']]);
    const assignedRole = await custom('Assigned', [
      ['campaign.create', 'all'],
      ['customer.view', 'assigned'],
      ['customer.phone.full', 'all'],
    ]);
    for (const [key, roleId, branchId] of [
      ['owner', ids.owner, null],
      ['manager', ids.manager, A],
      ['revoked', revokedRole, A],
      ['noView', noViewRole, null],
      ['assigned', assignedRole, null],
    ] as const)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tenant, userId: actors[key].userId, roleId, branchId });
    await tx.execute(sql`DELETE FROM role_permissions WHERE role_id = ${revokedRole}::uuid`);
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
  accountA = await account(A);
  accountB = await account(B);
  foreignAccount = await account(
    await withTenant(otherTenant, async (tx) => {
      const id = uuidv7();
      await tx.insert(branches).values({ id, tenantId: otherTenant, name: 'F' });
      return id;
    }),
    otherTenant,
  );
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
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('segments preview: roles, scope, tenant, plan', () => {
  it('answers by role and account branch', async () => {
    const w = nextDay();
    expect((await preview('owner', w)).r.status).toBe(200);
    expect((await preview('manager', w)).r.status).toBe(200);
    expect(codeOf((await preview('none', w)).r)).toBe('403 PERMISSION_DENIED');
    expect(codeOf((await preview('revoked', w)).r)).toBe('403 PERMISSION_DENIED');
    expect(codeOf((await preview('manager', w, { channelAccountId: accountB })).r)).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf((await preview('foreign', w, { channelAccountId: accountA })).r)).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf((await preview('owner', w, { channelAccountId: foreignAccount })).r)).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf((await preview('noPlan', w)).r)).toBe('403 CAMPAIGN_DISABLED');
  });

  it('hides a spa-wide segment from a branch manager', async () => {
    const w = nextDay();
    const made = await send(server.port, 'POST', `${HOST.a}:${server.port}`, '/segments', {
      lines: [['authorization', `Bearer ${actors.owner.token}`]],
      body: JSON.stringify({
        name: `Toan spa ${uuidv7()}`,
        branchId: null,
        filterVersion: 1,
        filter: w.filter,
      }),
    });
    expect(made.status, made.text).toBe(201);
    const seg = json(made.text) as unknown as { id: string };
    const by = (key: Key) => call(key, { channelAccountId: accountA, segmentId: seg.id });
    expect(codeOf(await by('manager'))).toBe('404 NOT_FOUND');
    expect((await by('owner')).status).toBe(200);
  });

  it.each([
    [{ filterVersion: 1, filter: { phone: '0900000000' } }],
    [{ filterVersion: 1, filter: { skinType: 'oily' } }],
    [{ filterVersion: 1, filter: { tiers: ["'; DROP TABLE x; --"] } }],
    [{ segmentId: uuidv7(), filterVersion: 1, filter: { tiers: ['vip'] } }],
    [{}],
  ])('rejects a bad body %#', async (extra) => {
    const r = await call('owner', { channelAccountId: accountA, ...extra });
    expect(codeOf(r)).toBe('400 BAD_REQUEST');
  });
});

describe('segments preview: numbers', () => {
  it('counts merged out, then each safety exclusion in order', async () => {
    const w = nextDay();
    const [a, b, c, d, e, f] = [
      await customer(w),
      await customer(w),
      await customer(w),
      await customer(w),
      await customer(w),
      await customer(w),
    ];
    await customer(w, { merged: a });
    await thread(b, { status: 'done' });
    await optOut(b);
    await thread(c, { status: 'open' });
    await thread(d, { status: 'done', inboundAgo: [23, 59] });
    await thread(e, { status: 'done', inboundAgo: [24, 1] });
    await thread(f, { status: 'done' });
    const { body } = await preview('owner', w);
    expect(body).toMatchObject({
      total: 6,
      afterExclusions: 2,
      notEvaluated: ['frequency_cap'],
      exclusions: [
        { reason: 'no_thread', count: 1 },
        { reason: 'opted_out', count: 1 },
        { reason: 'open_conversation', count: 1 },
        { reason: 'recent_contact', count: 1 },
      ],
    });
    const ids = body!.sample!.map((s) => s.id);
    expect(ids.sort()).toEqual([e, f].sort());
  });

  it('counts a staff message within 24 hours as recent contact', async () => {
    const w = nextDay();
    const [g, h] = [await customer(w), await customer(w)];
    await thread(g, { status: 'done', staffAgoHours: 23 });
    await thread(h, { status: 'done', staffAgoHours: 25 });
    const { body } = await preview('owner', w);
    expect(count(body!, 'recent_contact')).toBe(1);
    expect(body!.afterExclusions).toBe(1);
    expect(body!.sample!.map((s) => s.id)).toEqual([h]);
  });

  it('treats a thread on another account as no thread', async () => {
    const w = nextDay();
    const x = await customer(w);
    await thread(x, { status: 'done', account: accountB });
    const { body } = await preview('owner', w);
    expect(count(body!, 'no_thread')).toBe(1);
  });

  it('has an empty sample for an empty segment', async () => {
    const { body } = await preview('owner', nextDay());
    expect(body).toMatchObject({ total: 0, afterExclusions: 0, sample: [] });
  });

  it('caps the sample at 20', async () => {
    const w = nextDay();
    for (let i = 0; i < 25; i++) await thread(await customer(w), { status: 'done' });
    const { body } = await preview('owner', w);
    expect(body!.afterExclusions).toBe(25);
    expect(body!.sample).toHaveLength(20);
  });
});

describe('segments preview: sample and phone', () => {
  it('has no sample without customer.view but keeps the numbers', async () => {
    const w = nextDay();
    await customer(w);
    const { body } = await preview('noView', w);
    expect(body!.sample).toBeNull();
    expect(body!.total).toBe(1);
  });

  it('limits the sample to customer.view scope, not the numbers', async () => {
    const w = nextDay();
    const [mine] = [await customer(w), await customer(w)];
    await thread(mine, { status: 'done' });
    await withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
        VALUES (${tenant}, ${mine}, ${actors.assigned.userId}, 'sale')`),
    );
    const { body } = await preview('assigned', w);
    expect(body!.total).toBe(2);
    expect(body!.sample!.map((s) => s.id)).toEqual([mine]);
  });

  it('always masks the phone, even with customer.phone.full', async () => {
    const w = nextDay();
    const c = await customer(w, { phone: '+84901234123' });
    await thread(c, { status: 'done' });
    await withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
        VALUES (${tenant}, ${c}, ${actors.assigned.userId}, 'sale')`),
    );
    for (const key of ['owner', 'assigned'] as const) {
      const phone = (await preview(key, w)).body!.sample![0]!.phone;
      expect(phone).toBe(maskPhone('+84901234123'));
      expect(phone).not.toContain('0901234');
    }
  });
});

describe('segments preview: cost', () => {
  const seed = (w: World, n: number) =>
    withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, created_at, full_name)
        SELECT gen_random_uuid(), ${tenant}::uuid, ${A}::uuid, 'manual', ${w.at}::timestamptz, 'Bulk ' || g
        FROM generate_series(1, ${n}) g`),
    );
  const statements = async (w: World) => {
    let status = 0;
    const n = await countStatements(/./, async () => {
      status = (await preview('owner', w)).r.status;
    });
    expect(status).toBe(200);
    return n;
  };

  it('runs the same number of statements for 50 and 2000 customers', async () => {
    const small = nextDay();
    await seed(small, 50);
    const big = nextDay();
    await seed(big, 2000);
    expect(await statements(big)).toBe(await statements(small));
  });

  it('answers 20000 customers within 2 seconds, without per-customer statements', async () => {
    const base = nextDay();
    await seed(base, 50);
    const baseline = await statements(base);
    const w = nextDay();
    await seed(w, 20_000);
    const t0 = Date.now();
    const n = await statements(w);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(n).toBe(baseline);
  });
});
