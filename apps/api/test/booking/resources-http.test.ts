// S4-05d (US-BKG-02; permissions.md §7.2 item 3, §7.3, §8; CLAUDE.md invariants 1, 2, 3, 8):
// /branches/:branchId/resources over real HTTP. booking.settings over the branch (a manager of
// branch A on branch B, another tenant's, malformed ids: the same 404; Sale: 403). 100 active at
// most per branch, names unique among active in any case, optimistic version, RESOURCE_IN_USE
// only for future occupying appointments and live holds, one `resource.changed` audit row per
// change with ids and codes only (never a name).
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { BOOKING_RESOURCE_MAX_PER_BRANCH, type Permission, resourceSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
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

type Key = 'owner' | 'mgrA' | 'saleA' | 'settingsA' | 'ownerT2';
const MARKER = `Bi mat ${uuidv7().slice(-8)}`;
const logs: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let A: string;
let B: string;
let F: string;
let actors: Record<Key, SignedIn>;
const hostOf: Record<string, string> = {};
const HOST = { a: `res-${uuidv7()}.spa.localhost`, b: `res-b-${uuidv7()}.spa.localhost` };

const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(server.port, method, `${key === 'ownerT2' ? HOST.b : HOST.a}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const suffix = () => uuidv7().slice(-8);
const base = (branch: string) => `/branches/${branch}/resources`;
const problemOf = (text: string) => {
  const b = json(text);
  delete b.requestId;
  return b;
};
async function created(key: Key, branch: string, extra: Record<string, unknown> = {}) {
  const reply = await call(key, 'POST', base(branch), {
    name: `Phong ${suffix()}`,
    kind: 'room',
    ...extra,
  });
  expect(reply.status, reply.text).toBe(201);
  return resourceSchema.parse(json(reply.text));
}
const audits = (tenantId: string, objectId?: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ objectId: string; after: Record<string, unknown> }>(
      sql`SELECT object_id::text AS "objectId", after FROM audit_logs
      WHERE action = 'resource.changed'
        AND (${objectId ?? null}::uuid IS NULL OR object_id = ${objectId ?? null}::uuid)
      ORDER BY created_at, id`,
    );
    return rows;
  });
const patch = (key: Key, branch: string, id: string, body: Record<string, unknown>) =>
  call(key, 'PATCH', `${base(branch)}/${id}`, body);

/** An appointment (and optionally a live proposal hold) on `resourceId`, inserted as spa_app. */
async function occupy(
  resourceId: string,
  o: { status: string; hours: number; hold?: 'live' | 'released' | 'expired' },
) {
  const appt = uuidv7();
  const cust = uuidv7();
  const svc = uuidv7();
  const user = actors.owner.userId;
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id,tenant_id,primary_branch_id,source)
      VALUES (${cust},${ta},${A},'manual')`);
    await tx.execute(sql`INSERT INTO services (id,tenant_id,name,duration_minutes)
      VALUES (${svc},${ta},${`Dv ${suffix()}`},60)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id,branch_id,service_id)
      VALUES (${ta},${A},${svc})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id,branch_id,user_id)
      VALUES (${ta},${A},${user}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
      performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${appt},${ta},${cust},${A},${svc},${user},${resourceId},
        now() + make_interval(hours => ${o.hours}),
        now() + make_interval(hours => ${o.hours}) + interval '1 hour',
        now() + make_interval(hours => ${o.hours}) + interval '1 hour',${o.status},'staff',${user})`);
    if (o.hold !== undefined) {
      const expires = o.hold === 'expired' ? sql`interval '1 second'` : sql`interval '1 hour'`;
      await tx.execute(sql`INSERT INTO appointment_holds (id,tenant_id,kind,appointment_id,
        branch_id,resource_id,performer_user_id,starts_at,ends_at,blocked_until,expires_at)
        VALUES (${uuidv7()},${ta},'proposal',${appt},${A},${resourceId},${user},
          now() + interval '5 hours',now() + interval '6 hours',now() + interval '6 hours',
          now() + ${expires})`);
      if (o.hold === 'released')
        await tx.execute(sql`UPDATE appointment_holds SET released_at = now()
          WHERE appointment_id = ${appt}`);
    }
  });
}

