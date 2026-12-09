// S16-09a: POST /branches/:branchId/resources/bulk over real HTTP (same fixture as resources-http).
// S4-05d (US-BKG-02; permissions.md §7.2 item 3, §7.3, §8; CLAUDE.md invariants 1, 2, 3, 8):
// /branches/:branchId/resources over real HTTP. booking.settings over the branch (a manager of
// branch A on branch B, another tenant's, malformed ids: the same 404; Sale: 403). 100 active at
// most per branch, names unique among active in any case, optimistic version, RESOURCE_IN_USE
// only for future occupying appointments and live holds, one `resource.changed` audit row per
// change with ids and codes only (never a name).
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { type Permission, resourceSchema } from '@spamkt/shared';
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
    managerRole = ids.manager;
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

let managerRole = '';
const bulk = (key: Key, branch: string, counts: unknown) =>
  call(key, 'POST', `${base(branch)}/bulk`, typeof counts === 'object' ? { counts } : counts);
const itemsOf = (text: string) => resourceSchema.array().parse(json(text).items);
/** A fresh branch of tenant A so each case counts its own rows and audits. */
async function freshBranch(): Promise<string> {
  const id = uuidv7();
  await withTenant(ta, (tx) =>
    tx.insert(branches).values({ id, tenantId: ta, name: `Fresh ${suffix()}` }),
  );
  await withTenant(ta, (tx) =>
    tx
      .insert(userBranchRoles)
      .values({ tenantId: ta, userId: actors.mgrA.userId, roleId: mgrRole(), branchId: id }),
  );
  return id;
}
const mgrRole = () => managerRole;
const auditCount = async (branch: string) =>
  (await audits(ta)).filter((r) => r.after.branchId === branch).length;

