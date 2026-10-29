// POST /api/users/:id/{disable,enable,unlock} (S1-09g) over HTTP: user.manage, complete-account
// scope, authority, instant token death, final-owner races. Real server, Compose Postgres/Redis.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  userCredentials,
  users,
  userSessions,
} from '../../src/db/schema/index.js';
import { createSession } from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken, signAccessToken } from '../../src/modules/auth/token.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  bindHost,
  call,
  codeOf,
  config,
  openSession,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Who = Awaited<ReturnType<typeof signedIn>>;
type Action = 'disable' | 'enable' | 'unlock';
type Status = 'active' | 'disabled' | 'invited';
const ACTIONS: Action[] = ['disable', 'enable', 'unlock'];
const HOST = 'usec-a.spa.localhost';
let server: Server;
let tenantId = '';
let foreign: Who;
let sys: Awaited<ReturnType<typeof seedSystemRoles>>;
let strongRole = '';
let adminRole = '';
let b1 = '';
let b2 = '';
const names = ['mgr', 'sale', 'far', 'multi', 'strong', 'owner', 'admin', 'disOwner'] as const;
const people = {} as Record<(typeof names)[number], Who>;

const post = (host: string, id: string, action: string, token?: string) =>
  call(server, 'POST', host, `/users/${id}/${action}`, token);
const act = (id: string, action: string, token?: string) => post(HOST, id, action, token);
const me = (token: string) => call(server, 'GET', HOST, '/me/sessions', token);
const statusOf = (userId: string, tid = tenantId) =>
  withTenant(tid, async (tx) => {
    const [row] = await tx.select({ s: users.status }).from(users).where(eq(users.id, userId));
    return row?.s;
  });
const hasRole = (tid: string, userId: string, branchId: string | null, roleId: string) =>
  withTenant(tid, (tx) =>
    tx.insert(userBranchRoles).values({ tenantId: tid, userId, branchId, roleId }),
  );
const setStatus = (userId: string, status: Status) =>
  withTenant(tenantId, (tx) =>
    tx
      .update(users)
      .set({ status, disabledAt: status === 'disabled' ? new Date() : null })
      .where(eq(users.id, userId)),
  );
/** A fresh Sale at branch 1 (inside the manager's scope) in the given status. */
async function target(status: Status = 'active'): Promise<Who> {
  const who = await signedIn(tenantId, 'Target');
  await hasRole(tenantId, who.userId, b1, sys.sale);
  if (status !== 'active') await setStatus(who.userId, status);
  return who;
}
const lockCredential = (userId: string) =>
  withTenant(tenantId, (tx) =>
    tx.insert(userCredentials).values({
      tenantId,
      userId,
      passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA',
      failedCount: 5,
      lockedUntil: new Date(Date.now() + 3_600_000),
      lockoutLevel: 2,
    }),
  );
const credential = (userId: string) =>
  withTenant(tenantId, async (tx) => {
    const [r] = await tx.select().from(userCredentials).where(eq(userCredentials.userId, userId));
    return [r?.failedCount, r?.lockedUntil, r?.lockoutLevel];
  });
const liveSessions = (userId: string) =>
  withTenant(tenantId, async (tx) =>
    (await tx.select().from(userSessions).where(eq(userSessions.userId, userId))).filter(
      (r) => r.revokedAt === null,
    ),
  );

/** A session whose refresh token the test keeps (openSession discards it). */
async function withRefresh(userId: string) {
  const refresh = generateRefreshToken();
  const s = await withTenant(tenantId, (tx) =>
    createSession(
      tx,
      { userId, refreshTokenDigest: refresh.digest },
      {
        idleSeconds: config.auth!.refreshIdleTtlSeconds,
        absoluteSeconds: config.auth!.refreshAbsoluteTtlSeconds,
      },
    ),
  );
  const token = await signAccessToken(config.auth!, {
    tid: tenantId,
    sub: userId,
    sid: s.sessionId,
  });
  return { token, refresh: refresh.token };
}
const refresh = (cookie: string) =>
  send(server.port, 'POST', `${HOST}:${server.port}`, '/auth/refresh', {
    lines: [['cookie', `spa_refresh=${cookie}`]],
  });

