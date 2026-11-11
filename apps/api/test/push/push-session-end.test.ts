// S3-14b (US-PUSH-02; brainstorm §2 direction B): every way a session ends deletes the push
// subscriptions of exactly the sessions it revoked, in the revoking transaction. Real server, real
// sessions, Compose Postgres/Redis; devices are seeded through POST /api/push/subscriptions with the
// token of their own session, and rows are counted by session as spa_app (RLS on). No push service.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pushDeviceListSchema } from '@spamkt/shared';
import { branches, userBranchRoles, userCredentials, users } from '../../src/db/schema/index.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { createSession } from '../../src/modules/auth/sessions.repository.js';
import { sweepCutOffSessions } from '../../src/modules/auth/tenant-suspension.consumer.js';
import { generateRefreshToken, signAccessToken } from '../../src/modules/auth/token.service.js';
import { deleteSessionPushSubscriptions } from '../../src/modules/push/push-subscriptions.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import { createProvisionedTenant } from '../support/provisioned-tenant-fixture.js';
import {
  bindHost,
  config,
  json,
  openSession,
  type Server,
  type SignedIn,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOST = 'pse-a.spa.localhost';
const OTHER_HOST = 'pse-b.spa.localhost';
const OLD = 'Mật khẩu cũ 12345';
const NEW = 'Mật khẩu mới 67890';
const auth = config.auth!;
let server: Server;
let tenantId = '';
let otherTenant = '';
let branch = '';
let sale = '';
let owner: SignedIn;
let foreign: SignedIn; // another tenant's user and device: never touched
let hash = '';

interface Live extends SignedIn {
  readonly refresh: string;
}
interface World {
  readonly a: { userId: string; email: string };
  readonly a1: Live;
  readonly a2: Live;
  readonly b1: Live;
}

const point = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return e.getPublicKey().toString('base64url');
};
const subscription = () => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
  keys: { p256dh: point(), auth: randomBytes(16).toString('base64url') },
});
const request = (
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  token?: string,
  body?: unknown,
  host = HOST,
  cookie?: string,
): Promise<Reply> =>
  send(server.port, method, `${host}:${server.port}`, path, {
    body: body === undefined ? null : JSON.stringify(body),
    lines: [
      ...(token === undefined ? [] : [['authorization', `Bearer ${token}`] as [string, string]]),
      ...(cookie === undefined ? [] : [['cookie', `spa_refresh=${cookie}`] as [string, string]]),
    ],
  });
const register = async (who: SignedIn, host = HOST) => {
  const reply = await request(
    'POST',
    '/push/subscriptions',
    who.token,
    {
      subscription: subscription(),
    },
    host,
  );
  return reply;
};
const seed = async (who: SignedIn, host = HOST) => {
  const reply = await register(who, host);
  expect(reply.status).toBe(200);
};

/** A session with a known refresh token (POST /auth/refresh can rotate and replay it). */
async function session(tid: string, userId: string): Promise<Live> {
  const refresh = generateRefreshToken();
  const s = await withTenant(tid, (tx) =>
    createSession(
      tx,
      { userId, refreshTokenDigest: refresh.digest },
      { idleSeconds: auth.refreshIdleTtlSeconds, absoluteSeconds: auth.refreshAbsoluteTtlSeconds },
    ),
  );
  const token = await signAccessToken(auth, { tid, sub: userId, sid: s.sessionId });
  return { userId, sid: s.sessionId, token, refresh: refresh.token };
}

/** Active Sale A (password OLD) with sessions A1, A2; Sale B with B1; one device per session. */
async function world(): Promise<World> {
  const make = async (name: string) => {
    const userId = uuidv7();
    const email = `${userId}@spa.vn`;
    await withTenant(tenantId, async (tx) => {
      await tx
        .insert(users)
        .values({ id: userId, tenantId, fullName: name, email, status: 'active' });
      await tx.insert(userCredentials).values({ tenantId, userId, passwordHash: hash });
      await tx.insert(userBranchRoles).values({ tenantId, userId, branchId: branch, roleId: sale });
    });
    return { userId, email };
  };
  const a = await make('A');
  const b = await make('B');
  const w = {
    a,
    a1: await session(tenantId, a.userId),
    a2: await session(tenantId, a.userId),
    b1: await session(tenantId, b.userId),
  };
  for (const who of [w.a1, w.a2, w.b1]) await seed(who);
  return w;
}

/** session_id -> device rows, as spa_app under RLS. */
const devices = async (tid: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute<{ session_id: string; n: number }>(
      sql`SELECT session_id, count(*)::int AS n FROM push_subscriptions GROUP BY session_id`,
    );
    return new Map(r.rows.map((row) => [row.session_id, row.n]));
  });
