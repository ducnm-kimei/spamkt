// S6-07a: real HTTP, tenant RLS, scoped campaign.create, plan gate, atomic segment/audit writes.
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

type Key = 'owner' | 'manager' | 'none' | 'revoked' | 'noView' | 'assigned' | 'foreign' | 'noPlan';
type Seg = {
  id: string;
  branchId: string | null;
  name: string;
  filterVersion: number;
  filter: Record<string, unknown>;
  status: 'active' | 'archived';
  version: number;
};
let server: Server;
let tenant: string;
let otherTenant: string;
let planless: string;
let A: string;
let B: string;
let actors: Record<Key, SignedIn>;
const HOST = {
  a: `sg-${uuidv7()}.spa.localhost`,
  b: `sg-b-${uuidv7()}.spa.localhost`,
  c: `sg-c-${uuidv7()}.spa.localhost`,
};
const hostOf = (key: Key) => (key === 'foreign' ? HOST.b : key === 'noPlan' ? HOST.c : HOST.a);
const call = (key: Key, method: string, url: string, body?: unknown) =>
  send(server.port, method, `${hostOf(key)}:${server.port}`, url, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const body = (extra: Record<string, unknown> = {}) => ({
  name: `Nhóm ${uuidv7()}`,
  branchId: A,
  filterVersion: 1,
  filter: { tiers: ['vip'] },
  ...extra,
});
const create = async (key: Key = 'owner', extra: Record<string, unknown> = {}) => {
  const r = await call(key, 'POST', '/segments', body(extra));
  expect(r.status, r.text).toBe(201);
  return json(r.text) as unknown as Seg;
};
const patch = (key: Key, s: Seg, extra: Record<string, unknown>) =>
  call(key, 'PATCH', `/segments/${s.id}`, { version: s.version, ...extra });
const audits = (id: string) =>
  withTenant(
    tenant,
    async (tx) =>
      (
        await tx.execute<{ after: Record<string, unknown> }>(sql`SELECT after FROM audit_logs
    WHERE action = 'segment.changed' AND object_id = ${id}::uuid ORDER BY created_at, id`)
      ).rows,
  );
/** A campaign of `segment` made `scheduled` (or then `completed`) as spa_migrator, like segments-campaigns.test.sql. */
async function campaignOf(segment: Seg, final: 'scheduled' | 'completed') {
  const account = uuidv7();
  const campaign = uuidv7();
  const user = actors.owner.userId;
  await asOwnerTenant(tenant, async (c) => {
    await c.query(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES ($1, $2, $3, 'zalo_personal')`,
      [account, tenant, segment.branchId],
    );
    await c.query(
      `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
       VALUES ($1, $2, $3, $4, 'Campaign', $5, 'Hello', $6)`,
      [campaign, tenant, segment.branchId, account, segment.id, user],
    );
    await c.query(
      `UPDATE campaigns SET status = 'scheduled', starts_at = '2030-01-07T03:00:00Z',
         filter_snapshot = '{}'::jsonb, filter_version = 1, rules_snapshot = '{}'::jsonb,
         approved_by = $2, approved_at = now() WHERE id = $1`,
      [campaign, user],
    );
    if (final === 'completed')
      await c.query(
        `UPDATE campaigns SET status = 'completed', completed_at = now() WHERE id = $1`,
        [campaign],
      );
  });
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
    const revokedRole = uuidv7();
    await tx.insert(roles).values({ id: revokedRole, tenantId: tenant, name: `R ${revokedRole}` });
    await tx.insert(rolePermissions).values({
      tenantId: tenant,
      roleId: revokedRole,
      permissionKey: 'campaign.create',
      scope: 'branch',
    });
    const custom = async (name: string, grants: [string, 'all' | 'assigned'][]) => {
      const roleId = uuidv7();
      await tx.insert(roles).values({ id: roleId, tenantId: tenant, name: `${name} ${roleId}` });
      for (const [permissionKey, scope] of grants)
        await tx.insert(rolePermissions).values({ tenantId: tenant, roleId, permissionKey, scope });
      return roleId;
    };
    const noViewRole = await custom('NoView', [['campaign.create', 'all']]);
    const assignedRole = await custom('Assigned', [
      ['campaign.create', 'all'],
      ['customer.view', 'assigned'],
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
    // The grant disappears after sign-in: the very next request must be 403.
    await tx.execute(sql`DELETE FROM role_permissions WHERE role_id = ${revokedRole}::uuid`);
  });
  for (const [t, key, planKey] of [
    [otherTenant, 'foreign', 'owner'],
    [planless, 'noPlan', 'owner'],
  ] as const)
    await withTenant(t, async (tx) => {
      const ids = await seedSystemRoles(tx, t);
      await tx.insert(userBranchRoles).values({
        tenantId: t,
        userId: actors[key].userId,
        roleId: ids[planKey],
        branchId: null,
      });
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
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('segments HTTP: roles, scope and tenant', () => {
  const routes = [
    ['GET', ''],
    ['POST', ''],
    ['GET', '/id'],
    ['PATCH', '/id'],
  ] as const;
  it.each(routes)('%s %s', async (method, suffix) => {
    const s = await create('owner', { branchId: A });
    const foreignB = await create('owner', { branchId: B });
    const url = (seg: Seg) => `/segments${suffix === '/id' ? `/${seg.id}` : ''}`;
    const payload = (seg: Seg) =>
      method === 'POST'
        ? body()
        : method === 'PATCH'
          ? { version: seg.version, name: uuidv7() }
          : undefined;
    expect((await call('owner', method, url(s), payload(s))).status).toBeLessThan(300);
    // The owner's PATCH bumped the version: the manager's PATCH carries the fresh one.
    const fresh = method === 'PATCH' ? { ...s, version: s.version + 1 } : s;
    expect((await call('manager', method, url(s), payload(fresh))).status).toBeLessThan(300);
    expect(codeOf(await call('none', method, url(s), payload(s)))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call('revoked', method, url(s), payload(s)))).toBe('403 PERMISSION_DENIED');
    if (suffix === '/id')
      expect(codeOf(await call('manager', method, url(foreignB), payload(foreignB)))).toBe(
        '404 NOT_FOUND',
      );
    if (method === 'POST')
      expect(codeOf(await call('manager', 'POST', '/segments', body({ branchId: B })))).toBe(
        '404 NOT_FOUND',
      );
    if (suffix === '/id')
      expect(codeOf(await call('foreign', method, url(s), payload(s)))).toBe('404 NOT_FOUND');
  });

  it('spa-wide segments need the all scope', async () => {
    const wide = await create('owner', { branchId: null });
    expect(codeOf(await call('manager', 'GET', `/segments/${wide.id}`))).toBe('404 NOT_FOUND');
    expect(codeOf(await patch('manager', wide, { name: 'x' }))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('manager', 'POST', '/segments', body({ branchId: null })))).toBe(
      '404 NOT_FOUND',
    );
    const list = json((await call('manager', 'GET', '/segments?limit=50')).text) as {
      items: Seg[];
    };
    expect(list.items.some((i) => i.id === wide.id)).toBe(false);
    expect(list.items.every((i) => i.branchId === A)).toBe(true);
  });

  it('the plan gate answers 403 CAMPAIGN_DISABLED before any scope 404', async () => {
    expect(codeOf(await call('noPlan', 'POST', '/segments', body({ branchId: uuidv7() })))).toBe(
      '403 CAMPAIGN_DISABLED',
    );
    expect(codeOf(await call('noPlan', 'GET', '/segments'))).toBe('403 CAMPAIGN_DISABLED');
  });
});

describe('segments HTTP: rules', () => {
  it('active names are unique per branch, also spa-wide; archived names are free', async () => {
    const s = await create('owner', { branchId: A });
    const dup = await call('owner', 'POST', '/segments', body({ name: s.name, branchId: A }));
    expect(codeOf(dup)).toBe('409 SEGMENT_NAME_TAKEN');
    const wide = await create('owner', { branchId: null });
    expect(
      codeOf(await call('owner', 'POST', '/segments', body({ name: wide.name, branchId: null }))),
    ).toBe('409 SEGMENT_NAME_TAKEN');
    const archived = await patch('owner', s, { status: 'archived' });
    expect(archived.status, archived.text).toBe(200);
    const again = await create('owner', { name: s.name, branchId: A });
    const restore = await patch('owner', json(archived.text) as unknown as Seg, {
      status: 'active',
    });
    expect(codeOf(restore)).toBe('409 SEGMENT_NAME_TAKEN');
    expect(again.id).not.toBe(s.id);
  });

  it('keeps archived_at on edits of an archived segment and clears it on restore', async () => {
    const archivedAt = (id: string) =>
      withTenant(tenant, async (tx) => {
        const { rows } = await tx.execute<{ at: string | null }>(
          sql`SELECT archived_at::text AS at FROM segments WHERE id = ${id}::uuid`,
        );
        return rows[0]?.at ?? null;
      });
    const s = await create('owner', { branchId: A });
    const archived = await patch('owner', s, { status: 'archived' });
    expect(archived.status, archived.text).toBe(200);
    const first = await archivedAt(s.id);
    expect(first).not.toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    const renamed = await patch('owner', json(archived.text) as unknown as Seg, {
      name: `Nhóm ${uuidv7()}`,
    });
    expect(renamed.status, renamed.text).toBe(200);
    expect(await archivedAt(s.id)).toBe(first);
    const restored = await patch('owner', json(renamed.text) as unknown as Seg, {
      status: 'active',
    });
    expect(restored.status, restored.text).toBe(200);
    expect(await archivedAt(s.id)).toBeNull();
  });

  it('restoring an archived segment of a no longer active branch answers 404', async () => {
    const gone = uuidv7();
    await withTenant(tenant, (tx) =>
      tx.insert(branches).values({ id: gone, tenantId: tenant, name: 'Gone' }),
    );
    const s = await create('owner', { branchId: gone });
    const archived = await patch('owner', s, { status: 'archived' });
    expect(archived.status, archived.text).toBe(200);
    await withTenant(tenant, (tx) =>
      tx.execute(sql`UPDATE branches SET status = 'archived', archived_at = now()
        WHERE id = ${gone}::uuid`),
    );
    const restore = await patch('owner', json(archived.text) as unknown as Seg, {
      status: 'active',
    });
    expect(codeOf(restore)).toBe('404 NOT_FOUND');
    const after = await withTenant(tenant, async (tx) => {
      const { rows } = await tx.execute<{ status: string }>(
        sql`SELECT status FROM segments WHERE id = ${s.id}::uuid`,
      );
      return rows[0]?.status;
    });
    expect(after).toBe('archived');
  });

  it('a segment used by a scheduled campaign cannot be changed or archived; a completed one can', async () => {
    const used = await create('owner', { branchId: A });
    await campaignOf(used, 'scheduled');
    expect(codeOf(await patch('owner', used, { name: 'Mới' }))).toBe('409 SEGMENT_IN_USE');
    expect(codeOf(await patch('owner', used, { status: 'archived' }))).toBe('409 SEGMENT_IN_USE');
    const done = await create('owner', { branchId: A });
    await campaignOf(done, 'completed');
    expect((await patch('owner', done, { name: 'Mới' })).status).toBe(200);
  });

  it('checks version; an unchanged PATCH keeps the version and writes no audit', async () => {
    const s = await create('owner', { branchId: A });
    expect(
      codeOf(await call('owner', 'PATCH', `/segments/${s.id}`, { version: 99, name: 'x' })),
    ).toBe('409 VERSION_CONFLICT');
    const same = await patch('owner', s, { name: s.name, filterVersion: 1, filter: s.filter });
    expect(same.status, same.text).toBe(200);
    expect((json(same.text) as unknown as Seg).version).toBe(s.version);
    expect(await audits(s.id)).toHaveLength(1);
  });

  it('rejects bad bodies and filters with 400', async () => {
    for (const extra of [
      { filterVersion: 3 },
      { name: '' },
      { filter: { phone: '+84901234567' } },
      { filter: { note: 'x' } },
    ])
      expect(codeOf(await call('owner', 'POST', '/segments', body(extra)))).toBe('400 BAD_REQUEST');
    const inactive = await call('owner', 'POST', '/segments', body({ branchId: uuidv7() }));
    expect(codeOf(inactive)).toBe('404 NOT_FOUND');
  });

  it('lists 30 per page with a cursor, no gaps; bad cursor 400; archived filter', async () => {
    const isolated = uuidv7();
    await withTenant(tenant, (tx) =>
      tx.insert(branches).values({ id: isolated, tenantId: tenant, name: 'Paging' }),
    );
    const ids: string[] = [];
    for (let i = 0; i < 31; i++) ids.push((await create('owner', { branchId: isolated })).id);
    const first = json((await call('owner', 'GET', '/segments?limit=30')).text) as {
      items: Seg[];
      nextCursor: string | null;
    };
    expect(first.items).toHaveLength(30);
    expect(first.nextCursor).not.toBeNull();
    const seen = new Set(first.items.map((i) => i.id));
    expect(seen.size).toBe(30);
    const second = json(
      (await call('owner', 'GET', `/segments?limit=30&cursor=${first.nextCursor}`)).text,
    ) as { items: Seg[]; nextCursor: string | null };
    for (const i of second.items) expect(seen.has(i.id)).toBe(false);
    expect(codeOf(await call('owner', 'GET', '/segments?cursor=abc'))).toBe('400 BAD_REQUEST');
    const gone = await create('owner', { branchId: isolated });
    await patch('owner', gone, { status: 'archived' });
    const arch = json((await call('owner', 'GET', '/segments?status=archived&limit=50')).text) as {
      items: Seg[];
    };
    expect(arch.items.some((i) => i.id === gone.id)).toBe(true);
    expect(arch.items.every((i) => i.status === 'archived')).toBe(true);
    expect(ids).toHaveLength(31);
  });

  it('writes one segment.changed audit row per operation with ids and codes only', async () => {
    const label = uuidv7();
    const s = await create('owner', {
      branchId: A,
      name: `Tên bí mật ${label}`,
      filter: { tagIdsAny: [label] },
    });
    const updated = await patch('owner', s, { filterVersion: 1, filter: { tiers: ['vip'] } });
    const archived = await patch('owner', json(updated.text) as unknown as Seg, {
      status: 'archived',
    });
    await patch('owner', json(archived.text) as unknown as Seg, { status: 'active' });
    const rows = await audits(s.id);
    expect(rows.map((r) => r.after.change)).toEqual(['created', 'updated', 'archived', 'restored']);
    expect(rows[1]?.after.fieldCodes).toEqual(['tagIdsAny', 'tiers']);
    for (const r of rows)
      expect(Object.keys(r.after).sort()).toEqual(['branchId', 'change', 'fieldCodes']);
    const text = JSON.stringify(rows);
    expect(text).not.toContain('Tên bí mật');
    expect(text).not.toContain(label);
  });
});

// S18-06c (Q-86 (a)): v2 filters list customer ids; every id must be visible to the writer.
describe('segments HTTP: filter v2 customer id lists', () => {
  const cust = async (t = tenant, o: { merged?: string } = {}) => {
    const id = uuidv7();
    await withTenant(t, (tx) =>
      tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name, merged_into_id, merged_at)
        VALUES (${id}, ${t}, 'manual', 'Khach ' || ${id}, ${o.merged ?? null}::uuid,
          CASE WHEN ${o.merged ?? null}::uuid IS NULL THEN NULL ELSE now() END)`),
    );
    return id;
  };
  const assignTo = (customerId: string, userId: string) =>
    withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
        VALUES (${tenant}, ${customerId}, ${userId}, 'sale')`),
    );
  const segmentCount = () =>
    withTenant(tenant, async (tx) => {
      const { rows } = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM segments`,
      );
      return rows[0]!.n;
    });
  const rowOf = (id: string) =>
    withTenant(tenant, async (tx) => {
      const { rows } = await tx.execute<{ version: number; filter: unknown; fv: number }>(
        sql`SELECT version, filter, filter_version AS fv FROM segments WHERE id = ${id}::uuid`,
      );
      return rows[0]!;
    });
  const v2 = (filter: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    body({ filterVersion: 2, filter, ...extra });
  const post = (key: Key, b: unknown) => call(key, 'POST', '/segments', b);

  it('owner creates a v2 segment; ids are stored lowercase and never audited', async () => {
    const [a, b] = [await cust(), await cust()];
    const r = await post(
      'owner',
      v2({
        tiers: ['vip'],
        includeCustomerIds: [a.toUpperCase()],
        excludeCustomerIds: [b.toUpperCase()],
      }),
    );
    expect(r.status, r.text).toBe(201);
    const seg = json(r.text) as unknown as Seg;
    expect(seg.filterVersion).toBe(2);
    expect(seg.filter).toEqual({
      tiers: ['vip'],
      includeCustomerIds: [a],
      excludeCustomerIds: [b],
    });
    const rows = await audits(seg.id);
    expect(rows).toHaveLength(1);
    const after = rows[0]!.after;
    expect(Object.keys(after).sort()).toEqual(['branchId', 'change', 'fieldCodes']);
    expect(after.fieldCodes).toEqual(
      expect.arrayContaining(['name', 'tiers', 'includeCustomerIds', 'excludeCustomerIds']),
    );
    const text = JSON.stringify(after);
    expect(text).not.toContain(a);
    expect(text).not.toContain(b);
  });

  it('v1 create and patch are unchanged; a v1 body with id lists is 400', async () => {
    const s = await create('owner', { branchId: A });
    expect(s.filterVersion).toBe(1);
    const renamed = await patch('owner', s, { name: `Nhóm ${uuidv7()}` });
    expect(renamed.status, renamed.text).toBe(200);
    const a = await cust();
    expect(
      codeOf(await post('owner', body({ filter: { tiers: ['vip'], includeCustomerIds: [a] } }))),
    ).toBe('400 BAD_REQUEST');
  });

  it('answers 404 for an unknown, foreign-tenant or merged id, and writes nothing', async () => {
    const survivor = await cust();
    const merged = await cust(tenant, { merged: survivor });
    const foreign = await cust(otherTenant);
    const before = await segmentCount();
    for (const id of [uuidv7(), foreign, merged])
      for (const list of ['includeCustomerIds', 'excludeCustomerIds'])
        expect(
          codeOf(await post('owner', v2({ tiers: ['vip'], [list]: [id] }))),
          `${list} ${id}`,
        ).toBe('404 NOT_FOUND');
    expect(await segmentCount()).toBe(before);
  });

  it('limits the ids to the writer customer.view scope', async () => {
    const [mine, other] = [await cust(), await cust()];
    await assignTo(mine, actors.assigned.userId);
    const ok = await post('assigned', v2({ tiers: ['vip'], includeCustomerIds: [mine] }));
    expect(ok.status, ok.text).toBe(201);
    expect(
      codeOf(await post('assigned', v2({ tiers: ['vip'], includeCustomerIds: [other] }))),
    ).toBe('404 NOT_FOUND');
    expect(
      codeOf(await post('assigned', v2({ tiers: ['vip'], excludeCustomerIds: [mine, other] }))),
    ).toBe('404 NOT_FOUND');
    expect(codeOf(await post('noView', v2({ tiers: ['vip'], includeCustomerIds: [mine] })))).toBe(
      '404 NOT_FOUND',
    );
  });

  it('rejects malformed v2 filters with 400', async () => {
    const [a, b] = [await cust(), await cust()];
    const many = Array.from({ length: 201 }, () => uuidv7());
    for (const bad of [
      body({ filterVersion: 2, filter: { tiers: ['vip'], includeCustomerIds: many } }),
      body({ filterVersion: 2, filter: { tiers: ['vip'], includeCustomerIds: [a, a] } }),
      body({
        filterVersion: 2,
        filter: { tiers: ['vip'], includeCustomerIds: [a, b], excludeCustomerIds: [b] },
      }),
      body({
        filterVersion: 2,
        filter: { onlyIncluded: true, tiers: ['vip'], includeCustomerIds: [a] },
      }),
      body({ filterVersion: 2, filter: { includeCustomerIds: [a] } }),
      body({ filterVersion: 3, filter: { tiers: ['vip'] } }),
    ])
      expect(codeOf(await post('owner', bad))).toBe('400 BAD_REQUEST');
  });

  it('PATCH v1 to v2 adding ids bumps the version; a foreign id is 404 and leaves the row', async () => {
    const s = await create('owner', { branchId: A });
    const [a, foreign] = [await cust(), await cust(otherTenant)];
    const filter = { tiers: ['vip'], includeCustomerIds: [a] };
    const done = await patch('owner', s, { filterVersion: 2, filter });
    expect(done.status, done.text).toBe(200);
    const next = json(done.text) as unknown as Seg;
    expect(next.version).toBe(s.version + 1);
    expect(next.filterVersion).toBe(2);
    const before = await rowOf(s.id);
    const bad = await patch('owner', next, {
      filterVersion: 2,
      filter: { tiers: ['vip'], includeCustomerIds: [a], excludeCustomerIds: [foreign] },
    });
    expect(codeOf(bad)).toBe('404 NOT_FOUND');
    expect(await rowOf(s.id)).toEqual(before);
  });

  it('renaming a v2 segment skips the id check and audits only the name', async () => {
    const a = await cust();
    const s = json(
      (await post('owner', v2({ tiers: ['vip'], includeCustomerIds: [a] }))).text,
    ) as unknown as Seg;
    // The listed customer disappears from view: a rename must still pass.
    const survivor = await cust();
    await withTenant(tenant, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${survivor}::uuid, merged_at = now()
        WHERE id = ${a}::uuid`),
    );
    const renamed = await patch('owner', s, { name: `Nhóm ${uuidv7()}` });
    expect(renamed.status, renamed.text).toBe(200);
    const rows = await audits(s.id);
    expect(rows.at(-1)?.after.fieldCodes).toEqual(['name']);
  });

  it('a v2 segment used by a scheduled campaign cannot be changed', async () => {
    const a = await cust();
    const s = json(
      (await post('owner', v2({ tiers: ['vip'], includeCustomerIds: [a] }))).text,
    ) as unknown as Seg;
    await campaignOf(s, 'scheduled');
    expect(codeOf(await patch('owner', s, { name: 'Mới' }))).toBe('409 SEGMENT_IN_USE');
  });

  it('accepts the largest payload (200 + 200 ids, 20 + 20 tags) within the 32 KB check', async () => {
    const ids = Array.from({ length: 400 }, () => uuidv7());
    await withTenant(tenant, (tx) =>
      tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        SELECT u.id, ${tenant}::uuid, 'manual', 'Bulk ' || u.id
        FROM unnest(${sql.param(ids)}::uuid[]) AS u(id)`),
    );
    const tags = () => Array.from({ length: 20 }, () => uuidv7());
    const r = await post(
      'owner',
      v2({
        tagIdsAny: tags(),
        tagIdsNone: tags(),
        includeCustomerIds: ids.slice(0, 200),
        excludeCustomerIds: ids.slice(200),
      }),
    );
    expect(r.status, r.text).toBe(201);
  });
});
