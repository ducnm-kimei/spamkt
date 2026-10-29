// /api/users/:id/sessions (S1-09f) over HTTP: user.manage, complete-account scope, authority.
import { sessionListSchema, sessionSummarySchema } from '@spamkt/shared';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
  userSessions,
} from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  bindHost,
  call,
  codeOf,
  json,
  openSession,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Who = Awaited<ReturnType<typeof signedIn>>;
let server: Server;
let tenantId = '';
let foreign: Who;
const PEOPLE = {
  mgr: 0,
  sale: 0,
  target: 0,
  far: 0,
  multi: 0,
  strong: 0,
  owner: 0,
  admin: 0,
  disOwner: 0,
};
const people = {} as Record<keyof typeof PEOPLE, Who>;
const HOST = 'us-a.spa.localhost';
const get = (path: string, token?: string) => call(server, 'GET', HOST, path, token);
const del = (path: string, token?: string) => call(server, 'DELETE', HOST, path, token);
const live = (userId: string) =>
  withTenant(tenantId, async (tx) =>
    (await tx.select().from(userSessions).where(eq(userSessions.userId, userId)))
      .filter((r) => r.revokedAt === null)
      .map((r) => r.id)
      .sort(),
  );

beforeAll(async () => {
  tenantId = await createTestTenant('Spa user sessions A');
  const tenantB = await createTestTenant('Spa user sessions B');
  bindHost(HOST, tenantId);
  bindHost('us-b.spa.localhost', tenantB);
  foreign = await signedIn(tenantB, 'Hoa');
  const [b1, b2] = [uuidv7(), uuidv7()];
  for (const k of Object.keys(PEOPLE) as (keyof typeof people)[])
    people[k] = await signedIn(tenantId, k);
  const strongRole = uuidv7();
  const adminRole = uuidv7();
  await withTenant(tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, tenantId);
    await tx.insert(branches).values([
      { id: b1, tenantId, name: 'CS1' },
      { id: b2, tenantId, name: 'CS2' },
    ]);
    await tx.insert(roles).values([
      { id: strongRole, tenantId, name: 'Mạnh' },
      { id: adminRole, tenantId, name: 'Quản trị' },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId, roleId: strongRole, permissionKey: 'chat.view', scope: 'all' },
      { tenantId, roleId: adminRole, permissionKey: 'user.manage', scope: 'all' },
    ]);
    const at = (k: keyof typeof people, branchId: string | null, roleId: string) => ({
      tenantId,
      userId: people[k].userId,
      branchId,
      roleId,
    });
    await tx
      .insert(userBranchRoles)
      .values([
        at('mgr', b1, sys.manager),
        at('sale', b1, sys.sale),
        at('target', b1, sys.sale),
        at('far', b2, sys.sale),
        at('multi', b1, sys.sale),
        at('multi', b2, sys.sale),
        at('strong', b1, strongRole),
        at('owner', null, sys.owner),
        at('admin', null, adminRole),
        at('disOwner', null, sys.owner),
      ]);
    await tx
      .update(users)
      .set({ status: 'disabled', disabledAt: new Date() })
      .where(eq(users.id, people.disOwner.userId));
  });
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

const routes = (id: string, sid: string) =>
  [
    ['GET', `/users/${id}/sessions`],
    ['GET', `/users/${id}/sessions/${sid}`],
    ['DELETE', `/users/${id}/sessions/${sid}`],
    ['DELETE', `/users/${id}/sessions`],
  ] as const;
const run = (method: 'GET' | 'DELETE', path: string, token?: string) =>
  call(server, method, HOST, path, token);

