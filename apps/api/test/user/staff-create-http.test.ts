// POST /api/users (S1-13f) over HTTP: the four authorization cases, escalation, quota (+ race),
// duplicate identifier, cross-tenant ids, activation end to end, 503 on a bad link origin with no
// user created, no token in audit/outbox, the new user visible through GET /api/users/:id.
import { sql } from 'drizzle-orm';
import { staffCreateResponseSchema, staffSchema } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  branches,
  plans,
  rolePermissions,
  roles,
  subscriptions,
  userBranchRoles,
} from '../../src/db/schema/index.js';
import { StaffCreateService } from '../../src/modules/user/staff-create.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import {
  closeDatabase,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  json,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createBareTenant } from '../support/bare-tenant-fixture.js';

const HOST = 'sc-a.spa.localhost';
const PLAIN = 'sc-plain.example.test';
const HOST_Q = 'sc-q.spa.localhost';
const PASSWORD = 'Mật khẩu mới 67890';
type Who = Awaited<ReturnType<typeof signedIn>>;
interface Tenant {
  id: string;
  b1: string;
  b2: string;
  sys: Awaited<ReturnType<typeof seedSystemRoles>>;
  exportRole: string;
  owner: Who;
  mgr: Who;
  sale: Who;
}
let server: Server;
let a: Tenant;
let q: Tenant;
let foreign: Tenant;

async function tenant(name: string, host: string | undefined, quota: number): Promise<Tenant> {
  const id = await createBareTenant(name);
  if (host !== undefined) bindHost(host, id);
  const [owner, mgr, sale] = await Promise.all(
    ['Chu', 'Quan ly', 'Le tan'].map((n) => signedIn(id, n)),
  );
  const [b1, b2, exportRole, planId] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  await withPlatform((tx) =>
    tx.insert(plans).values({
      id: planId,
      code: `sh_${planId.slice(-12)}`,
      name: 'P',
      maxBranches: 9,
      maxUsers: 99,
    }),
  );
  await withPlatformTenant(id, (tx) =>
    tx.insert(subscriptions).values({ tenantId: id, planId, branchQuota: 9, userQuota: quota }),
  );
  const sys = await withTenant(id, async (tx) => {
    const s = await seedSystemRoles(tx, id);
    await tx.insert(branches).values([
      { id: b1, tenantId: id, name: 'CS1' },
      { id: b2, tenantId: id, name: 'CS2' },
    ]);
    await tx.insert(roles).values({ id: exportRole, tenantId: id, name: 'Xuat' });
    await tx.insert(rolePermissions).values({
      tenantId: id,
      roleId: exportRole,
      permissionKey: 'customer.export',
      scope: 'branch',
    });
    await tx.insert(userBranchRoles).values([
      { tenantId: id, userId: owner!.userId, branchId: null, roleId: s.owner },
      { tenantId: id, userId: mgr!.userId, branchId: b1, roleId: s.manager },
      { tenantId: id, userId: sale!.userId, branchId: b1, roleId: s.sale },
    ]);
    return s;
  });
  return { id, b1, b2, sys, exportRole, owner: owner!, mgr: mgr!, sale: sale! };
}

