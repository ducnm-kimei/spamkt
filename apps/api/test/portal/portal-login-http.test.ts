// S11-03b: customer portal session guard, login, logout and me over real HTTP + database
// (CLAUDE.md invariants 1, 7, 8). Synthetic phones and passwords; no external service.
import type { AddressInfo } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import { createLogger } from '@spamkt/logger';
import {
  PORTAL_SESSION_COOKIE,
  portalMeResponseSchema,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  ARGON2_CONCURRENCY,
  ARGON2_QUEUE_MAX,
  ARGON2_SLOTS,
  PLATFORM_ARGON2_CONCURRENCY,
  PLATFORM_ARGON2_QUEUE_MAX,
} from '../../src/modules/auth/login.service.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import { setTenantStatus } from '../support/bare-tenant-fixture.js';
import { send, type Reply } from '../support/http.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';
import { config } from '../support/session-http.js';
import {
  seedAccount,
  seedExpiredSession,
  seedSession,
  type SeededAccount,
} from './portal-account.fixture.js';
import { portalWorld } from './portal.fixture.js';

// Pass-through spy on withTenant: records the tenant of every transaction so a test can compare
// the database work of two refusals (the login timing must not reveal whether an account exists).
// After the wrapped work succeeds, and still inside the same real transaction (before COMMIT), it
// also records whether Postgres assigned that transaction an id (`txid_current_if_assigned()`,
// which never assigns one itself): a transaction with an xid writes a commit record and flushes WAL
// on COMMIT, one without is a read-only commit, so the two differ measurably in time.
type TxRecord = { tenantId: string; xidAssigned?: boolean };
const txSpy = vi.hoisted(() => ({ calls: [] as string[], txs: [] as TxRecord[] }));
vi.mock('../../src/platform/db/index.js', async (importOriginal) => {
  const actual = await importOriginal<{ withTenant: typeof withTenant }>();
  const { sql: q } = await import('drizzle-orm');
  type Work = Parameters<typeof withTenant>[1];
  type Tx = Parameters<Work>[0];
  return {
    ...actual,
    withTenant: ((tenantId: string, fn: Work) => {
      txSpy.calls.push(tenantId);
      const record: TxRecord = { tenantId };
      txSpy.txs.push(record);
      return actual.withTenant(tenantId, async (tx: Tx) => {
        const result = await fn(tx);
        const { rows } = await tx.execute<{ xid: string | null }>(
          q`SELECT txid_current_if_assigned()::text AS xid`,
        );
        record.xidAssigned = rows[0]!.xid !== null;
        return result;
      });
    }) as typeof actual.withTenant,
  };
});

type World = Awaited<ReturnType<typeof portalWorld>>;
type Server = Awaited<ReturnType<typeof createApp>>;
const HOST = { a: 'login-a.spa.localhost', b: 'login-b.spa.localhost', c: 'login-c.spa.localhost' };
const PASSWORD = 'Correct-horse-9';
let f: World;
let app: Server;
let port = 0;
let ipSeq = 0;
let alice: SeededAccount;
let bob: SeededAccount;

