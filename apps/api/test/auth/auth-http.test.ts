// Tenant auth endpoints (S1-07i) over HTTP on the real createApp (TenantMiddleware, SameOriginGuard,
// AuthGuard, ProblemFilter), with the Compose Postgres and Redis. The tenant resolver is a stub
// mapping hosts to fresh real tenants (one per test: login-limiter windows never collide). The
// definition-of-done §5 cases: the routes need no permission (S1-08); "other tenant" is the token
// and cookie of tenant A on host B, and credentials of A on B. No external service.
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { accessTokenResponseSchema, problemSchema } from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import { userCredentials, users, userSessions } from '../../src/db/schema/index.js';
import { LoginService } from '../../src/modules/auth/login.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { SESSION_CHECK_RETRY_AFTER_S } from '../../src/modules/auth/auth.guard.js';
import { signAccessToken } from '../../src/modules/auth/token.service.js';
import { type ApiConfig, loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { answerClientQuery, spyClientQueries } from '../support/db.js';
import { type Reply, send as sendRaw } from '../support/http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const base = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = base.auth!;
const PASSWORD = 'correct horse battery';
const PHONE = '+84912345678';
const PHONE_NATIONAL = '0912 345 678';
const hosts = new Map<string, string>();
const passwords = new PasswordService();
let hash: string | undefined;

const resolver = {
  resolve: async (req: IncomingMessage) => {
    const tenantId = hosts.get((req.headers.host ?? '').split(':', 1)[0]!);
    if (tenantId === undefined) throw new Error('unknown host in test');
    return tenantId;
  },
};

let app: NestExpressApplication | undefined;
let port = 0;
let logs: string[] = [];

async function start(config: ApiConfig = base) {
  logs = [];
  const logger = createLogger('info', { write: (line: string) => void logs.push(line) });
  app = await createApp(config, logger, [], { tenantResolver: resolver });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
}
afterEach(async () => {
  await app?.close();
  app = undefined;
});
afterAll(() => closeDatabase());

/** A fresh tenant on its own host with one active user (email + phone, a password). */
async function spa() {
  hash ??= await passwords.hash(PASSWORD);
  const tenantId = await createTestTenant('Spa auth http');
  const host = `t${tenantId.replaceAll('-', '').slice(-12)}.spa.localhost`;
  hosts.set(host, tenantId);
  const userId = uuidv7();
  const email = `lan-${userId.slice(-8)}@spa.vn`;
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: 'Lan',
      email,
      phoneE164: PHONE,
      status: 'active',
    });
    await tx.insert(userCredentials).values({ tenantId, userId, passwordHash: hash! });
  });
  return { tenantId, host, userId, email };
}

const json = (reply: Reply) => JSON.parse(reply.text) as Record<string, unknown>;
const post = (host: string, path: string, body: unknown, lines: [string, string][] = []) =>
  sendRaw(port, 'POST', `${host}:${port}`, path, {
    body: body === undefined ? null : JSON.stringify(body),
    lines,
  });
const login = (host: string, identifier: string, password = PASSWORD) =>
  post(host, '/auth/login', { identifier, password });
const withCookie = (token: string): [string, string][] => [['cookie', `spa_refresh=${token}`]];
const bearer = (token: string): [string, string][] => [['authorization', `Bearer ${token}`]];

/** The spa_refresh Set-Cookie line of `reply` (exactly one), parsed. */
function refreshCookie(reply: Reply) {
  const lines = (reply.headers['set-cookie'] ?? []).filter((l) => l.startsWith('spa_refresh='));
  expect(lines).toHaveLength(1);
  const [pair, ...attributes] = lines[0]!.split(/;\s*/);
  return {
    value: decodeURIComponent(pair!.slice('spa_refresh='.length)),
    attributes: attributes.map((a) => a.split('=', 1)[0]!.toLowerCase()).sort(),
    expires: new Date(attributes.find((a) => a.startsWith('Expires='))!.slice(8)),
    path: attributes.find((a) => a.startsWith('Path='))?.slice(5),
  };
}
const cleared = (reply: Reply) => refreshCookie(reply).expires.getTime() <= Date.now();

function expectProblem(reply: Reply, status: number, code: string) {
  expect(reply.status).toBe(status);
  expect(problemSchema.parse(json(reply))).toMatchObject({ status, code });
}