beforeAll(async () => {
  [ta, tb] = [await createTestTenant(), await createTestTenant()];
  Object.assign(hostOf, { [HOST.a]: ta, [HOST.b]: tb });
  const keys: Key[] = ['owner', 'mgrA', 'saleA', 'settingsA', 'ownerT2'];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys)
    entries.push([key, await signedIn(key === 'ownerT2' ? tb : ta, `Staff ${key}`)]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B, F] = [uuidv7(), uuidv7(), uuidv7()];
  await withTenant(ta, (tx) =>
    tx.insert(branches).values([
      { id: A, tenantId: ta, name: 'Branch A' },
      { id: B, tenantId: ta, name: 'Branch B' },
    ]),
  );
  const roleId = uuidv7();
  await withTenant(ta, async (tx) => {
    await tx.insert(roles).values({ id: roleId, tenantId: ta, name: `Vai ${roleId}` });
    await tx.insert(rolePermissions).values({
      tenantId: ta,
      roleId,
      permissionKey: 'booking.settings' satisfies Permission,
      scope: 'branch',
    });
    const ids = await seedSystemRoles(tx, ta);
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrA', ids.manager, A],
      ['saleA', ids.sale, A],
      ['settingsA', roleId, A],
    ];
    for (const [key, role, branchId] of plan)
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: actors[key].userId, roleId: role, branchId });
  });
  await withTenant(tb, async (tx) => {
    await tx.insert(branches).values({ id: F, tenantId: tb, name: 'Other' });
    const ids = await seedSystemRoles(tx, tb);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tb, userId: actors.ownerT2.userId, roleId: ids.owner, branchId: null });
  });
  const app = await createApp(
    config,
    createLogger('debug', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hostOf[(req.headers.host ?? '').split(':')[0]!] ?? ta,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('/branches/:branchId/resources', () => {
  it('four cases: allowed, 403 without the permission, 404 outside the scope, 404 other tenant', async () => {
    const own = await created('mgrA', A, { name: MARKER });
    expect(own).toMatchObject({ branchId: A, status: 'active', capacity: 1, version: 1 });
    for (const key of ['owner', 'mgrA', 'settingsA'] as const) {
      const list = await call(key, 'GET', base(A));
      expect(list.status, `${key} ${list.text}`).toBe(200);
      expect(list.headers['cache-control']).toBe('no-store');
      expect((json(list.text).items as { id: string }[]).map((i) => i.id)).toContain(own.id);
    }
    expect((await created('settingsA', A)).branchId).toBe(A);
    expect((await created('owner', B)).branchId).toBe(B);
    // Sale: 403 on every route.
    const mine = { name: 'X', kind: 'room' };
    expect(codeOf(await call('saleA', 'GET', base(A)))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call('saleA', 'POST', base(A), mine))).toBe('403 PERMISSION_DENIED');
    const sp = await patch('saleA', A, own.id, { version: 1, capacity: 2 });
    expect(codeOf(sp)).toBe('403 PERMISSION_DENIED');
    // Manager of A on branch B, another tenant's branch/resource, malformed ids: the same 404.
    const other = await created('owner', B);
    const misses = [
      await call('mgrA', 'GET', base(B)),
      await call('mgrA', 'POST', base(B), mine),
      await patch('mgrA', B, other.id, { version: 1, capacity: 2 }),
      await call('settingsA', 'GET', base(B)),
      await call('ownerT2', 'GET', base(A)),
      await call('ownerT2', 'POST', base(A), mine),
      await patch('ownerT2', A, own.id, { version: 1, capacity: 2 }),
      await call('owner', 'GET', base('not-a-uuid')),
      await call('owner', 'GET', base(uuidv7())),
      await patch('owner', A, uuidv7(), { version: 1, capacity: 2 }),
      await patch('owner', A, 'not-a-uuid', { version: 1, capacity: 2 }),
      await patch('owner', A, other.id, { version: 1, capacity: 2 }), // a resource of branch B
    ];
    for (const reply of misses) expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
    const bare = (text: string) => ({ ...problemOf(text), instance: undefined });
    for (const reply of misses) expect(bare(reply.text)).toEqual(bare(misses[0]!.text));
    const t2 = await call('ownerT2', 'GET', base(F));
    expect(t2.status).toBe(200);
    expect(t2.text).not.toContain(MARKER);
  });

  it('lists sorted by kind, name, id and hides archived unless asked', async () => {
    const bt = uuidv7();
    await withTenant(ta, (tx) => tx.insert(branches).values({ id: bt, tenantId: ta, name: 'S' }));
    const m = await created('owner', bt, { name: 'Zeta', kind: 'machine' });
    const r2 = await created('owner', bt, { name: 'beta', kind: 'room' });
    const r1 = await created('owner', bt, { name: 'Alpha', kind: 'room' });
    const b1 = await created('owner', bt, { name: 'Giuong', kind: 'bed' });
    const idsOf = async (q = '') =>
      (
        (json((await call('owner', 'GET', `${base(bt)}${q}`)).text).items as { id: string }[]) ?? []
      ).map((i) => i.id);
    expect(await idsOf()).toEqual([b1.id, m.id, r1.id, r2.id]);
    expect((await patch('owner', bt, r1.id, { version: 1, status: 'archived' })).status).toBe(200);
    expect(await idsOf()).toEqual([b1.id, m.id, r2.id]);
    expect(await idsOf('?includeArchived=true')).toHaveLength(4);
    expect((await call('owner', 'GET', `${base(bt)}?includeArchived=maybe`)).status).toBe(400);
  });

  it('rejects bad bodies with 400 and leaves no audit row', async () => {
    const before = (await audits(ta)).length;
    for (const body of [
      {},
      { name: 'X' },
      { name: 'X', kind: 'sofa' },
      { name: 'X', kind: 'room', capacity: 21 },
      { name: 'X', kind: 'room', extra: 1 },
    ])
      expect((await call('owner', 'POST', base(A), body)).status).toBe(400);
    const r = await created('owner', A);
    expect((await patch('owner', A, r.id, { version: 1 })).status).toBe(400);
    expect((await patch('owner', A, r.id, { capacity: 3 })).status).toBe(400);
    expect((await audits(ta)).length).toBe(before + 1);
  });

  it('names are unique among active resources of a branch in any case; other branches may reuse', async () => {
    const name = `Phong ${suffix()}`;
    const first = await created('owner', A, { name });
    const dup = await call('owner', 'POST', base(A), { name: name.toUpperCase(), kind: 'bed' });
    expect(codeOf(dup)).toBe('409 RESOURCE_NAME_TAKEN');
    expect((await created('owner', B, { name })).branchId).toBe(B);
    const other = await created('owner', A);
    expect(codeOf(await patch('owner', A, other.id, { version: 1, name }))).toBe(
      '409 RESOURCE_NAME_TAKEN',
    );
    // Archived frees the name; restoring while an active twin exists is refused.
    expect((await patch('owner', A, first.id, { version: 1, status: 'archived' })).status).toBe(
      200,
    );
    await created('owner', A, { name });
    expect(codeOf(await patch('owner', A, first.id, { version: 2, status: 'active' }))).toBe(
      '409 RESOURCE_NAME_TAKEN',
    );
  });

  it('optimistic version: a stale write is 409, no audit row', async () => {
    const r = await created('owner', A);
    const ok = await patch('owner', A, r.id, { version: 1, capacity: 3, name: 'Moi' });
    expect(resourceSchema.parse(json(ok.text))).toMatchObject({ version: 2, capacity: 3 });
    const stale = await patch('owner', A, r.id, { version: 1, capacity: 4 });
    expect(codeOf(stale)).toBe('409 VERSION_CONFLICT');
    expect(await audits(ta, r.id)).toHaveLength(2);
    // Nothing changed: 200, version kept, no audit.
    const same = await patch('owner', A, r.id, { version: 2, capacity: 3 });
    expect(resourceSchema.parse(json(same.text)).version).toBe(2);
    expect(await audits(ta, r.id)).toHaveLength(2);
  });

  it('caps active resources at 100 per branch; archiving one frees a slot; restore re-checks', async () => {
    const bc = uuidv7();
    await withTenant(ta, (tx) => tx.insert(branches).values({ id: bc, tenantId: ta, name: 'Cap' }));
    const made: string[] = [];
    for (let i = 0; i < BOOKING_RESOURCE_MAX_PER_BRANCH; i += 1)
      made.push((await created('owner', bc, { name: `R${i}` })).id);
    const full = await call('owner', 'POST', base(bc), { name: 'Over', kind: 'room' });
    expect(codeOf(full)).toBe('409 RESOURCE_LIMIT_REACHED');
    expect((await patch('owner', bc, made[0]!, { version: 1, status: 'archived' })).status).toBe(
      200,
    );
    const again = await created('owner', bc, { name: 'Over' });
    expect(again.status).toBe('active');
    const restore = await patch('owner', bc, made[0]!, { version: 2, status: 'active' });
    expect(codeOf(restore)).toBe('409 RESOURCE_LIMIT_REACHED');
    // Two creates racing for the last slot: exactly one 201.
    await patch('owner', bc, made[1]!, { version: 1, status: 'archived' });
    const race = await Promise.all(
      [1, 2].map((i) => call('owner', 'POST', base(bc), { name: `Race${i}`, kind: 'bed' })),
    );
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
  }, 120_000);

  it('the cap holds when racing creates spell the branch id in upper and lower case', async () => {
    const bu = uuidv7();
    await withTenant(ta, async (tx) => {
      await tx.insert(branches).values({ id: bu, tenantId: ta, name: 'Case' });
      // 99 active rows straight in SQL (spa_app, RLS): one slot left.
      await tx.execute(sql`INSERT INTO resources (id, tenant_id, branch_id, name, kind, capacity)
        SELECT gen_random_uuid(), ${ta}::uuid, ${bu}::uuid, 'Seed ' || g, 'room', 1
        FROM generate_series(1, ${BOOKING_RESOURCE_MAX_PER_BRANCH - 1}::int) AS g`);
    });
    const race = await Promise.all(
      [bu.toUpperCase(), bu.toLowerCase()].map((branch, i) =>
        call('owner', 'POST', base(branch), { name: `Case${i}`, kind: 'bed' }),
      ),
    );
    expect(race.map((r) => r.status).sort(), race.map((r) => r.text).join('\n')).toEqual([
      201, 409,
    ]);
    expect(race.map(codeOf)).toContain('409 RESOURCE_LIMIT_REACHED');
    const active = await withTenant(ta, (tx) =>
      tx.execute<{ n: number }>(sql`SELECT count(*)::int AS "n" FROM resources
        WHERE branch_id = ${bu}::uuid AND status = 'active'`),
    );
    expect(active.rows[0]!.n).toBe(BOOKING_RESOURCE_MAX_PER_BRANCH);
  });

  it('RESOURCE_IN_USE: future occupying appointments and live holds block archive and kind change', async () => {
    for (const status of ['pending', 'confirmed', 'checked_in', 'in_progress']) {
      const r = await created('owner', A);
      await occupy(r.id, { status, hours: 24 });
      expect(codeOf(await patch('owner', A, r.id, { version: 1, status: 'archived' }))).toBe(
        '409 RESOURCE_IN_USE',
      );
      expect(codeOf(await patch('owner', A, r.id, { version: 1, kind: 'bed' }))).toBe(
        '409 RESOURCE_IN_USE',
      );
      // Capacity (and name) may change while in use.
      const cap = await patch('owner', A, r.id, { version: 1, capacity: 2 });
      expect(cap.status, cap.text).toBe(200);
    }
    const held = await created('owner', A);
    await occupy(held.id, { status: 'cancelled', hours: 24, hold: 'live' });
    expect(codeOf(await patch('owner', A, held.id, { version: 1, status: 'archived' }))).toBe(
      '409 RESOURCE_IN_USE',
    );
    expect((await audits(ta, held.id)).length).toBe(1);
  });

  it('does not block on past appointments, cancelled or rejected ones, released or expired holds', async () => {
    const cases: [string, Parameters<typeof occupy>[1]][] = [
      ['past', { status: 'confirmed', hours: -48 }],
      ['cancelled', { status: 'cancelled', hours: 24 }],
      ['rejected', { status: 'rejected', hours: 24 }],
      ['released hold', { status: 'cancelled', hours: 24, hold: 'released' }],
      ['expired hold', { status: 'cancelled', hours: 24, hold: 'expired' }],
    ];
    for (const [label, o] of cases) {
      const r = await created('owner', A);
      await occupy(r.id, o);
      if (o.hold === 'expired') await new Promise((done) => setTimeout(done, 1500));
      const reply = await patch('owner', A, r.id, { version: 1, kind: 'bed', status: 'archived' });
      expect(reply.status, `${label} ${reply.text}`).toBe(200);
    }
  });

  it('audits ids and codes only: no name, one row per successful write', async () => {
    const r = await created('owner', A, { name: `Rieng ${MARKER}` });
    await patch('owner', A, r.id, { version: 1, name: `Moi ${MARKER}`, status: 'archived' });
    await call('owner', 'POST', base(A), { name: 'bad', kind: 'sofa' });
    const rows = await audits(ta, r.id);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.after).toEqual({ branchId: A, fieldCodes: ['name', 'kind', 'capacity'] });
    expect(rows[1]!.after).toEqual({ branchId: A, fieldCodes: ['name', 'status'] });
    expect(JSON.stringify(rows)).not.toContain(MARKER);
    expect(logs.join('\n')).not.toContain(MARKER);
  });
});
