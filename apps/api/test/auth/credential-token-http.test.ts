// Credential links (S1-10e) over HTTP: POST /api/users/:id/{activation-link,password-reset-link}
// and the public POST /api/auth/credential-token/consume. Permission matrix, link shape, activation
// and reset end to end, reuse / supersede, cross-tenant Host, limiter, no secret in audit rows.
// Real server, Compose Postgres/Redis.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rolePermissions, roles, userBranchRoles, users } from '../../src/db/schema/index.js';
import { credentialTokenDigest } from '../../src/modules/auth/credential-token.repository.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  bindHost,
  call,
  codeOf,
  json,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Who = Awaited<ReturnType<typeof signedIn>>;
type Kind = 'activation' | 'password-reset';
const KINDS: Kind[] = ['activation', 'password-reset'];
const HOST = 'ctok-a.spa.localhost';
const PASSWORD = 'Mật khẩu mới 67890';
let server: Server;
let tenantId = '';
let foreign: Who;
let sys: Awaited<ReturnType<typeof seedSystemRoles>>;
let strongRole = '';
let branch = '';
const people = {} as Record<'mgr' | 'sale' | 'owner' | 'strong', Who>;

const issue = (kind: Kind, id: string, token?: string, host = HOST, body?: unknown) =>
  send(server.port, 'POST', `${host}:${server.port}`, `/users/${id}/${kind}-link`, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const consume = (token: string, newPassword = PASSWORD, host = HOST) =>
  send(server.port, 'POST', `${host}:${server.port}`, '/auth/credential-token/consume', {
    body: JSON.stringify({ token, newPassword }),
  });
const login = (identifier: string, password: string) =>
  send(server.port, 'POST', `${HOST}:${server.port}`, '/auth/login', {
    body: JSON.stringify({ identifier, password }),
  });
const tokenOf = (reply: { text: string }) => json(reply.text).link!.toString().split('#')[1]!;
const hasRole = (userId: string, roleId: string, branchId: string | null) =>
  withTenant(tenantId, (tx) =>
    tx.insert(userBranchRoles).values({ tenantId, userId, branchId, roleId }),
  );
/** A user at the manager's branch in the given status, with a known e-mail. */
async function target(status: 'invited' | 'active' = 'invited') {
  const userId = uuidv7();
  const email = `${userId}@spa.vn`;
  await withTenant(tenantId, (tx) =>
    tx.insert(users).values({ id: userId, tenantId, fullName: 'Mục tiêu', email, status }),
  );
  await hasRole(userId, sys.sale, branch);
  return { userId, email };
}

beforeAll(async () => {
  tenantId = await createTestTenant('Spa credential http A');
  const tenantB = await createTestTenant('Spa credential http B');
  bindHost(HOST, tenantId);
  bindHost('ctok-b.spa.localhost', tenantB);
  bindHost('CTOK-A.spa.localhost', tenantId);
  bindHost('ctok-a.spa.localhost.', tenantId);
  bindHost('ctok-plain.example.test', tenantId);
  foreign = await signedIn(tenantB, 'Hoa');
  for (const k of ['mgr', 'sale', 'owner', 'strong'] as const)
    people[k] = await signedIn(tenantId, k);
  branch = uuidv7();
  strongRole = uuidv7();
  await withTenant(tenantId, async (tx) => {
    sys = await seedSystemRoles(tx, tenantId);
    await tx.execute(
      sql`INSERT INTO branches (id, tenant_id, name) VALUES (${branch}, ${tenantId}, 'CS1')`,
    );
    await tx.insert(roles).values({ id: strongRole, tenantId, name: 'Mạnh' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: strongRole, permissionKey: 'chat.view', scope: 'all' });
  });
  await hasRole(people.mgr.userId, sys.manager, branch);
  await hasRole(people.sale.userId, sys.sale, branch);
  await hasRole(people.owner.userId, sys.owner, null);
  await hasRole(people.strong.userId, strongRole, branch);
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe.each(KINDS)('POST /api/users/:id/%s-link', (kind) => {
  const ready = () => target(kind === 'activation' ? 'invited' : 'active');
  it('401 anonymous, 403 without user.manage, 404 other tenant / unknown, 400 bad id or body', async () => {
    const t = await ready();
    expect(codeOf(await issue(kind, t.userId))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await issue(kind, t.userId, people.sale.token))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await issue(kind, foreign.userId, people.owner.token))).toBe('404 NOT_FOUND');
    expect(codeOf(await issue(kind, uuidv7(), people.owner.token))).toBe('404 NOT_FOUND');
    expect(codeOf(await issue(kind, 'not-a-uuid', people.owner.token))).toBe('400 BAD_REQUEST');
    for (const body of [{ redirect: 'https://evil.example' }, { origin: 'x' }, [], 'x']) {
      expect(codeOf(await issue(kind, t.userId, people.mgr.token, HOST, body))).toBe(
        '400 BAD_REQUEST',
      );
    }
  });

  it('403 ROLE_ESCALATION for a stronger target, 404 for a chain-wide owner outside the scope, 409 SELF_TARGET', async () => {
    expect(codeOf(await issue(kind, people.strong.userId, people.mgr.token))).toBe(
      '403 ROLE_ESCALATION',
    );
    expect(codeOf(await issue(kind, people.owner.userId, people.mgr.token))).toBe('404 NOT_FOUND');
    expect(codeOf(await issue(kind, people.mgr.userId, people.mgr.token))).toBe('409 SELF_TARGET');
  });

  it('200 once, no-store, link on this tenant origin with the token in the fragment only', async () => {
    const t = await ready();
    for (const body of [undefined, {}]) {
      const reply = await issue(kind, t.userId, people.mgr.token, HOST, body);
      expect(reply.status).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const { link, expiresAt } = json(reply.text) as { link: string; expiresAt: string };
      const url = new URL(link);
      expect(url.origin).toBe(`http://${HOST}:${server.port}`);
      expect(url.pathname).toBe(kind === 'activation' ? '/kich-hoat' : '/dat-lai-mat-khau');
      expect(url.search).toBe('');
      expect(url.hash).toMatch(/^#[A-Za-z0-9_-]{43}$/);
      const ttl = Date.parse(expiresAt) - Date.now();
      const hours = kind === 'activation' ? 72 : 1;
      expect(Math.abs(ttl - hours * 3_600_000)).toBeLessThan(60_000);
    }
  });

  it('ignores X-Forwarded-Host / X-Forwarded-Proto without TRUST_PROXY', async () => {
    const t = await ready();
    const reply = await send(
      server.port,
      'POST',
      `${HOST}:${server.port}`,
      `/users/${t.userId}/${kind}-link`,
      {
        body: '{}',
        headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' },
        lines: [['authorization', `Bearer ${people.mgr.token}`]],
      },
    );
    expect(reply.status).toBe(200);
    expect(reply.text).not.toContain('evil.example');
    expect(new URL(json(reply.text).link!.toString()).origin).toBe(`http://${HOST}:${server.port}`);
  });

  it('503 for a non-localhost http origin, before anything is retired or audited', async () => {
    const t = await ready();
    if (kind === 'password-reset') {
      const hash = await new PasswordService().hash('Mật khẩu cũ 12345');
      await withTenant(tenantId, (tx) =>
        tx.execute(sql`INSERT INTO user_credentials (tenant_id, user_id, password_hash)
          VALUES (${tenantId}, ${t.userId}, ${hash})`),
      );
    }
    const live = tokenOf(await issue(kind, t.userId, people.mgr.token));
    const count = () =>
      withTenant(tenantId, async (tx) => {
        const r = await tx.execute(
          sql`SELECT count(*)::int AS n FROM audit_logs WHERE object_id = ${t.userId}`,
        );
        return (r.rows[0] as { n: number }).n;
      });
    const before = await count();
    expect(codeOf(await issue(kind, t.userId, people.mgr.token, 'ctok-plain.example.test'))).toBe(
      '503 SERVICE_UNAVAILABLE',
    );
    expect(await count()).toBe(before);
    expect((await consume(live)).status).toBe(204);
  });

  it('builds the link from the canonical host (upper-case, trailing dot)', async () => {
    for (const host of ['CTOK-A.spa.localhost', 'ctok-a.spa.localhost.']) {
      const t = await ready();
      const reply = await issue(kind, t.userId, people.mgr.token, host);
      expect(reply.status).toBe(200);
      expect(new URL(json(reply.text).link!.toString()).origin).toBe(
        `http://${HOST}:${server.port}`,
      );
    }
  });

  it('409 when the status does not fit the purpose', async () => {
    const wrong = await target(kind === 'activation' ? 'active' : 'invited');
    expect(codeOf(await issue(kind, wrong.userId, people.mgr.token))).toBe(
      '409 CREDENTIAL_LINK_STATE_CONFLICT',
    );
  });
});

describe('credential-token/consume', () => {
  it('activation: issue -> consume -> login works, token reuse is 400, old link is dead', async () => {
    const t = await target('invited');
    const first = tokenOf(await issue('activation', t.userId, people.mgr.token));
    const second = tokenOf(await issue('activation', t.userId, people.mgr.token));
    const dead = await consume(first);
    expect(codeOf(dead)).toBe('400 CREDENTIAL_TOKEN_INVALID');
    expect(dead.headers['cache-control']).toBe('no-store');
    expect((await login(t.email, PASSWORD)).status).toBe(401);
    const done = await consume(second);
    expect(done.status).toBe(204);
    expect(done.text).toBe('');
    expect(done.headers['cache-control']).toBe('no-store');
    expect((await login(t.email, PASSWORD)).status).toBe(200);
    expect(codeOf(await consume(second))).toBe('400 CREDENTIAL_TOKEN_INVALID');
    const status = await withTenant(tenantId, (tx) =>
      tx.select({ s: users.status }).from(users).where(eq(users.id, t.userId)),
    );
    expect(status[0]!.s).toBe('active');
  });

  it('reset: replaces the password, kills old sessions and access tokens at once', async () => {
    const t = await target('active');
    const hash = await new PasswordService().hash('Mật khẩu cũ 12345');
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`INSERT INTO user_credentials (tenant_id, user_id, password_hash)
        VALUES (${tenantId}, ${t.userId}, ${hash})`),
    );
    const before = (await login(t.email, 'Mật khẩu cũ 12345')).text;
    const old = (json(before) as { accessToken: string }).accessToken;
    expect((await call(server, 'GET', HOST, '/me/sessions', old)).status).toBe(200);
    const link = await issue('password-reset', t.userId, people.mgr.token);
    expect((await consume(tokenOf(link))).status).toBe(204);
    expect(codeOf(await call(server, 'GET', HOST, '/me/sessions', old))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect((await login(t.email, 'Mật khẩu cũ 12345')).status).toBe(401);
    expect((await login(t.email, PASSWORD)).status).toBe(200);
  });

  it('is public (no auth), strict about the body, and checks the password policy', async () => {
    const t = await target('invited');
    const token = tokenOf(await issue('activation', t.userId, people.mgr.token));
    const raw = (body: unknown) =>
      send(server.port, 'POST', `${HOST}:${server.port}`, '/auth/credential-token/consume', {
        body: JSON.stringify(body),
      });
    expect(codeOf(await raw({ token }))).toBe('400 BAD_REQUEST');
    expect(codeOf(await raw({ token, newPassword: PASSWORD, tenantId }))).toBe('400 BAD_REQUEST');
    expect(codeOf(await raw({ token: 'short', newPassword: PASSWORD }))).toBe('400 BAD_REQUEST');
    expect(codeOf(await consume(token, 'ngan'))).toMatch(/^400 PASSWORD_POLICY/);
    expect((await consume(token)).status).toBe(204); // the policy failure did not burn the link
  });

  it("another tenant's Host cannot consume this tenant's token, which stays valid", async () => {
    const t = await target('invited');
    const token = tokenOf(await issue('activation', t.userId, people.mgr.token));
    expect(codeOf(await consume(token, PASSWORD, 'ctok-b.spa.localhost'))).toBe(
      '400 CREDENTIAL_TOKEN_INVALID',
    );
    expect((await consume(token)).status).toBe(204);
  });

  it('leaves neither token nor password in any audit row or outbox event', async () => {
    const t = await target('invited');
    const token = tokenOf(await issue('activation', t.userId, people.mgr.token));
    expect((await consume(token)).status).toBe(204);
    const stored = await withTenant(tenantId, async (tx) => {
      const rows = await tx.execute<{ j: string }>(sql`
        SELECT row_to_json(a)::text AS j FROM audit_logs a WHERE object_id = ${t.userId}
        UNION ALL SELECT row_to_json(o)::text FROM outbox_events o
          WHERE payload::text LIKE ${'%' + t.userId + '%'}`);
      return rows.rows.map((r) => r.j).join('\n');
    });
    expect(stored).toContain('user.activation_link_created');
    expect(stored).toContain('user.password_set');
    const digest = credentialTokenDigest(token);
    for (const secret of [token, PASSWORD, digest.toString('hex'), digest.toString('base64')]) {
      expect(stored).not.toContain(secret);
    }
  });

  it('limits repeated bad tokens per address: 429 + Retry-After', async () => {
    const tid = await createTestTenant('Spa credential http limit');
    bindHost('ctok-limit.spa.localhost', tid);
    const bad = 'A'.repeat(43);
    let last = await consume(bad, PASSWORD, 'ctok-limit.spa.localhost');
    for (let i = 0; i < 40 && last.status !== 429; i++) {
      expect(last.status).toBe(400);
      last = await consume(bad, PASSWORD, 'ctok-limit.spa.localhost');
    }
    expect(codeOf(last)).toBe('429 AUTH_TOO_MANY_ATTEMPTS');
    expect(last.headers['cache-control']).toBe('no-store');
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
  });
});