describe('POST /auth/login', () => {
  it('logs in by email or phone: access token in the body, refresh token in a strict cookie', async () => {
    await start();
    const { host, email } = await spa();
    for (const identifier of [email.toUpperCase(), PHONE_NATIONAL]) {
      const reply = await login(host, identifier);
      expect(reply.status).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const body = accessTokenResponseSchema.parse(json(reply));
      expect(body).toMatchObject({ tokenType: 'Bearer', expiresIn: auth.accessTokenTtlSeconds });
      const cookie = refreshCookie(reply);
      expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(cookie.attributes).toEqual(['expires', 'httponly', 'path', 'samesite', 'secure']);
      expect(cookie.path).toBe('/api/auth');
      expect(reply.headers['set-cookie']!.join()).toMatch(/SameSite=Strict/);
      expect(reply.text).not.toContain(cookie.value); // the refresh token never in the body
      // The access token authenticates (logout is the one authenticated auth route).
      expect((await post(host, '/auth/logout', undefined, bearer(body.accessToken))).status).toBe(
        204,
      );
    }
  });

  it('answers wrong password, unknown user and another tenant with one identical 401', async () => {
    await start();
    const a = await spa();
    const b = await spa();
    const replies = [
      await login(a.host, a.email, 'wrong password'),
      await login(a.host, 'nobody@spa.vn'),
      await login(b.host, a.email), // A's credentials on B's host
      await login(a.host, 'not a phone'),
    ];
    for (const reply of replies) {
      expectProblem(reply, 401, 'AUTH_INVALID_CREDENTIALS');
      expect(reply.headers['set-cookie']).toBeUndefined();
    }
    // Identical but for the per-request id; same headers too.
    const shapes = replies.map((r) => {
      const body = json(r);
      delete body.requestId;
      return JSON.stringify([body, r.headers['content-type'], r.headers['cache-control']]);
    });
    expect(new Set(shapes).size).toBe(1);
  });

  it('refuses a body that is not a login body (400), ids never come from it', async () => {
    await start();
    const { host, email, tenantId } = await spa();
    for (const body of [
      { identifier: email },
      { identifier: email, password: PASSWORD, tenantId },
      [],
    ]) {
      expectProblem(await post(host, '/auth/login', body), 400, 'BAD_REQUEST');
    }
  });

  it('after the IP limit the next attempt is 429 with Retry-After, before any credential work', async () => {
    await start({ ...base, auth: { ...auth, ipLimit: { maxFailures: 3, windowSeconds: 600 } } });
    const { host, email } = await spa();
    for (let i = 0; i < 3; i++) expect((await login(host, email, 'nope')).status).toBe(401);
    for (const password of ['nope', PASSWORD]) {
      const reply = await login(host, email, password);
      expectProblem(reply, 429, 'AUTH_TOO_MANY_ATTEMPTS');
      expect(Number(reply.headers['retry-after'])).toBeGreaterThan(0);
    }
  });

  it('fails closed with 503 + Retry-After when the limiter Redis is unreachable', async () => {
    await start({ ...base, redis: { ...base.redis, port: 1 } });
    const { host, email } = await spa();
    const reply = await login(host, email);
    expectProblem(reply, 503, 'SERVICE_UNAVAILABLE');
    expect(reply.headers['retry-after']).toBe('5');
    expect(reply.headers['set-cookie']).toBeUndefined();
  });

  it('does the same argon2 work for an unknown user as for a wrong password (timing smoke)', async () => {
    await start({ ...base, auth: { ...auth, ipLimit: { maxFailures: 1000, windowSeconds: 600 } } });
    const { host, email } = await spa();
    await login(host, email, 'warm up');
    const verify = vi.spyOn(PasswordService.prototype, 'verify');
    const times: Record<string, number[]> = { unknown: [], wrong: [] };
    // Interleaved samples: both paths see the same load at every step.
    for (let i = 0; i < 8; i++) {
      for (const [kind, identifier] of [
        ['unknown', 'nobody@spa.vn'],
        ['wrong', email],
      ] as const) {
        const started = performance.now();
        expect((await login(host, identifier, 'wrong password')).status).toBe(401);
        times[kind]!.push(performance.now() - started);
      }
    }
    // The security property, deterministic whatever the load: exactly one verification per
    // attempt, real or dummy (an unknown user must pay the same argon2 verification).
    expect(verify).toHaveBeenCalledTimes(16);
    verify.mockRestore();
    // Wide smoke on top: the minimum is the least load-sensitive statistic (load only adds time).
    // The 50 ms parity bound is the serial suite's (password-timing). A missing dummy hash would
    // make the unknown path a small fraction of one argon2 run, far below a quarter of the wrong one.
    expect(Math.min(...times.unknown!)).toBeGreaterThan(Math.min(...times.wrong!) / 4);
  });
});

