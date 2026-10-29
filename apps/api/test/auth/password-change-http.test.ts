// POST /api/me/password (S1-09h) over HTTP: authenticated-only, wrong / weak passwords, other
// sessions dead at once while the current one works, only the new password logs in, tenant isolation,
// no password in the reply, audit or outbox. Real server, Compose Postgres/Redis.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { userCredentials, users } from '../../src/db/schema/index.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  bindHost,
  call,
  codeOf,
  openSession,
  type Server,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOST = 'pwd-a.spa.localhost';
const OLD = 'Mật khẩu cũ 12345';
const NEW = 'Mật khẩu mới 67890';
let server: Server;
let tenantId = '';
let tenantB = '';
let hash = '';

/** An active user with a password and two live sessions. */
async function account(tid: string, email: string) {
  const userId = uuidv7();
  await withTenant(tid, async (tx) => {
    await tx
      .insert(users)
      .values({ id: userId, tenantId: tid, fullName: 'Lan', email, status: 'active' });
    await tx.insert(userCredentials).values({ tenantId: tid, userId, passwordHash: hash });
  });
  return {
    userId,
    email,
    cur: await openSession(tid, userId),
    other: await openSession(tid, userId),
  };
}
const change = (token: string | undefined, body: unknown, host = HOST) =>
  send(server.port, 'POST', `${host}:${server.port}`, '/me/password', {
    body: JSON.stringify(body),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const login = (email: string, password: string) =>
  send(server.port, 'POST', `${HOST}:${server.port}`, '/auth/login', {
    body: JSON.stringify({ identifier: email, password }),
  });

beforeAll(async () => {
  hash = await new PasswordService().hash(OLD);
  tenantId = await createTestTenant('Spa password http A');
  tenantB = await createTestTenant('Spa password http B');
  bindHost(HOST, tenantId);
  bindHost('pwd-b.spa.localhost', tenantB);
  server = await startServer();
});
afterAll(async () => {
  await server.app.close();
  await closeDatabase();
});

/** A real login: its access token and spa_refresh cookie value. */
async function loginSession(email: string, password: string) {
  const reply = await login(email, password);
  expect(reply.status).toBe(200);
  const line = (reply.headers['set-cookie'] ?? []).find((l) => l.startsWith('spa_refresh='))!;
  const cookie = decodeURIComponent(line.split(';')[0]!.slice('spa_refresh='.length));
  const accessToken = (JSON.parse(reply.text) as { accessToken: string }).accessToken;
  return { accessToken, cookie };
}
const refresh = (cookie: string) =>
  send(server.port, 'POST', `${HOST}:${server.port}`, '/auth/refresh', {
    lines: [['cookie', `spa_refresh=${cookie}`]],
  });

describe('POST /api/me/password', () => {
  it("kills the other session's refresh token and keeps the current one's", async () => {
    const a = await account(tenantId, 'lan-refresh@spa.vn');
    const cur = await loginSession(a.email, OLD);
    const other = await loginSession(a.email, OLD);
    const done = await change(cur.accessToken, { currentPassword: OLD, newPassword: NEW });
    expect(codeOf(done)).toBe('204');
    expect((await refresh(other.cookie)).status).toBe(401);
    expect((await refresh(cur.cookie)).status).toBe(200);
  });

  it('limits repeated wrong current passwords: 429 + Retry-After, even for the right password', async () => {
    const tid = await createTestTenant('Spa password http limit');
    bindHost('pwd-limit.spa.localhost', tid);
    const a = await account(tid, 'lan-limit@spa.vn');
    let last = await change(
      a.cur.token,
      { currentPassword: 'sai mật khẩu 1', newPassword: NEW },
      'pwd-limit.spa.localhost',
    );
    for (let i = 0; i < 40 && last.status !== 429; i++) {
      expect(last.status).toBe(400);
      last = await change(
        a.cur.token,
        { currentPassword: 'sai mật khẩu 1', newPassword: NEW },
        'pwd-limit.spa.localhost',
      );
    }
    expect(codeOf(last)).toBe('429 AUTH_TOO_MANY_ATTEMPTS');
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
    const right = await change(
      a.cur.token,
      { currentPassword: OLD, newPassword: NEW },
      'pwd-limit.spa.localhost',
    );
    expect(right.status).toBe(429);
  });

  it('changes the password: 204 no-store, other session dead at once, current usable, only the new one logs in', async () => {
    const a = await account(tenantId, 'lan-ok@spa.vn');
    const done = await change(a.cur.token, { currentPassword: OLD, newPassword: NEW });
    expect(codeOf(done)).toBe('204');
    expect(done.text).toBe('');
    expect(done.headers['cache-control']).toBe('no-store');
    expect(codeOf(await call(server, 'GET', HOST, '/me/sessions', a.other.token))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect(codeOf(await call(server, 'GET', HOST, '/me/sessions', a.cur.token))).toBe('200');
    expect((await login(a.email, OLD)).status).toBe(401);
    expect((await login(a.email, NEW)).status).toBe(200);
  });

  it('requires authentication and the same origin', async () => {
    expect(codeOf(await change(undefined, { currentPassword: OLD, newPassword: NEW }))).toMatch(
      /^401 /,
    );
    const a = await account(tenantId, 'lan-origin@spa.vn');
    const cross = await send(server.port, 'POST', `${HOST}:${server.port}`, '/me/password', {
      body: JSON.stringify({ currentPassword: OLD, newPassword: NEW }),
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      lines: [['authorization', `Bearer ${a.cur.token}`]],
    });
    expect(cross.status).toBe(403);
    expect((await login(a.email, OLD)).status).toBe(200);
  });

  it('refuses a wrong current password, a weak or unchanged new one and a malformed body', async () => {
    const a = await account(tenantId, 'lan-bad@spa.vn');
    const code = async (body: unknown) => codeOf(await change(a.cur.token, body));
    expect(await code({ currentPassword: 'sai mật khẩu 1', newPassword: NEW })).toBe(
      '400 CURRENT_PASSWORD_INVALID',
    );
    expect(await code({ currentPassword: OLD, newPassword: 'ngan' })).toMatch(
      /^400 PASSWORD_POLICY/,
    );
    expect(await code({ currentPassword: OLD, newPassword: OLD })).toBe('400 PASSWORD_UNCHANGED');
    expect(await code({ currentPassword: OLD })).toBe('400 BAD_REQUEST');
    expect(await code({ currentPassword: OLD, newPassword: NEW, userId: uuidv7() })).toBe(
      '400 BAD_REQUEST',
    );
    // Nothing changed: the other session lives and the old password still logs in.
    expect(codeOf(await call(server, 'GET', HOST, '/me/sessions', a.other.token))).toBe('200');
    expect((await login(a.email, OLD)).status).toBe(200);
  });

  it("is tenant-isolated: another tenant's token on this host is refused and its account untouched", async () => {
    const b = await account(tenantB, 'lan-b@spa.vn');
    const a = await account(tenantId, 'lan-a@spa.vn');
    const res = await change(b.cur.token, { currentPassword: OLD, newPassword: NEW });
    expect(res.status).toBe(401);
    expect(
      codeOf(await call(server, 'GET', 'pwd-b.spa.localhost', '/me/sessions', b.other.token)),
    ).toBe('200');
    expect(codeOf(await call(server, 'GET', HOST, '/me/sessions', a.other.token))).toBe('200');
  });

  it('leaves no password in the reply, audit or outbox', async () => {
    const a = await account(tenantId, 'lan-audit@spa.vn');
    const bad = await change(a.cur.token, { currentPassword: 'sai mật khẩu 1', newPassword: NEW });
    const ok = await change(a.cur.token, { currentPassword: OLD, newPassword: NEW });
    for (const text of [bad.text, ok.text]) {
      for (const secret of [OLD, NEW, 'sai mật khẩu 1']) expect(text).not.toContain(secret);
    }
    const stored = await withTenant(tenantId, async (tx) => {
      const rows = await tx.execute<{ j: string }>(sql`
        SELECT row_to_json(a)::text AS j FROM audit_logs a WHERE object_id = ${a.userId}
        UNION ALL SELECT row_to_json(o)::text FROM outbox_events o
          WHERE payload::text LIKE ${'%' + a.userId + '%'}`);
      return rows.rows.map((r) => r.j).join('\n');
    });
    expect(stored).toContain('user.password_changed');
    for (const secret of [OLD, NEW, hash]) expect(stored).not.toContain(secret);
  });
});