describe('POST /branches/:branchId/resources/bulk', () => {
  it('creates the missing resources, names by kind, one audit each; a repeat changes nothing', async () => {
    const br = await freshBranch();
    const r = await bulk('owner', br, { room: 3, bed: 2 });
    expect(r.status, r.text).toBe(201);
    expect(r.headers['cache-control']).toBe('no-store');
    const items = itemsOf(r.text);
    expect(items.map((i) => i.name).sort()).toEqual(
      ['Giường 1', 'Giường 2', 'Phòng 1', 'Phòng 2', 'Phòng 3'].sort(),
    );
    for (const i of items) expect(i).toMatchObject({ capacity: 1, status: 'active', branchId: br });
    expect(await auditCount(br)).toBe(5);
    const again = await bulk('owner', br, { room: 3, bed: 2 });
    expect(again.status).toBe(201);
    expect(itemsOf(again.text)).toHaveLength(5);
    expect(await auditCount(br)).toBe(5);
    const mgr = await bulk('mgrA', br, { machine: 1 });
    expect(mgr.status, mgr.text).toBe(201);
    expect(itemsOf(mgr.text)).toHaveLength(6);
  });

  it('picks the smallest free number, ignoring case', async () => {
    const br = await freshBranch();
    expect((await created('owner', br, { name: 'phòng 1' })).branchId).toBe(br);
    const r = await bulk('owner', br, { room: 2 });
    expect(r.status, r.text).toBe(201);
    expect(
      itemsOf(r.text)
        .map((i) => i.name)
        .sort(),
    ).toEqual(['Phòng 2', 'phòng 1']);
  });

  it('archives the newest unused resources and keeps one in use', async () => {
    const br = await freshBranch();
    const made = itemsOf((await bulk('owner', br, { room: 3 })).text);
    const oldest = [...made].sort((a, b) => (a.id < b.id ? -1 : 1));
    const keep = oldest[0]!;
    const r = await bulk('owner', br, { room: 1 });
    expect(r.status, r.text).toBe(201);
    expect(itemsOf(r.text).map((i) => i.id)).toEqual([keep.id]);
    const list = await call('owner', 'GET', `${base(br)}?includeArchived=true`);
    expect(itemsOf(list.text).filter((i) => i.status === 'archived')).toHaveLength(2);
  });

  it('RESOURCE_IN_USE: not enough unused resources rolls everything back', async () => {
    // occupy() books on branch A, so this case works on A and on the machine kind only.
    const busy = await created('owner', A, { kind: 'machine' });
    await occupy(busy.id, { status: 'confirmed', hours: 24 });
    const before = await auditCount(A);
    const r = await bulk('owner', A, { machine: 0, bed: 1 });
    expect(codeOf(r)).toBe('409 RESOURCE_IN_USE');
    const list = itemsOf((await call('owner', 'GET', base(A))).text);
    expect(list.filter((i) => i.kind === 'bed')).toHaveLength(0); // rolled back
    expect(list.find((i) => i.id === busy.id)?.status).toBe('active');
    expect(await auditCount(A)).toBe(before);
    const spare = await created('owner', A, { kind: 'machine' });
    const ok = await bulk('owner', A, { machine: 1 });
    expect(ok.status, ok.text).toBe(201);
    const machines = itemsOf(ok.text).filter((i) => i.kind === 'machine');
    expect(machines.map((i) => i.id)).toEqual([busy.id]);
    expect(spare.id).not.toBe(busy.id);
  });

  it('RESOURCE_LIMIT_REACHED: a total over 100 creates nothing', async () => {
    const br = await freshBranch();
    const r = await bulk('owner', br, { room: 100, bed: 1 });
    expect(codeOf(r)).toBe('409 RESOURCE_LIMIT_REACHED');
    expect(itemsOf((await call('owner', 'GET', base(br))).text)).toHaveLength(0);
    expect(await auditCount(br)).toBe(0);
  });

  it.each<[string, unknown]>([
    ['empty body', {}],
    ['empty counts', { counts: {} }],
    ['negative', { counts: { room: -1 } }],
    ['over 100', { counts: { room: 101 } }],
    ['fraction', { counts: { room: 1.5 } }],
    ['unknown kind', { counts: { sofa: 1 } }],
    ['extra key', { counts: { room: 1 }, extra: 1 }],
  ])('400 for %s, no audit', async (_, body) => {
    const br = await freshBranch();
    const r = await bulk('owner', br, body);
    expect(codeOf(r), r.text).toBe('400 BAD_REQUEST');
    expect(await auditCount(br)).toBe(0);
  });

  it('four cases: allowed, 403 without the permission, 404 outside the scope, 404 other tenant', async () => {
    const br = await freshBranch();
    expect((await bulk('settingsA', A, { bed: 0 })).status).toBe(201);
    expect((await bulk('mgrA', br, { machine: 1 })).status).toBe(201);
    expect(codeOf(await bulk('saleA', A, { room: 1 }))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await bulk('mgrA', B, { room: 1 }),
      await bulk('settingsA', B, { room: 1 }),
      await bulk('ownerT2', A, { room: 1 }),
      await call('owner', 'POST', `${base('not-a-uuid')}/bulk`, { counts: { room: 1 } }),
      await bulk('owner', uuidv7(), { room: 1 }),
    ];
    for (const reply of misses) expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
    const bare = (text: string) => ({ ...problemOf(text), instance: undefined });
    for (const reply of misses) expect(bare(reply.text)).toEqual(bare(misses[0]!.text));
  });

  it('audits ids and codes only, never a name', async () => {
    const br = await freshBranch();
    await created('owner', br, { name: `Rieng ${MARKER}` });
    const r = await bulk('owner', br, { room: 2, bed: 1 });
    expect(r.status, r.text).toBe(201);
    const rows = (await audits(ta)).filter((x) => x.after.branchId === br);
    expect(rows).toHaveLength(3);
    expect(rows.slice(1).map((x) => x.after)).toEqual([
      { branchId: br, fieldCodes: ['name', 'kind', 'capacity'] },
      { branchId: br, fieldCodes: ['name', 'kind', 'capacity'] },
    ]);
    expect(JSON.stringify(rows)).not.toContain(MARKER);
    expect(logs.join('\n')).not.toContain(MARKER);
    const arch = await bulk('owner', br, { room: 0 });
    expect(arch.status, arch.text).toBe(201);
    const after = (await audits(ta)).filter((x) => x.after.branchId === br);
    expect(after.slice(3).map((x) => x.after.fieldCodes)).toEqual([['status'], ['status']]);
  });
});