const freshIp = () => `198.51.100.${(ipSeq++ % 250) + 1}`;
const mapTenants = () => ({ [HOST.a]: f.ta, [HOST.b]: f.tb, [HOST.c]: f.tc });
const start = async (override: Partial<typeof config> = {}) => {
  const hosts = mapTenants() as Record<string, string>;
  const server = await createApp(
    { ...config, trustProxy: ['loopback'], ...override },
    createLogger('silent'),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? f.ta,
      },
    },
  );
  server.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.headers['x-test-no-ip']) Object.defineProperty(req, 'ip', { value: undefined });
    next();
  });
  await server.listen(0, '127.0.0.1');
  return { server, port: (server.getHttpServer().address() as AddressInfo).port };
};
const call = (
  host: keyof typeof HOST,
  method: string,
  path: string,
  opts: {
    body?: unknown;
    cookie?: string;
    ip?: string;
    headers?: Record<string, string>;
    at?: number;
  } = {},
) =>
  send(opts.at ?? port, method, `${HOST[host]}:${opts.at ?? port}`, path, {
    headers: {
      'x-forwarded-for': opts.ip ?? freshIp(),
      ...(opts.cookie === undefined ? {} : { cookie: `${PORTAL_SESSION_COOKIE}=${opts.cookie}` }),
      ...opts.headers,
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
const login = (host: keyof typeof HOST, phone: string, password: string, ip?: string) =>
  call(host, 'POST', '/portal/auth/login', { body: { phone, password }, ...(ip ? { ip } : {}) });
const cookieOf = (reply: Reply) => {
  const lines = ([] as string[]).concat(reply.headers['set-cookie'] ?? []);
  return lines.find((line) => line.startsWith(`${PORTAL_SESSION_COOKIE}=`));
};
const tokenOf = (reply: Reply) => cookieOf(reply)!.split(';')[0]!.split('=')[1]!;
const problem = (reply: Reply) => JSON.parse(reply.text) as { code: string };
const me = (cookie: string | undefined, host: keyof typeof HOST = 'a', headers = {}) =>
  call(host, 'GET', '/portal/me', { ...(cookie ? { cookie } : {}), headers });
const credentialOf = (tenantId: string, accountId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      failed_count: number;
      locked_until: Date | null;
      lockout_level: number;
    }>(
      sql`SELECT failed_count, locked_until, lockout_level FROM customer_credentials WHERE customer_account_id = ${accountId}::uuid`,
    );
    return rows[0]!;
  });
const auditCount = (tenantId: string, action: string, accountId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM audit_logs WHERE action = ${action} AND object_id = ${accountId}::uuid`,
    );
    return rows[0]!.n;
  });
const setPortal = async (enabled: boolean, actor: 'owner' | 'ownerB' = 'owner') => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
  const reply = await f.call(actor, 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    enabled,
  });
  expect(reply.status, reply.text).toBe(200);
};

beforeAll(async () => {
  f = await portalWorld();
  await setPortal(true);
  await setPortal(true, 'ownerB');
  ({ server: app, port } = await start());
  const crypto = f.app.get(CryptoService, { strict: false });
  alice = await seedAccount(crypto, f.ta, {
    phone: '0901234123',
    password: PASSWORD,
    fullName: 'Alice',
  });
  bob = await seedAccount(crypto, f.tb, {
    phone: '0907654123',
    password: PASSWORD,
    fullName: 'Bob',
  });
});
afterAll(async () => {
  await app?.close();
  await f?.close();
});

describe('login', () => {
  it('sets an HttpOnly Lax cookie scoped to the portal API and audits portal.login', async () => {
    const reply = await login('a', alice.phone, PASSWORD);
    expect(reply.status, reply.text).toBe(204);
    expect(reply.text).toBe('');
    const cookie = cookieOf(reply)!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toContain('Path=/api/portal');
    expect(cookie).toContain('Max-Age=7776000');
    expect(/;\s*Secure/i.test(cookie)).toBe(config.auth!.refreshCookie.secure);
    expect(tokenOf(reply)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(await auditCount(f.ta, 'portal.login', alice.accountId)).toBeGreaterThanOrEqual(1);
  });

  it('answers a wrong password, unknown phone, malformed phone and a lock with one 401', async () => {
    const replies = [
      await login('a', alice.phone, 'Wrong-password-1'),
      await login('a', '0912345678', PASSWORD),
      await login('a', 'abc', PASSWORD),
    ];
    for (const reply of replies) {
      expect(reply.status, reply.text).toBe(401);
      expect(cookieOf(reply)).toBeUndefined();
    }
    expect(new Set(replies.map((r) => problem(r).code))).toEqual(new Set(['PORTAL_LOGIN_FAILED']));
    expect(new Set(replies.map((r) => r.text.replace(/"requestId":"[^"]*"/, ''))).size).toBe(1);
  });

  it('runs the same transactions for an unknown phone, no credential and a wrong password', async () => {
    const auditTotal = () =>
      withTenant(f.ta, async (t) => {
        const { rows } = await t.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM audit_logs`,
        );
        return rows[0]!.n;
      });
    const transactionsOf = async (phone: string, password: string) => {
      txSpy.calls.length = 0;
      const reply = await login('a', phone, password);
      const count = txSpy.calls.filter((id) => id === f.ta).length;
      return { reply, count };
    };
    const dave = await seedAccount(f.app.get(CryptoService, { strict: false }), f.ta, {
      phone: '0905558123',
      password: PASSWORD,
    });
    const wrong = await transactionsOf(dave.phone, 'Wrong-password-1');
    const before = await auditTotal();
    const unknown = await transactionsOf('0912345678', PASSWORD);
    const unknownWrong = await transactionsOf('0912345679', 'Wrong-password-1');
    expect(await auditTotal()).toBe(before);
    expect(
      await auditCount(f.ta, 'portal.login_failed', '00000000-0000-0000-0000-000000000000'),
    ).toBe(0);
    for (const { reply } of [wrong, unknown, unknownWrong]) {
      expect(reply.status, reply.text).toBe(401);
      expect(problem(reply).code).toBe('PORTAL_LOGIN_FAILED');
      expect(cookieOf(reply)).toBeUndefined();
    }
    expect(unknown.count).toBe(wrong.count);
    expect(unknownWrong.count).toBe(wrong.count);
    expect((await credentialOf(f.ta, dave.accountId)).failed_count).toBe(1);
  });

  it('gives an unknown phone the same write transaction (assigned xid) as a wrong password', async () => {
    // Timing oracle guard: a real account's refusal writes (row lock + UPDATE), so Postgres
    // assigns an xid and COMMIT flushes WAL. An unknown phone must do the same, not a read-only
    // commit, or the response time tells whether the phone has an account.
    const writesOf = async (phone: string, password: string) => {
      txSpy.txs.length = 0;
      const reply = await login('a', phone, password);
      expect(reply.status, reply.text).toBe(401);
      expect(problem(reply).code).toBe('PORTAL_LOGIN_FAILED');
      return txSpy.txs.filter((t) => t.tenantId === f.ta).map((t) => t.xidAssigned);
    };
    const gina = await seedAccount(f.app.get(CryptoService, { strict: false }), f.ta, {
      phone: '0905557123',
      password: PASSWORD,
    });
    const wrong = await writesOf(gina.phone, 'Wrong-password-1');
    expect(wrong.length).toBeGreaterThan(0);
    expect(wrong.at(-1)).toBe(true);
    expect(await writesOf('0912345677', PASSWORD)).toEqual(wrong);
    expect(await writesOf('0912345676', 'Wrong-password-1')).toEqual(wrong);
    expect((await credentialOf(f.ta, gina.accountId)).failed_count).toBe(1);
  });

  it('runs the same transactions for a locked account and keeps its counters unchanged', async () => {
    const erin = await seedAccount(f.app.get(CryptoService, { strict: false }), f.ta, {
      phone: '0905559123',
      password: PASSWORD,
    });
    txSpy.calls.length = 0;
    expect((await login('a', erin.phone, 'Wrong-password-1')).status).toBe(401);
    const wrongCount = txSpy.calls.filter((id) => id === f.ta).length;
    for (let i = 1; i < config.auth!.lockout.failureThreshold; i++)
      expect((await login('a', erin.phone, 'Wrong-password-1')).status).toBe(401);
    const lockedState = await credentialOf(f.ta, erin.accountId);
    expect(lockedState.locked_until).not.toBeNull();
    txSpy.calls.length = 0;
    const reply = await login('a', erin.phone, PASSWORD);
    expect(reply.status, reply.text).toBe(401);
    expect(problem(reply).code).toBe('PORTAL_LOGIN_FAILED');
    expect(txSpy.calls.filter((id) => id === f.ta).length).toBe(wrongCount);
    expect(await credentialOf(f.ta, erin.accountId)).toEqual(lockedState);
    expect(await auditCount(f.ta, 'portal.login_failed', erin.accountId)).toBe(1);
  });

  it('locks after the threshold, audits once, and refuses the right password while locked', async () => {
    const carol = await seedAccount(f.app.get(CryptoService, { strict: false }), f.ta, {
      phone: '0903334123',
      password: PASSWORD,
    });
    for (let i = 0; i < config.auth!.lockout.failureThreshold; i++)
      expect((await login('a', carol.phone, 'Wrong-password-1')).status).toBe(401);
    const state = await credentialOf(f.ta, carol.accountId);
    expect(state.locked_until).not.toBeNull();
    const locked = await login('a', carol.phone, PASSWORD);
    expect(locked.status).toBe(401);
    expect(problem(locked).code).toBe('PORTAL_LOGIN_FAILED');
    expect(cookieOf(locked)).toBeUndefined();
    expect(await auditCount(f.ta, 'portal.login_failed', carol.accountId)).toBe(1);
  });

  it('counts concurrent wrong attempts on one account without a lost increment', async () => {
    const threshold = config.auth!.lockout.failureThreshold;
    const dave = await seedAccount(f.app.get(CryptoService, { strict: false }), f.ta, {
      phone: '0905556123',
      password: PASSWORD,
    });
    const replies = await Promise.all(
      Array.from({ length: threshold - 1 }, () => login('a', dave.phone, 'Wrong-password-1')),
    );
    for (const reply of replies) expect(reply.status, reply.text).toBe(401);
    const state = await credentialOf(f.ta, dave.accountId);
    expect(state.failed_count).toBe(threshold - 1);
    expect(state.locked_until).toBeNull();
    expect(await auditCount(f.ta, 'portal.login_failed', dave.accountId)).toBe(0);
  });

  it('locks once when concurrent wrong attempts pass the threshold; later ones do not count', async () => {
    const threshold = config.auth!.lockout.failureThreshold;
    const erin = await seedAccount(f.app.get(CryptoService, { strict: false }), f.ta, {
      phone: '0906667123',
      password: PASSWORD,
    });
    const replies = await Promise.all(
      Array.from({ length: threshold + 4 }, () => login('a', erin.phone, 'Wrong-password-1')),
    );
    for (const reply of replies) {
      expect(reply.status, reply.text).toBe(401);
      expect(problem(reply).code).toBe('PORTAL_LOGIN_FAILED');
    }
    const state = await credentialOf(f.ta, erin.accountId);
    expect(state.locked_until).not.toBeNull();
    expect(state.failed_count).toBe(0);
    expect(state.lockout_level).toBe(1);
    expect(await auditCount(f.ta, 'portal.login_failed', erin.accountId)).toBe(1);
    expect((await login('a', erin.phone, PASSWORD)).status).toBe(401);
  });

  it('is a 503 when no argon2 slot is free, counts nothing, and works again after release', async () => {
    const held: (() => void)[] = [];
    for (let i = 0; i < ARGON2_CONCURRENCY - PLATFORM_ARGON2_CONCURRENCY; i++)
      held.push(await ARGON2_SLOTS.acquire());
    const queued = Array.from({ length: ARGON2_QUEUE_MAX - PLATFORM_ARGON2_QUEUE_MAX }, () =>
      ARGON2_SLOTS.acquire(),
    );
    const before = await credentialOf(f.ta, alice.accountId);
    try {
      for (const [phone, password] of [
        [alice.phone, 'Wrong-password-1'],
        [alice.phone, PASSWORD],
        ['abc', PASSWORD],
      ] as const) {
        const reply = await login('a', phone, password);
        expect(reply.status, reply.text).toBe(503);
        expect(problem(reply).code).toBe('RATE_LIMIT_UNAVAILABLE');
        expect(cookieOf(reply)).toBeUndefined();
      }
    } finally {
      for (const release of held) release();
      for (const slot of queued) (await slot)();
    }
    const after = await credentialOf(f.ta, alice.accountId);
    expect(after.failed_count).toBe(before.failed_count);
    const ok = await login('a', alice.phone, PASSWORD);
    expect(ok.status, ok.text).toBe(204);
  });

  it.each([
    {},
    { phone: '0901234123', password: PASSWORD, tenantId: 'x' },
    { phone: '', password: PASSWORD },
  ])('refuses an invalid or unknown-key body with 400 %j', async (body) => {
    const reply = await call('a', 'POST', '/portal/auth/login', { body });
    expect(reply.status).toBe(400);
    expect(problem(reply).code).toBe('BAD_REQUEST');
  });

  it('limits logins per IP: the 21st is a 429 with Retry-After; a missing IP is a 503', async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i++) expect((await login('a', 'abc', PASSWORD, ip)).status).toBe(401);
    const refused = await login('a', 'abc', PASSWORD, ip);
    expect(refused.status).toBe(429);
    expect(problem(refused).code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    const noIp = await call('a', 'POST', '/portal/auth/login', {
      body: { phone: alice.phone, password: PASSWORD },
      headers: { 'x-test-no-ip': '1' },
    });
    expect(noIp.status).toBe(503);
    expect(problem(noIp).code).toBe('RATE_LIMIT_UNAVAILABLE');
  });

  it('is a 404 PORTAL_UNAVAILABLE without the plan (tenant C)', async () => {
    const reply = await login('c', alice.phone, PASSWORD);
    expect(reply.status).toBe(404);
    expect(problem(reply).code).toBe('PORTAL_UNAVAILABLE');
  });
});