beforeAll(async () => {
  tenantId = await createTestTenant('Spa user security A');
  const tenantB = await createTestTenant('Spa user security B');
  bindHost(HOST, tenantId);
  bindHost('usec-b.spa.localhost', tenantB);
  foreign = await signedIn(tenantB, 'Hoa');
  for (const k of names) people[k] = await signedIn(tenantId, k);
  [b1, b2, strongRole, adminRole] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    sys = await seedSystemRoles(tx, tenantId);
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
  });
  await hasRole(tenantId, people.mgr.userId, b1, sys.manager);
  await hasRole(tenantId, people.sale.userId, b1, sys.sale);
  await hasRole(tenantId, people.far.userId, b2, sys.sale);
  await hasRole(tenantId, people.multi.userId, b1, sys.sale);
  await hasRole(tenantId, people.multi.userId, b2, sys.sale);
  await hasRole(tenantId, people.strong.userId, b1, strongRole);
  await hasRole(tenantId, people.owner.userId, null, sys.owner);
  await hasRole(tenantId, people.admin.userId, null, adminRole);
  await hasRole(tenantId, people.disOwner.userId, null, sys.owner);
  await setStatus(people.disOwner.userId, 'disabled');
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe.each(ACTIONS)('POST /api/users/:id/%s', (action) => {
  const ready = () => target(action === 'enable' ? 'disabled' : 'active');
  it('401 anonymous, 403 without user.manage, 404 outside scope / partial / other tenant, 400 bad id', async () => {
    const t = await ready();
    expect(codeOf(await act(t.userId, action))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await act(t.userId, action, people.sale.token))).toBe('403 PERMISSION_DENIED');
    for (const [actor, victim] of [
      [people.mgr, people.far],
      [people.mgr, people.multi],
      [people.mgr, foreign],
      [people.owner, foreign],
    ] as const) {
      expect(codeOf(await act(victim.userId, action, actor.token))).toBe('404 NOT_FOUND');
    }
    expect(codeOf(await act(uuidv7(), action, people.owner.token))).toBe('404 NOT_FOUND');
    expect(codeOf(await act('not-a-uuid', action, people.owner.token))).toBe('400 BAD_REQUEST');
    expect(await statusOf(people.far.userId)).toBe('active');
    expect(await statusOf(people.multi.userId)).toBe('active');
    expect(await statusOf(t.userId)).toBe(action === 'enable' ? 'disabled' : 'active');
  });

  it('204 no-store with an empty body for a covered target (manager and owner)', async () => {
    for (const actor of [people.mgr, people.owner]) {
      const t = await ready();
      const reply = await act(t.userId, action, actor.token);
      expect(reply.status).toBe(204);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.text).toBe('');
    }
  });

  it('403 ROLE_ESCALATION against a stronger target', async () => {
    const owner = action === 'enable' ? people.disOwner : people.owner;
    const cases = [
      [people.mgr, people.strong],
      [people.admin, owner],
    ] as const;
    for (const [actor, victim] of cases) {
      expect(codeOf(await act(victim.userId, action, actor.token))).toBe('403 ROLE_ESCALATION');
    }
    expect(await statusOf(people.owner.userId)).toBe('active');
    expect(await statusOf(people.strong.userId)).toBe('active');
    expect(await statusOf(people.disOwner.userId)).toBe('disabled');
  });
});