let seq = 0;
const body = (t: Tenant, over: Record<string, unknown> = {}) => ({
  fullName: 'Nhan vien moi',
  email: `new${++seq}-${uuidv7().slice(-8)}@spa.vn`,
  assignments: [{ branchId: t.b1, roleId: t.sys.sale }],
  ...over,
});
const post = (payload: unknown, token?: string, host = HOST) =>
  send(server.port, 'POST', `${host}:${server.port}`, '/users', {
    body: JSON.stringify(payload),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const getUser = (id: string, token: string) =>
  send(server.port, 'GET', `${HOST}:${server.port}`, `/users/${id}`, {
    lines: [['authorization', `Bearer ${token}`]],
  });
const consume = (token: string) =>
  send(server.port, 'POST', `${HOST}:${server.port}`, '/auth/credential-token/consume', {
    body: JSON.stringify({ token, newPassword: PASSWORD }),
  });
const login = (identifier: string) =>
  send(server.port, 'POST', `${HOST}:${server.port}`, '/auth/login', {
    body: JSON.stringify({ identifier, password: PASSWORD }),
  });
const count = (t: Tenant) =>
  withTenant(t.id, async (tx) => {
    const r = await tx.execute(sql`SELECT count(*)::int AS n FROM users`);
    return (r.rows[0] as { n: number }).n;
  });

/** Every row a creation may leave behind, plus the quota counter and the live count. */
const footprint = (t: Tenant) =>
  withTenant(t.id, async (tx) => {
    const r = await tx.execute(sql`SELECT
      (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM user_branch_roles) AS assignments,
      (SELECT count(*)::int FROM user_credential_tokens) AS tokens,
      (SELECT used_users FROM subscriptions) AS used,
      (SELECT count(*)::int FROM users WHERE status <> 'disabled') AS live`);
    return r.rows[0] as {
      users: number;
      assignments: number;
      tokens: number;
      used: number;
      live: number;
    };
  });

beforeAll(async () => {
  a = await tenant('Spa staff create http A', HOST, 50);
  bindHost(PLAIN, a.id);
  q = await tenant('Spa staff create http Q', HOST_Q, 4); // 3 live users, one free slot
  foreign = await tenant('Spa staff create http F', undefined, 50);
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('POST /api/users', () => {
  it('four cases: 401, 403 without user.manage, 201 in scope, 400 on a bad body', async () => {
    expect(codeOf(await post(body(a)))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await post(body(a), a.sale.token))).toBe('403 PERMISSION_DENIED');
    expect((await post(body(a), a.mgr.token)).status).toBe(201);
    expect((await post(body(a), a.owner.token)).status).toBe(201);
    for (const bad of [
      body(a, { assignments: [] }),
      body(a, { email: undefined }),
      body(a, { status: 'active' }),
      body(a, { tenantId: a.id }),
      body(a, { password: 'x' }),
    ]) {
      expect(codeOf(await post(bad, a.mgr.token))).toBe('400 BAD_REQUEST');
    }
  });

  it('answers 201 no-store with the staff projection and a fragment-only link; visible via GET', async () => {
    const reply = await post(body(a), a.mgr.token);
    expect([reply.status, reply.headers['cache-control']]).toEqual([201, 'no-store']);
    const out = staffCreateResponseSchema.parse(json(reply.text));
    expect(out.user.status).toBe('invited');
    const url = new URL(out.activation.link);
    expect(url.origin).toBe(`http://${HOST}:${server.port}`);
    expect(url.pathname).toBe('/kich-hoat');
    expect(url.search).toBe('');
    expect(url.hash.length).toBe(44);
    const seen = await getUser(out.user.id, a.mgr.token);
    expect(staffSchema.parse(json(seen.text))).toEqual(out.user);
  });

  it('refuses escalation (403) and out-of-scope or foreign ids (404)', async () => {
    const t = (assignments: unknown) => post(body(a, { assignments }), a.mgr.token);
    expect(codeOf(await t([{ branchId: a.b1, roleId: a.exportRole }]))).toBe('403 ROLE_ESCALATION');
    expect(codeOf(await t([{ branchId: a.b1, roleId: a.sys.owner }]))).toBe('403 ROLE_ESCALATION');
    expect(codeOf(await t([{ branchId: null, roleId: a.sys.owner }]))).toBe('404 NOT_FOUND');
    expect(codeOf(await t([{ branchId: a.b2, roleId: a.sys.sale }]))).toBe('404 NOT_FOUND');
    expect(codeOf(await t([{ branchId: foreign.b1, roleId: a.sys.sale }]))).toBe('404 NOT_FOUND');
    expect(codeOf(await t([{ branchId: a.b1, roleId: foreign.sys.sale }]))).toBe('404 NOT_FOUND');
  });

  it('409 USER_IDENTIFIER_TAKEN for a duplicate, allowed in another tenant', async () => {
    const email = `dup-${uuidv7().slice(-8)}@spa.vn`;
    expect((await post(body(a, { email }), a.owner.token)).status).toBe(201);
    const before = await footprint(a);
    expect(codeOf(await post(body(a, { email }), a.owner.token))).toBe('409 USER_IDENTIFIER_TAKEN');
    const after = await footprint(a);
    expect(after).toEqual({ ...before, used: after.live });
    expect(after.used).toBe(before.live);
    const other = await send(server.port, 'POST', `${HOST_Q}:${server.port}`, '/users', {
      body: JSON.stringify(body(q, { email })),
      lines: [['authorization', `Bearer ${q.owner.token}`]],
    });
    expect(other.status).toBe(201);
  });

  it('quota: a race on the last slot has one winner; then 409 USER_QUOTA_EXCEEDED', async () => {
    const r = await tenant('Spa staff create http R', 'sc-r.spa.localhost', 4);
    const go = (t: Who) =>
      send(server.port, 'POST', `sc-r.spa.localhost:${server.port}`, '/users', {
        body: JSON.stringify(body(r)),
        lines: [['authorization', `Bearer ${t.token}`]],
      });
    const before = await footprint(r);
    const codes = (await Promise.all([go(r.owner), go(r.mgr)])).map((x) => x.status).sort();
    expect(codes).toEqual([201, 409]);
    // Exactly one winner's rows; the loser left no user, assignment or token.
    const won = await footprint(r);
    expect(won).toEqual({
      users: before.users + 1,
      assignments: before.assignments + 1,
      tokens: before.tokens + 1,
      used: 4,
      live: 4,
    });
    expect(codeOf(await go(r.owner))).toBe('409 USER_QUOTA_EXCEEDED');
    expect(await footprint(r)).toEqual(won);
  });

  it('a failing read-back still answers 201 with the link and a minimal projection; the user exists', async () => {
    const service = server.app.get(StaffCreateService);
    const spy = vi.spyOn(service, 'readCreated').mockRejectedValue(new Error('read failed'));
    try {
      const payload = body(a, { email: undefined, phone: '0912 000 111' });
      const reply = await post(payload, a.mgr.token);
      expect(reply.status).toBe(201);
      const out = staffCreateResponseSchema.parse(json(reply.text));
      expect(out.user).toMatchObject({
        status: 'invited',
        phone: '+84912000111',
        email: null,
        fullName: payload.fullName,
      });
      expect(new URL(out.activation.link).hash.length).toBe(44);
      spy.mockRestore();
      expect(staffSchema.parse(json((await getUser(out.user.id, a.mgr.token)).text)).id).toBe(
        out.user.id,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('the read-back is tenant-wide: a stale narrower scope cannot turn the answer into a 500', async () => {
    // The manager sees branch 1 only; the request-time scope is never used for the read-back.
    const out = staffCreateResponseSchema.parse(json((await post(body(a), a.mgr.token)).text));
    expect(out.user.memberships).toHaveLength(1);
    expect(out.user.hasHiddenMemberships).toBe(false);
    const service = server.app.get(StaffCreateService);
    const row = await service.readCreated(a.id, out.user.id);
    expect(row?.id).toBe(out.user.id);
  });

  it('503 and NO user when the link origin is not allowed (http outside localhost)', async () => {
    const before = await count(a);
    expect(codeOf(await post(body(a), a.owner.token, PLAIN))).toBe('503 SERVICE_UNAVAILABLE');
    expect(await count(a)).toBe(before);
  });

  it('activation end to end: consume the link, log in, status active; no token in audit or outbox', async () => {
    const payload = body(a);
    const out = staffCreateResponseSchema.parse(json((await post(payload, a.mgr.token)).text));
    const token = out.activation.link.split('#')[1]!;
    expect((await login(payload.email)).status).toBe(401);
    expect((await consume(token)).status).toBe(204);
    expect((await login(payload.email)).status).toBe(200);
    expect(staffSchema.parse(json((await getUser(out.user.id, a.mgr.token)).text)).status).toBe(
      'active',
    );
    const dump = await withTenant(a.id, async (tx) =>
      JSON.stringify([
        (await tx.execute(sql`SELECT * FROM audit_logs`)).rows,
        (await tx.execute(sql`SELECT * FROM outbox_events`)).rows,
      ]),
    );
    expect(dump).not.toContain(token);
  });
});