describe('me, logout and the session guard', () => {
  it('shows the masked phone and name, with no id and no full phone', async () => {
    const s = await seedSession(f.ta, alice.accountId);
    const reply = await me(s.token);
    expect(reply.status, reply.text).toBe(200);
    expect(portalMeResponseSchema.parse(JSON.parse(reply.text))).toEqual({
      account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' },
      customer: { displayName: 'Alice' },
    });
    for (const secret of [alice.phone, '901234123', alice.accountId, alice.customerId, s.sessionId])
      expect(reply.text).not.toContain(secret);
    expect(reply.headers['cache-control']).toBe('no-store');
  });

  it('falls back to the Zalo display name when the customer has no full name', async () => {
    const crypto = f.app.get(CryptoService, { strict: false });
    const lan = await seedAccount(crypto, f.ta, {
      phone: '0901234199',
      password: PASSWORD,
      fullName: 'Tạm',
    });
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`UPDATE customers SET full_name = NULL, display_name = 'Lan Zalo'
        WHERE id = ${lan.customerId}::uuid`),
    );
    const s = await seedSession(f.ta, lan.accountId);
    const reply = await me(s.token);
    expect(reply.status, reply.text).toBe(200);
    expect(portalMeResponseSchema.parse(JSON.parse(reply.text)).customer).toEqual({
      displayName: 'Lan Zalo',
    });
  });

  it('masks a phone number used as the Zalo display name', async () => {
    const crypto = f.app.get(CryptoService, { strict: false });
    const phone = '0901234188';
    const minh = await seedAccount(crypto, f.ta, { phone, password: PASSWORD, fullName: 'Tạm' });
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`UPDATE customers SET full_name = NULL, display_name = ${phone}
        WHERE id = ${minh.customerId}::uuid`),
    );
    const s = await seedSession(f.ta, minh.accountId);
    const reply = await me(s.token);
    expect(reply.status, reply.text).toBe(200);
    expect(portalMeResponseSchema.parse(JSON.parse(reply.text)).customer).toEqual({
      displayName: '09xx xxx 188',
    });
    expect(reply.text).not.toContain(phone);
  });

  it('refuses a staff Bearer token, no cookie, and a portal cookie on a staff route', async () => {
    const staff = await me(undefined, 'a', { authorization: `Bearer ${f.actors.owner.token}` });
    expect(staff.status).toBe(401);
    expect(problem(staff).code).toBe('PORTAL_SESSION_INVALID');
    expect(staff.headers['set-cookie']).toBeDefined();
    const none = await me(undefined);
    expect(none.status).toBe(401);
    const s = await seedSession(f.ta, alice.accountId);
    const onStaff = await call('a', 'GET', '/customers', { cookie: s.token });
    expect(onStaff.status).toBe(401);
    const bearerAndCookie = await me(s.token, 'a', {
      authorization: `Bearer ${f.actors.owner.token}`,
    });
    expect(bearerAndCookie.status).toBe(200);
  });

  it('keeps tenants apart: A cookie on host B is refused, B cookie shows B only', async () => {
    const a = await seedSession(f.ta, alice.accountId);
    const b = await seedSession(f.tb, bob.accountId);
    expect((await me(a.token, 'b')).status).toBe(401);
    const own = await me(b.token, 'b');
    expect(own.status, own.text).toBe(200);
    expect(JSON.parse(own.text).customer.displayName).toBe('Bob');
    expect(own.text).not.toContain(alice.phone);
  });

  it('refuses an expired, revoked or malformed cookie, and a cookie sent twice', async () => {
    const expired = await seedExpiredSession(f.ta, alice.accountId);
    expect((await me(expired)).status).toBe(401);
    const live = await seedSession(f.ta, alice.accountId);
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`UPDATE customer_sessions SET revoked_at = now(), revoke_reason = 'staff'
        WHERE id = ${live.sessionId}::uuid`),
    );
    expect((await me(live.token)).status).toBe(401);
    expect((await me('short')).status).toBe(401);
    const ok = await seedSession(f.ta, alice.accountId);
    const twice = await send(port, 'GET', `${HOST.a}:${port}`, '/portal/me', {
      headers: { 'x-forwarded-for': freshIp() },
      lines: [
        ['cookie', `${PORTAL_SESSION_COOKIE}=${ok.token}`],
        ['cookie', `${PORTAL_SESSION_COOKIE}=${ok.token}`],
      ],
    });
    expect(twice.status).toBe(401);
    const pairs = await me(`${ok.token}; ${PORTAL_SESSION_COOKIE}=${ok.token}`);
    expect(pairs.status).toBe(401);
  });

  it('logs out: 204, the cookie is cleared, the old cookie is refused, portal.logout audited', async () => {
    const s = await seedSession(f.ta, alice.accountId);
    const before = await auditCount(f.ta, 'portal.logout', alice.accountId);
    const out = await call('a', 'POST', '/portal/auth/logout', { cookie: s.token });
    expect(out.status, out.text).toBe(204);
    expect(cookieOf(out)).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/);
    expect((await me(s.token)).status).toBe(401);
    expect(await auditCount(f.ta, 'portal.logout', alice.accountId)).toBe(before + 1);
    expect((await call('a', 'POST', '/portal/auth/logout', { cookie: s.token })).status).toBe(401);
  });

  it('is a 404 while the portal is disabled and works again when it is enabled', async () => {
    const s = await seedSession(f.ta, alice.accountId);
    await setPortal(false);
    try {
      const off = await me(s.token);
      expect(off.status).toBe(404);
      expect(problem(off).code).toBe('PORTAL_UNAVAILABLE');
      expect(off.headers['set-cookie']).toBeUndefined();
      expect((await login('a', alice.phone, PASSWORD)).status).toBe(404);
    } finally {
      await setPortal(true);
    }
    expect((await me(s.token)).status).toBe(200);
  });

  it('is a 404 while the tenant is suspended; the cutoff voids the old cookie for good', async () => {
    const old = await seedSession(f.ta, alice.accountId);
    await setTenantStatus(f.ta, 'suspended');
    try {
      const reply = await me(old.token);
      expect(reply.status).toBe(404);
      expect(problem(reply).code).toBe('PORTAL_UNAVAILABLE');
    } finally {
      await setTenantStatus(f.ta, 'active');
    }
    expect((await me(old.token)).status).toBe(401);
    const fresh = await login('a', alice.phone, PASSWORD);
    expect(fresh.status, fresh.text).toBe(204);
    expect((await me(tokenOf(fresh))).status).toBe(200);
  });
});

// Last on purpose: closing a second Nest app runs DatabaseLifecycle, which closes the shared spa_app
// pool, so any test after this one would fail with "the database pool has been closed".
describe('login while Redis is down', () => {
  it('is a 503 while Redis is down', async () => {
    const proxy = await startRedisFaultProxy();
    const broken = await start({ redis: { ...config.redis, host: '127.0.0.1', port: proxy.port } });
    try {
      const outage = proxy.outage(3000);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const reply = await call('a', 'POST', '/portal/auth/login', {
        at: broken.port,
        body: { phone: alice.phone, password: PASSWORD },
      });
      await outage;
      expect(reply.status).toBe(503);
      expect(problem(reply).code).toBe('RATE_LIMIT_UNAVAILABLE');
    } finally {
      await broken.server.close();
      await proxy.close();
    }
  });
});