describe('POST /auth/refresh', () => {
  it('rotates; a reused token revokes the whole session, clears the cookie, kills access', async () => {
    await start();
    const { host, email, tenantId } = await spa();
    const first = await login(host, email);
    const access = accessTokenResponseSchema.parse(json(first)).accessToken;
    const old = refreshCookie(first).value;
    const rotated = await post(host, '/auth/refresh', undefined, withCookie(old));
    expect(rotated.status).toBe(200);
    accessTokenResponseSchema.parse(json(rotated));
    const next = refreshCookie(rotated).value;
    expect(next).not.toBe(old);

    const replay = await post(host, '/auth/refresh', undefined, withCookie(old));
    expectProblem(replay, 401, 'AUTH_REFRESH_INVALID');
    expect(cleared(replay)).toBe(true);
    expectProblem(
      await post(host, '/auth/refresh', undefined, withCookie(next)),
      401,
      'AUTH_REFRESH_INVALID',
    );
    const [session] = await withTenant(tenantId, (tx) =>
      tx.select({ reason: userSessions.revokeReason }).from(userSessions),
    );
    expect(session?.reason).toBe('refresh_reuse');
    // The still-unexpired access token of that session is refused at once.
    const logout = await post(host, '/auth/logout', undefined, bearer(access));
    expectProblem(logout, 401, 'AUTH_UNAUTHENTICATED');
  });

  it('refuses a missing, malformed or duplicated cookie and clears it', async () => {
    await start();
    const { host } = await spa();
    for (const lines of [
      [],
      withCookie('abc'),
      [['cookie', `spa_refresh=${'A'.repeat(43)}; spa_refresh=${'B'.repeat(43)}`]],
    ] as [string, string][][]) {
      const reply = await post(host, '/auth/refresh', undefined, lines);
      expectProblem(reply, 401, 'AUTH_REFRESH_INVALID');
      expect(cleared(reply)).toBe(true);
    }
  });
});

describe('POST /auth/logout', () => {
  it('revokes the own session, clears the cookie; a second logout is a 401 that clears it too', async () => {
    await start();
    const { host, email, tenantId, userId } = await spa();
    const first = await login(host, email);
    const { accessToken } = accessTokenResponseSchema.parse(json(first));
    const out = await post(host, '/auth/logout', undefined, bearer(accessToken));
    expect(out.status).toBe(204);
    expect(cleared(out)).toBe(true);
    const sessions = await withTenant(tenantId, (tx) =>
      tx
        .select({ reason: userSessions.revokeReason })
        .from(userSessions)
        .where(eq(userSessions.userId, userId)),
    );
    expect(sessions).toEqual([{ reason: 'self' }]);
    const again = await post(host, '/auth/logout', undefined, bearer(accessToken));
    expectProblem(again, 401, 'AUTH_UNAUTHENTICATED');
    expect(cleared(again)).toBe(true);
    const refresh = await post(
      host,
      '/auth/refresh',
      undefined,
      withCookie(refreshCookie(first).value),
    );
    expectProblem(refresh, 401, 'AUTH_REFRESH_INVALID');
  });
});

describe('POST /auth/login with the tenant login OTP (S1-11d)', () => {
  it('maps otp_required to 200 with no cookie or token', async () => {
    await start();
    const { host } = await spa();
    const expiresAt = new Date('2030-01-01T00:00:00Z');
    const challengeId = uuidv7();
    vi.spyOn(LoginService.prototype, 'login').mockResolvedValueOnce({
      kind: 'otp_required',
      challengeId,
      expiresAt,
    });
    const reply = await login(host, 'lan@spa.vn');
    expect(reply.status).toBe(200);
    expect(json(reply)).toEqual({
      status: 'otp_required',
      challengeId,
      expiresAt: expiresAt.toISOString(),
    });
    expect(JSON.stringify(reply.headers)).not.toMatch(/set-cookie/i);
  });

  it('runtime default (no channel): 503 OTP_CHANNEL_UNAVAILABLE, no session, never password-only', async () => {
    await start();
    const { host, tenantId, email } = await spa();
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = '{"loginOtp":"on"}'`),
    );
    const reply = await login(host, email);
    expect(reply.status).toBe(503);
    expect(json(reply).code).toBe('OTP_CHANNEL_UNAVAILABLE');
    expect(reply.headers['retry-after']).toBeDefined();
    expect(JSON.stringify(reply.headers)).not.toMatch(/set-cookie/i);
    const n = await withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM user_sessions`,
      );
      return rows[0]!.n;
    });
    expect(n).toBe(0);
  });
});

