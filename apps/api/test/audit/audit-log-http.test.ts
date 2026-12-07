// GET /api/audit-logs over HTTP (S1-23a): the authorization cases (401, 403 for a role without
// audit.view, a branch-scoped audit.view that grants nothing, 200 for owner and an `all` custom
// role), tenant isolation, cursor pages without gaps or repeats, filters, the 90-day window, no
// sensitive value in the answer, and partition pruning of the window.
import { auditLogListResponseSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  json,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOST_A = 'al-a.spa.localhost';
const HOST_B = 'al-b.spa.localhost';
const HOST_C = 'al-c.spa.localhost';
type Who = Awaited<ReturnType<typeof signedIn>>;
let server: Server;
let tenantA = '';
let tenantB = '';
let tenantC = '';
let ownerC: Who;
let owner: Who, manager: Who, viewer: Who, branchViewer: Who, ownerB: Who;
const objectA = uuidv7();
const customerObjectA = uuidv7();
const PHONE = '+84901234567';

const get = (path: string, token?: string, host = HOST_A) =>
  send(server.port, 'GET', `${host}:${server.port}`, path, {
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const page = async (path: string, who: Who = owner) =>
  auditLogListResponseSchema.parse(json((await get(path, who.token)).text));

/** An outbox event and its audit row (created_at is the server's now(): spa_app cannot set it). */
async function seedRow(
  tx: Tx,
  tenantId: string,
  v: {
    action?: string;
    actorId?: string;
    actorKind?: 'user' | 'customer';
    objectId?: string;
    before?: unknown;
    after?: unknown;
    requestId?: string;
  } = {},
) {
  const id = uuidv7();
  const action = v.action ?? 'role.updated';
  await tx.execute(
    sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
        VALUES (${id}::uuid, ${tenantId}::uuid, ${action}, 1, '{}'::jsonb)`,
  );
  await tx.execute(sql`
    INSERT INTO audit_logs (id, tenant_id, outbox_event_id, actor_kind, actor_id, action,
                            object_type, object_id, before, after, ip, device, request_id)
    VALUES (${id}::uuid, ${tenantId}::uuid, ${id}::uuid, ${v.actorKind ?? 'user'}, ${v.actorId ?? uuidv7()}::uuid,
            ${action}, 'role', ${v.objectId ?? uuidv7()}::uuid,
            ${JSON.stringify(v.before ?? { name: 'changed' })}::jsonb,
            ${JSON.stringify(v.after ?? { nameChanged: true })}::jsonb,
            '203.0.113.7', 'mobile', ${v.requestId ?? null}::uuid)`);
  return id;
}

beforeAll(async () => {
  tenantA = await createTestTenant('Spa audit http A');
  tenantB = await createTestTenant('Spa audit http B');
  bindHost(HOST_A, tenantA);
  bindHost(HOST_B, tenantB);
  tenantC = await createTestTenant('Spa audit http C');
  bindHost(HOST_C, tenantC);
  ownerC = await signedIn(tenantC, 'Chu C');
  await withTenant(tenantC, async (tx) => {
    const s = await seedSystemRoles(tx, tenantC);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tenantC, userId: ownerC.userId, branchId: null, roleId: s.owner });
  });
  [owner, manager, viewer, branchViewer, ownerB] = await Promise.all([
    signedIn(tenantA, 'Chu Audit'),
    signedIn(tenantA, 'Quan ly'),
    signedIn(tenantA, 'Xem nhat ky'),
    signedIn(tenantA, 'Nhat ky chi nhanh'),
    signedIn(tenantB, 'Chu B'),
  ]);
  await withTenant(tenantA, async (tx) => {
    const s = await seedSystemRoles(tx, tenantA);
    const all = uuidv7();
    const branch = uuidv7();
    await tx.insert(roles).values([
      { id: all, tenantId: tenantA, name: 'Nhat ky all' },
      { id: branch, tenantId: tenantA, name: 'Nhat ky branch' },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId: tenantA, roleId: all, permissionKey: 'audit.view', scope: 'all' },
      // Not grantable through the API; stored here to prove it grants nothing.
      { tenantId: tenantA, roleId: branch, permissionKey: 'audit.view', scope: 'branch' },
    ]);
    await tx.insert(userBranchRoles).values(
      (
        [
          [owner, s.owner],
          [manager, s.manager],
          [viewer, all],
          [branchViewer, branch],
        ] as const
      ).map(([u, roleId]) => ({ tenantId: tenantA, userId: u.userId, branchId: null, roleId })),
    );
    await seedRow(tx, tenantA, {
      action: 'user.updated',
      actorId: owner.userId,
      objectId: objectA,
    });
    // A customer UUID may coincide with a staff UUID; it must never pick up the staff name.
    await seedRow(tx, tenantA, {
      action: 'customer.clinical_viewed',
      actorKind: 'customer',
      actorId: owner.userId,
      objectId: customerObjectA,
    });
    for (let i = 0; i < 5; i += 1) await seedRow(tx, tenantA);
    // Rows that must never leak a value, whatever an older writer stored.
    await seedRow(tx, tenantA, {
      action: 'customer.phone_viewed',
      before: { phone: PHONE, token: 'Bearer abc.def.ghi', note: 'Di ung thuoc, da nhay cam' },
      after: { nested: { cookie: 'zpsid=SECRET value' }, count: 3, flag: true },
    });
  });
  await withTenant(tenantB, async (tx) => {
    const s = await seedSystemRoles(tx, tenantB);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tenantB, userId: ownerB.userId, branchId: null, roleId: s.owner });
    await seedRow(tx, tenantB, { action: 'role.deleted' });
  });
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /api/audit-logs', () => {
  it('four cases: 401, 403 without audit.view, 403 for branch scope, 200 for owner and an all role', async () => {
    expect(codeOf(await get('/audit-logs'))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await get('/audit-logs', manager.token))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await get('/audit-logs', branchViewer.token))).toBe('403 PERMISSION_DENIED');
    const reply = await get('/audit-logs', owner.token);
    expect([reply.status, reply.headers['cache-control']]).toEqual([200, 'no-store']);
    expect((await page('/audit-logs', viewer)).items.length).toBeGreaterThan(0);
  });

  it('is isolated per tenant: the other tenant sees only its own rows, and a foreign object id finds nothing', async () => {
    const mine = await page('/audit-logs');
    expect(mine.items.some((i) => i.action === 'role.deleted')).toBe(false);
    const theirs = auditLogListResponseSchema.parse(
      json((await get('/audit-logs', ownerB.token, HOST_B)).text),
    );
    expect(theirs.items.map((i) => i.action)).toEqual(['role.deleted']);
    expect((await page(`/audit-logs?objectId=${uuidv7()}`)).items).toEqual([]);
    // A token of tenant A on host B is not accepted.
    expect((await get('/audit-logs', owner.token, HOST_B)).status).toBe(401);
  });

  it('orders newest first and pages by cursor without gaps or repeats', async () => {
    const all = await page('/audit-logs?limit=100');
    expect(all.items).toHaveLength(8);
    const times = all.items.map((i) => i.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 10; n += 1) {
      const p: Awaited<ReturnType<typeof page>> = await page(
        `/audit-logs?limit=3${cursor === null ? '' : `&cursor=${cursor}`}`,
      );
      seen.push(...p.items.map((i) => i.id));
      cursor = p.nextCursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual(all.items.map((i) => i.id));
  });

  it('filters by actor, action, object and window; shows the actor name', async () => {
    const byActor = await page(`/audit-logs?actorId=${owner.userId}`);
    expect(byActor.items).toHaveLength(2);
    expect(byActor.items.find((i) => i.actor.kind === 'user')).toMatchObject({
      action: 'user.updated',
      objectId: objectA,
      actor: { kind: 'user', id: owner.userId, name: 'Chu Audit' },
    });
    expect(byActor.items.find((i) => i.actor.kind === 'customer')).toMatchObject({
      action: 'customer.clinical_viewed',
      objectId: customerObjectA,
      actor: { kind: 'customer', id: owner.userId, name: null },
      ip: null,
      device: null,
    });
    const foreign = await get(`/audit-logs?objectId=${customerObjectA}`, ownerB.token, HOST_B);
    expect(foreign.status).toBe(200);
    expect(auditLogListResponseSchema.parse(json(foreign.text)).items).toEqual([]);
    expect((await page('/audit-logs?action=role.updated')).items).toHaveLength(5);
    expect((await page(`/audit-logs?objectType=role&objectId=${objectA}`)).items).toHaveLength(1);
    const now = Date.now();
    const inside = `from=${new Date(now - 3_600_000).toISOString()}&to=${new Date(now + 60_000).toISOString()}`;
    expect((await page(`/audit-logs?${inside}`)).items).toHaveLength(8);
    const later = `from=${new Date(now + 3_600_000).toISOString()}&to=${new Date(now + 7_200_000).toISOString()}`;
    expect((await page(`/audit-logs?${later}`)).items).toEqual([]);
  });

  it('rejects a window over 90 days, from after to, unknown parameters and a bad cursor with 400', async () => {
    const day = 86_400_000;
    const to = new Date();
    const iso = (ms: number) => new Date(ms).toISOString();
    for (const q of [
      `from=${iso(to.getTime() - 91 * day)}&to=${to.toISOString()}`,
      `from=${iso(to.getTime() - 100 * day)}`,
      `from=${to.toISOString()}&to=${iso(to.getTime() - day)}`,
      'tenantId=x',
      'limit=0',
      'limit=101',
      'actorId=nope',
      'action=Bad%20Action',
      'cursor=not-a-cursor',
    ]) {
      expect(codeOf(await get(`/audit-logs?${q}`, owner.token)), q).toBe('400 BAD_REQUEST');
    }
    const edge = `from=${iso(to.getTime() - 90 * day)}&to=${to.toISOString()}`;
    expect((await get(`/audit-logs?${edge}`, owner.token)).status).toBe(200);
  });

  it('never returns a phone, token, cookie or free text, whatever the stored row holds', async () => {
    const reply = await get('/audit-logs?action=customer.phone_viewed', owner.token);
    const text = reply.text;
    for (const secret of [PHONE, 'abc.def', 'SECRET', 'Di ung', 'nhay cam', 'zpsid']) {
      expect(text).not.toContain(secret);
    }
    const [row] = auditLogListResponseSchema.parse(json(text)).items;
    expect(row?.before).toEqual({ phone: 'changed', token: 'changed', note: 'changed' });
    expect(row?.after).toEqual({ nested: { cookie: 'changed' }, count: 3, flag: true });
  });

  it('pages by cursor alone across a sliding default window, and refuses a different window', async () => {
    const first = await page('/audit-logs?limit=3');
    expect(first.nextCursor).not.toBeNull();
    await new Promise((r) => setTimeout(r, 30)); // the default "now" moves on between requests
    const second = await page(`/audit-logs?limit=100&cursor=${first.nextCursor}`);
    const all = await page('/audit-logs?limit=100');
    expect([...first.items, ...second.items].map((i) => i.id)).toEqual(all.items.map((i) => i.id));
    const other = new Date(Date.now() - 86_400_000).toISOString();
    expect(
      codeOf(await get(`/audit-logs?cursor=${first.nextCursor}&from=${other}`, owner.token)),
    ).toBe('400 BAD_REQUEST');
  });

  it('answers 400, not 500, for a cursor holding an impossible date', async () => {
    const bad = (t: string) => Buffer.from(t).toString('base64url');
    for (const c of [
      `2026-02-31T10:00:00.000000Z|${uuidv7()}|1793500000000|1793586400000`,
      `0000-01-01T00:00:00.000000Z|${uuidv7()}|1793500000000|1793586400000`,
      `2026-11-01T24:00:00.000000Z|${uuidv7()}|1793500000000|1793586400000`,
    ]) {
      expect(codeOf(await get(`/audit-logs?cursor=${bad(c)}`, owner.token)), c).toBe(
        '400 BAD_REQUEST',
      );
    }
  });

  it('answers 200 for a request id that is not a standard UUID version', async () => {
    const odd = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    await withTenant(tenantC, (tx) => seedRow(tx, tenantC, { requestId: odd }));
    const reply = await get('/audit-logs', ownerC.token, HOST_C);
    expect(reply.status).toBe(200);
    expect(auditLogListResponseSchema.parse(json(reply.text)).items[0]?.requestId).toBe(odd);
  });

  it('scans only the partitions overlapping the window', async () => {
    const plan = await withTenant(tenantA, async (tx) => {
      const { rows } = await tx.execute(sql`EXPLAIN (COSTS OFF)
        SELECT id FROM audit_logs a
         WHERE a.created_at >= now() - interval '1 day' AND a.created_at < now()
         ORDER BY a.created_at DESC, a.id DESC LIMIT 51`);
      return rows.map((r) => Object.values(r)[0] as string).join('\n');
    });
    const parts = new Set(plan.match(/audit_logs_y\d{4}m\d{2}/g));
    expect(parts.size).toBeGreaterThan(0);
    expect(parts.size).toBeLessThanOrEqual(2);
  });
});