/** Which of A1, A2, B1 still have their device; the foreign tenant's device is always intact. */
async function kept(w: World) {
  const map = await devices(tenantId);
  expect((await devices(otherTenant)).get(foreign.sid)).toBe(1);
  return { a1: map.has(w.a1.sid), a2: map.has(w.a2.sid), b1: map.has(w.b1.sid) };
}
const ok = (reply: Reply, status = 204) => expect(reply.status, reply.text).toBe(status);

beforeAll(async () => {
  hash = await new PasswordService().hash(OLD);
  tenantId = await createTestTenant('Spa push session end A');
  otherTenant = await createTestTenant('Spa push session end B');
  bindHost(HOST, tenantId);
  bindHost(OTHER_HOST, otherTenant);
  branch = uuidv7();
  owner = await signedIn(tenantId, 'Owner');
  await withTenant(tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, tenantId);
    sale = sys.sale;
    await tx.insert(branches).values({ id: branch, tenantId, name: 'CS1' });
    await tx
      .insert(userBranchRoles)
      .values({ tenantId, userId: owner.userId, branchId: null, roleId: sys.owner });
  });
  server = await startServer();
  foreign = await signedIn(otherTenant, 'Foreign');
  await seed(foreign, OTHER_HOST);
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('session end deletes exactly the revoked sessions devices', () => {
  it('1. logout of A1', async () => {
    const w = await world();
    ok(await request('POST', '/auth/logout', w.a1.token));
    expect(await kept(w)).toEqual({ a1: false, a2: true, b1: true });
    ok(await request('POST', '/auth/logout', w.a1.token), 401); // already revoked
    expect(await kept(w)).toEqual({ a1: false, a2: true, b1: true });
  });

  it('2. DELETE /me/sessions/:A2 from A1', async () => {
    const w = await world();
    ok(await request('DELETE', `/me/sessions/${w.a2.sid}`, w.a1.token));
    expect(await kept(w)).toEqual({ a1: true, a2: false, b1: true });
    ok(await request('DELETE', `/me/sessions/${w.a2.sid}`, w.a1.token), 404);
    expect(await kept(w)).toEqual({ a1: true, a2: false, b1: true });
  });

  it('3. DELETE /me/sessions (the others) from A1', async () => {
    const w = await world();
    ok(await request('DELETE', '/me/sessions', w.a1.token));
    expect(await kept(w)).toEqual({ a1: true, a2: false, b1: true });
    ok(await request('DELETE', '/me/sessions', w.a1.token));
    expect(await kept(w)).toEqual({ a1: true, a2: false, b1: true });
  });

  it('4. a manager revokes one session of A, then all of them', async () => {
    const w = await world();
    ok(await request('DELETE', `/users/${w.a.userId}/sessions/${w.a1.sid}`, owner.token));
    expect(await kept(w)).toEqual({ a1: false, a2: true, b1: true });
    ok(await request('DELETE', `/users/${w.a.userId}/sessions/${w.a1.sid}`, owner.token), 404);
    expect(await kept(w)).toEqual({ a1: false, a2: true, b1: true });
    ok(await request('DELETE', `/users/${w.a.userId}/sessions`, owner.token));
    expect(await kept(w)).toEqual({ a1: false, a2: false, b1: true });
    ok(await request('DELETE', `/users/${w.a.userId}/sessions`, owner.token));
    expect(await kept(w)).toEqual({ a1: false, a2: false, b1: true });
  });

  it('5. disabling A', async () => {
    const w = await world();
    ok(await request('POST', `/users/${w.a.userId}/disable`, owner.token));
    expect(await kept(w)).toEqual({ a1: false, a2: false, b1: true });
    ok(await request('POST', `/users/${w.a.userId}/disable`, owner.token), 409);
    expect(await kept(w)).toEqual({ a1: false, a2: false, b1: true });
  });

  it('6. A changes the password from A1 (all except current)', async () => {
    const w = await world();
    const body = { currentPassword: OLD, newPassword: NEW };
    ok(await request('POST', '/me/password', w.a1.token, body));
    expect(await kept(w)).toEqual({ a1: true, a2: false, b1: true });
    ok(
      await request('POST', '/me/password', w.a1.token, {
        currentPassword: NEW,
        newPassword: 'Mật khẩu thứ ba 24680',
      }),
    );
    expect(await kept(w)).toEqual({ a1: true, a2: false, b1: true });
  });

  it('7. refresh-token reuse of A1', async () => {
    const w = await world();
    const rotated = await request(
      'POST',
      '/auth/refresh',
      undefined,
      undefined,
      HOST,
      w.a1.refresh,
    );
    ok(rotated, 200);
    expect(await kept(w)).toEqual({ a1: true, a2: true, b1: true }); // rotation is no revocation
    ok(await request('POST', '/auth/refresh', undefined, undefined, HOST, w.a1.refresh), 401);
    expect(await kept(w)).toEqual({ a1: false, a2: true, b1: true });
    ok(await request('POST', '/auth/refresh', undefined, undefined, HOST, w.a1.refresh), 401);
    expect(await kept(w)).toEqual({ a1: false, a2: true, b1: true });
  });

  it('8. tenant suspension: the cutoff sweep drops the devices of the voided sessions only', async () => {
    const t = await createProvisionedTenant();
    const host = `pse-${t.tenantId}.spa.localhost`;
    bindHost(host, t.tenantId);
    const ownerId = await withTenant(t.tenantId, async (tx) => {
      const [u] = await tx.select({ id: users.id }).from(users);
      await tx.update(users).set({ status: 'active' }).where(eq(users.id, u!.id));
      return u!.id;
    });
    const before = [await openSession(t.tenantId, ownerId), await openSession(t.tenantId, ownerId)];
    for (const who of before) await seed(who, host);
    await sleep(5);
    const platform = (fn: string) =>
      withPlatformTenant(t.tenantId, (tx) =>
        tx.execute(
          sql`SELECT ${sql.raw(`public.${fn}`)}(${t.tenantId}::uuid, ${t.adminId}::uuid, NULL, NULL)`,
        ),
      );
    await platform('platform_suspend_tenant');
    await platform('platform_reactivate_tenant');
    const after = await openSession(t.tenantId, ownerId);
    await seed(after, host);
    await sweepCutOffSessions(t.tenantId);
    let map = await devices(t.tenantId);
    expect([...map.keys()]).toEqual([after.sid]);
    await sweepCutOffSessions(t.tenantId); // nothing left to revoke
    map = await devices(t.tenantId);
    expect([...map.keys()]).toEqual([after.sid]);
    expect((await devices(otherTenant)).get(foreign.sid)).toBe(1);
  });

  it('9. consuming a password-reset link (all sessions)', async () => {
    const w = await world();
    const link = await request('POST', `/users/${w.a.userId}/password-reset-link`, owner.token);
    ok(link, 200);
    const token = json(link.text).link!.toString().split('#')[1]!;
    ok(
      await request('POST', '/auth/credential-token/consume', undefined, {
        token,
        newPassword: NEW,
      }),
    );
    expect(await kept(w)).toEqual({ a1: false, a2: false, b1: true });
    const again = await request('POST', '/auth/credential-token/consume', undefined, {
      token,
      newPassword: NEW,
    });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await kept(w)).toEqual({ a1: false, a2: false, b1: true });
  });

  it('touches only the tenant of the transaction (RLS), whatever session ids it is given', async () => {
    const w = await world();
    const ids = [w.a1.sid, w.a2.sid, w.b1.sid, foreign.sid];
    expect(
      await withTenant(otherTenant, (tx) => deleteSessionPushSubscriptions(tx, [w.a1.sid])),
    ).toBe(0);
    expect(await kept(w)).toEqual({ a1: true, a2: true, b1: true });
    expect(
      await withTenant(tenantId, (tx) => deleteSessionPushSubscriptions(tx, [foreign.sid])),
    ).toBe(0);
    expect((await devices(otherTenant)).get(foreign.sid)).toBe(1);
    expect(await withTenant(tenantId, (tx) => deleteSessionPushSubscriptions(tx, []))).toBe(0);
    expect(await withTenant(tenantId, (tx) => deleteSessionPushSubscriptions(tx, ids))).toBe(3);
    expect(await kept(w)).toEqual({ a1: false, a2: false, b1: false });
  });

  it('an expired (not revoked) session: hidden at once, its row dropped at the next registration', async () => {
    const w = await world();
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`UPDATE user_sessions SET idle_expires_at = now()
        WHERE id = ${w.a2.sid} AND user_id = ${w.a.userId}`),
    );
    const list = await request('GET', '/push/subscriptions', w.a1.token);
    ok(list, 200);
    expect(pushDeviceListSchema.parse(json(list.text)).items.map((d) => d.current)).toEqual([true]);
    expect(await kept(w)).toEqual({ a1: true, a2: true, b1: true }); // no event: still stored
    await seed(w.a1);
    expect(await kept(w)).toEqual({ a1: true, a2: false, b1: true });
  });

  it('a registration racing a logout of the same session never leaves a revoked session device', async () => {
    const w = await world();
    const sids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const s = await openSession(tenantId, w.a.userId);
      sids.push(s.sid);
      const [reg, out] = await Promise.all([register(s), request('POST', '/auth/logout', s.token)]);
      expect([200, 401], reg.text).toContain(reg.status); // never 500/503 (no 40P01)
      ok(out);
    }
    const left = await withTenant(
      tenantId,
      async (tx) =>
        (
          await tx.execute(sql`SELECT p.id FROM push_subscriptions p
          JOIN user_sessions s ON s.id = p.session_id AND s.tenant_id = p.tenant_id
          WHERE s.revoked_at IS NOT NULL AND p.session_id IN (${sql.join(
            sids.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`)
        ).rows,
    );
    expect(left).toEqual([]);
  });
});