describe('logout with an expired access token, and database outages', () => {
  it('an expired token keeps the cookie: the client refreshes, then the logout revokes', async () => {
    await start();
    const { host, email, tenantId, userId } = await spa();
    const first = await login(host, email);
    const { accessToken } = accessTokenResponseSchema.parse(json(first));
    const claims = JSON.parse(Buffer.from(accessToken.split('.')[1]!, 'base64url').toString()) as {
      sid: string;
    };
    const subject = { tid: tenantId, sub: userId, sid: claims.sid };
    const expired = await signAccessToken(auth, subject, Date.now() - 20 * 60 * 1000);
    const refused = await post(host, '/auth/logout', undefined, bearer(expired));
    expectProblem(refused, 401, 'AUTH_TOKEN_EXPIRED');
    expect(refused.headers['set-cookie']).toBeUndefined();
    const refreshed = await post(
      host,
      '/auth/refresh',
      undefined,
      withCookie(refreshCookie(first).value),
    );
    expect(refreshed.status).toBe(200);
    const fresh = accessTokenResponseSchema.parse(json(refreshed)).accessToken;
    expect((await post(host, '/auth/logout', undefined, bearer(fresh))).status).toBe(204);
    const sessions = await withTenant(tenantId, (tx) =>
      tx.select({ reason: userSessions.revokeReason }).from(userSessions),
    );
    expect(sessions).toEqual([{ reason: 'self' }]);
  });

  it('an unreachable database during refresh is a quiet 503 with Retry-After, not a 500', async () => {
    await start();
    const { host, email } = await spa();
    const first = await login(host, email);
    const cookie = withCookie(refreshCookie(first).value);
    // Capture the rotation statement from one refresh, then make it fail like a lost database.
    const spy = spyClientQueries();
    const ok = await post(host, '/auth/refresh', undefined, cookie);
    spy.restore();
    expect(ok.status).toBe(200);
    const text = spy.calls.map((c) => c.text).find((t) => t.includes('refresh_tokens'));
    const lost = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const answer = answerClientQuery(text!, lost);
    try {
      const reply = await post(
        host,
        '/auth/refresh',
        undefined,
        withCookie(refreshCookie(ok).value),
      );
      expectProblem(reply, 503, 'SERVICE_UNAVAILABLE');
      expect(reply.headers['retry-after']).toBe(String(SESSION_CHECK_RETRY_AFTER_S));
    } finally {
      answer.restore();
    }
    expect(logs.some((l) => l.includes('"msg":"request failed"'))).toBe(false); // quiet
  });
});

describe('tenant isolation and request checks', () => {
  it("refuses tenant A's access token and refresh cookie on tenant B's host", async () => {
    await start();
    const a = await spa();
    const b = await spa();
    const first = await login(a.host, a.email);
    const { accessToken } = accessTokenResponseSchema.parse(json(first));
    expectProblem(
      await post(b.host, '/auth/logout', undefined, bearer(accessToken)),
      401,
      'AUTH_UNAUTHENTICATED',
    );
    const cookie = withCookie(refreshCookie(first).value);
    expectProblem(
      await post(b.host, '/auth/refresh', undefined, cookie),
      401,
      'AUTH_REFRESH_INVALID',
    );
    // Still valid on its own host: nothing on B touched A's session.
    expect((await post(a.host, '/auth/refresh', undefined, cookie)).status).toBe(200);
  });

  it.each(['/auth/login', '/auth/refresh', '/auth/logout'])(
    '%s refuses a cross-site request (SameOriginGuard 403) before any auth work',
    async (path) => {
      await start();
      const { host, email } = await spa();
      const reply = await sendRaw(port, 'POST', `${host}:${port}`, path, {
        body: JSON.stringify({ identifier: email, password: PASSWORD }),
        headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      });
      expectProblem(reply, 403, 'FORBIDDEN');
      expect(reply.headers['set-cookie']).toBeUndefined();
    },
  );

  it('logs no password, token, cookie or phone number', async () => {
    await start();
    const { host, email } = await spa();
    const first = await login(host, PHONE_NATIONAL);
    const { accessToken } = accessTokenResponseSchema.parse(json(first));
    const refresh = refreshCookie(first).value;
    await login(host, email, 'my secret wrong password');
    const rotated = await post(host, '/auth/refresh', undefined, withCookie(refresh));
    await post(host, '/auth/refresh', undefined, withCookie(refresh)); // reuse
    await post(host, '/auth/logout', undefined, bearer(accessToken));
    await post(host, '/auth/login', { identifier: PHONE_NATIONAL, password: PASSWORD, extra: 1 });
    await app!.close();
    app = undefined;
    const text = logs.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of [
      PASSWORD,
      'my secret wrong password',
      accessToken.split('.')[2]!,
      refresh,
      refreshCookie(rotated).value,
      '912345678',
      '912 345 678',
      email,
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});