describe('disable / enable', () => {
  it('disable kills the target access token at once and refresh is refused', async () => {
    const t = await target();
    const s = await withRefresh(t.userId);
    expect((await me(s.token)).status).toBe(200);
    expect((await me(t.token)).status).toBe(200);
    expect((await act(t.userId, 'disable', people.mgr.token)).status).toBe(204);
    expect(await statusOf(t.userId)).toBe('disabled');
    expect(codeOf(await me(s.token))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await me(t.token))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await refresh(s.refresh))).toBe('401 AUTH_REFRESH_INVALID');
    expect(await liveSessions(t.userId)).toEqual([]);
    expect((await me(people.mgr.token)).status).toBe(200);
  });

  it('enable keeps old sessions dead: the target needs a fresh session', async () => {
    const t = await target();
    const s = await withRefresh(t.userId);
    await act(t.userId, 'disable', people.mgr.token);
    expect((await act(t.userId, 'enable', people.mgr.token)).status).toBe(204);
    expect(await statusOf(t.userId)).toBe('active');
    expect(codeOf(await me(s.token))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await refresh(s.refresh))).toBe('401 AUTH_REFRESH_INVALID');
    expect(await liveSessions(t.userId)).toEqual([]);
    expect((await me((await openSession(tenantId, t.userId)).token)).status).toBe(200);
  });

  it('repeated status is 409 STATUS_UNCHANGED, an invited user 409 USER_NOT_ACTIVATED', async () => {
    const t = await target();
    expect(codeOf(await act(t.userId, 'enable', people.mgr.token))).toBe('409 STATUS_UNCHANGED');
    await act(t.userId, 'disable', people.mgr.token);
    expect(codeOf(await act(t.userId, 'disable', people.mgr.token))).toBe('409 STATUS_UNCHANGED');
    const invited = await target('invited');
    for (const action of ['disable', 'enable'])
      expect(codeOf(await act(invited.userId, action, people.mgr.token))).toBe(
        '409 USER_NOT_ACTIVATED',
      );
    expect(await statusOf(invited.userId)).toBe('invited');
  });

  it('enable refuses a phone already held by another active user with 409 IDENTIFIER_IN_USE', async () => {
    const t = await target('disabled');
    const rival = await target();
    const [held] = await withTenant(tenantId, (tx) =>
      tx.select({ phone: users.phoneE164 }).from(users).where(eq(users.id, t.userId)),
    );
    await withTenant(tenantId, (tx) =>
      tx.update(users).set({ phoneE164: held!.phone }).where(eq(users.id, rival.userId)),
    );
    expect(codeOf(await act(t.userId, 'enable', people.mgr.token))).toBe('409 IDENTIFIER_IN_USE');
    expect(await statusOf(t.userId)).toBe('disabled');
  });
});

describe('unlock', () => {
  it('clears the lock but neither activates a disabled user nor touches sessions', async () => {
    const t = await target('disabled');
    await lockCredential(t.userId);
    expect((await act(t.userId, 'unlock', people.mgr.token)).status).toBe(204);
    expect(await credential(t.userId)).toEqual([0, null, 0]);
    expect(await statusOf(t.userId)).toBe('disabled');
    const live = await target();
    await lockCredential(live.userId);
    expect((await act(live.userId, 'unlock', people.mgr.token)).status).toBe(204);
    expect((await me(live.token)).status).toBe(200);
    expect((await act(live.userId, 'unlock', people.mgr.token)).status).toBe(204); // idempotent
  });
});

describe('final owner over HTTP', () => {
  async function twoOwners(name: string) {
    const tid = await createTestTenant(name);
    const host = `${name.replaceAll(' ', '-').toLowerCase()}.spa.localhost`;
    bindHost(host, tid);
    const [a, b] = [await signedIn(tid, 'A'), await signedIn(tid, 'B')];
    await withTenant(tid, async (tx) => {
      const roleSet = await seedSystemRoles(tx, tid);
      await tx.insert(userBranchRoles).values(
        [a, b].map((o) => ({
          tenantId: tid,
          userId: o.userId,
          branchId: null,
          roleId: roleSet.owner,
        })),
      );
    });
    const owners = async () => {
      const states = await Promise.all([a, b].map((o) => statusOf(o.userId, tid)));
      return states.filter((s) => s === 'active').length;
    };
    return { host, tid, a, b, owners };
  }

  it('two owners disabling each other: exactly one 204, the loser is 403 or 409 LAST_OWNER', async () => {
    const { host, a, b, owners } = await twoOwners('Spa final owner cross');
    const codes = (
      await Promise.all([
        post(host, b.userId, 'disable', a.token),
        post(host, a.userId, 'disable', b.token),
      ])
    ).map(codeOf);
    expect(codes.filter((c) => c === '204')).toHaveLength(1);
    // The loser either lost its own session/active status first (403) or hit the guard (409).
    expect(['403 PERMISSION_DENIED', '409 LAST_OWNER', '401 AUTH_UNAUTHENTICATED']).toContain(
      codes.find((c) => c !== '204'),
    );
    expect(await owners()).toBe(1);
  });

  it('self disable / unlock is 409 SELF_TARGET for an owner, with no audit row and no change', async () => {
    const { host, tid, a, owners } = await twoOwners('Spa final owner self');
    const audits = () =>
      withTenant(tid, async (tx) => {
        const r = await tx.execute(sql`SELECT count(*)::int AS n FROM audit_logs`);
        return (r.rows[0] as { n: number }).n;
      });
    const before = await audits();
    for (const action of ['disable', 'unlock'])
      expect(codeOf(await post(host, a.userId, action, a.token))).toBe('409 SELF_TARGET');
    expect(await audits()).toBe(before);
    expect(await owners()).toBe(2);
  });
});