describe('/api/users/:id/sessions', () => {
  it('lists and shows the live sessions of a covered target; no-store; no secrets', async () => {
    const t = people.target;
    const second = await openSession(tenantId, t.userId);
    const reply = await get(`/users/${t.userId}/sessions`, people.mgr.token);
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const list = sessionListSchema.parse(json(reply.text));
    expect(list.items.map((s) => [s.id, s.isCurrent])).toEqual([
      [second.sid, false],
      [t.sid, false],
    ]);
    expect(reply.text).not.toMatch(/token|digest|hash/i);
    const one = await get(`/users/${t.userId}/sessions/${t.sid}`, people.mgr.token);
    expect(sessionSummarySchema.parse(json(one.text)).id).toBe(t.sid);
    expect((await get(`/users/${t.userId}/sessions?limit=1`, people.mgr.token)).status).toBe(200);
    expect(codeOf(await get(`/users/${t.userId}/sessions?limit=0`, people.mgr.token))).toBe(
      '400 BAD_REQUEST',
    );
    // A session id is bound to the target: another user's id is 404 under this target.
    expect(
      codeOf(await get(`/users/${t.userId}/sessions/${people.sale.sid}`, people.mgr.token)),
    ).toBe('404 NOT_FOUND');
    expect(
      codeOf(await del(`/users/${t.userId}/sessions/${people.sale.sid}`, people.mgr.token)),
    ).toBe('404 NOT_FOUND');
    expect(await live(people.sale.userId)).toEqual([people.sale.sid]);
  });

  it.each([
    ['GET list', 0],
    ['GET one', 1],
    ['DELETE one', 2],
    ['DELETE all', 3],
  ])(
    '%s: 401 anonymous, 403 without user.manage, 404 outside scope / partial / other tenant',
    async (_n, i) => {
      const id = (u: Who) => u.userId;
      const t = people.target;
      const at = (userId: string, sid: string, token?: string) => {
        const [method, path] = routes(userId, sid)[i]!;
        return run(method, path, token);
      };
      expect(codeOf(await at(id(t), t.sid))).toBe('401 AUTH_UNAUTHENTICATED');
      expect(codeOf(await at(id(t), t.sid, people.sale.token))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await at(id(people.far), people.far.sid, people.mgr.token))).toBe(
        '404 NOT_FOUND',
      );
      expect(codeOf(await at(id(people.multi), people.multi.sid, people.mgr.token))).toBe(
        '404 NOT_FOUND',
      );
      expect(codeOf(await at(id(foreign), foreign.sid, people.mgr.token))).toBe('404 NOT_FOUND');
      expect(codeOf(await at(id(foreign), foreign.sid, people.owner.token))).toBe('404 NOT_FOUND');
      expect(await live(people.far.userId)).toEqual([people.far.sid]);
      expect(await live(people.multi.userId)).toEqual([people.multi.sid]);
    },
  );

  it('marks the own current session when an administrator lists their own account', async () => {
    const a = people.owner;
    const list = sessionListSchema.parse(
      json((await get(`/users/${a.userId}/sessions`, a.token)).text),
    );
    expect(list.items.map((s) => [s.id, s.isCurrent])).toEqual([[a.sid, true]]);
    const one = await get(`/users/${a.userId}/sessions/${a.sid}`, a.token);
    expect(sessionSummarySchema.parse(json(one.text)).isCurrent).toBe(true);
    expect(codeOf(await get(`/users/${a.userId}/sessions?limit=0`, a.token))).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('refuses stronger targets with 403 ROLE_ESCALATION (owner, disabled owner, extra permission)', async () => {
    for (const [actor, target] of [
      [people.mgr, people.strong],
      [people.admin, people.owner],
      [people.admin, people.disOwner],
    ] as const) {
      for (let i = 0; i < 4; i++) {
        const [method, path] = routes(target.userId, target.sid)[i]!;
        expect(codeOf(await run(method, path, actor.token))).toBe('403 ROLE_ESCALATION');
      }
      expect(await live(target.userId)).toEqual([target.sid]);
    }
  });

  it('revokes one session: the target token fails on its next request, others keep working', async () => {
    const t = people.target;
    const second = await openSession(tenantId, t.userId);
    const reply = await del(`/users/${t.userId}/sessions/${second.sid}`, people.mgr.token);
    expect(reply.status).toBe(204);
    expect(codeOf(await get('/me/sessions', second.token))).toBe('401 AUTH_UNAUTHENTICATED');
    expect((await get('/me/sessions', t.token)).status).toBe(200);
    // No longer live: 404 like GET.
    expect(codeOf(await del(`/users/${t.userId}/sessions/${second.sid}`, people.mgr.token))).toBe(
      '404 NOT_FOUND',
    );
  });

  it('revokes all sessions of the target; an owner may do it to a disabled owner', async () => {
    const t = people.target;
    await openSession(tenantId, t.userId);
    const reply = await del(`/users/${t.userId}/sessions`, people.mgr.token);
    expect(reply.status).toBe(204);
    expect(await live(t.userId)).toEqual([]);
    expect(codeOf(await get('/me/sessions', t.token))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(await live(people.mgr.userId)).toEqual([people.mgr.sid]);
    const d = people.disOwner;
    expect((await del(`/users/${d.userId}/sessions`, people.owner.token)).status).toBe(204);
    expect(await live(d.userId)).toEqual([]);
    expect(codeOf(await get('/users/not-a-uuid/sessions', people.owner.token))).toBe(
      '400 BAD_REQUEST',
    );
  });
});
