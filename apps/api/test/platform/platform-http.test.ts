// Super Admin auth endpoints (S1-15m; US-ADM-01, Q-16 (a); CLAUDE.md invariants 1 (exception 3), 2,
// 7, 8) over HTTP on the real createApp (TenantMiddleware, SameOriginGuard, AuthGuard +
// PlatformGuard, ProblemFilter) with the Compose Postgres (spa_platform) and Redis, in both
// deployment modes. The loopback peer is a trusted proxy here so every test sends its own fresh
// client address (X-Forwarded-For): the platform IP limit (one fixed scope) never carries windows
// over from earlier runs or other tests. Admins written here stay behind with fresh emails
// (spa_platform cannot delete them). No external service.
import { randomInt } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { platformAccessTokenResponseSchema, problemSchema } from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import { platformAdmins, platformAuditLogs } from '../../src/db/schema/index.js';
import { LoginLimiter, LoginLimiterError } from '../../src/modules/auth/login-limiter.js';
import {
  ARGON2_CONCURRENCY,
  ARGON2_QUEUE_MAX,
  ARGON2_SLOTS,
  LoginBusyError,
  PLATFORM_ARGON2_CONCURRENCY,
  PLATFORM_ARGON2_QUEUE_MAX,
  PLATFORM_ARGON2_SLOTS,
} from '../../src/modules/auth/login.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { signAccessToken, verifyAccessToken } from '../../src/modules/auth/token.service.js';
import { insertAdmin } from '../../src/modules/platform/auth/admins.repository.js';
import { PlatformLoginService } from '../../src/modules/platform/auth/login.service.js';
import { ConfigPlatformKeyProvider } from '../../src/modules/platform/auth/platform-key-provider.js';
import {
  PlatformTokenService,
  signPlatformAccessToken,
} from '../../src/modules/platform/auth/platform-token.service.js';
import { hotp, TotpService, totpStep } from '../../src/modules/platform/auth/totp.service.js';
import { type ApiConfig, loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatform } from '../../src/platform/db/index.js';
import {
  createOpenApiDocument,
  PLATFORM_BEARER_SCHEME,
} from '../../src/platform/openapi/document.js';
import { type Reply, send as sendRaw } from '../support/http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const PASSWORD = 'Mật khẩu quản trị 123';
const COOKIE = 'spa_platform_refresh';
const TENANT_HOST = 'pa-acme.spa.localhost';
const passwords = new PasswordService();
let HASH = '';
let tenantId = '';

const multi = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const PLATFORM = multi.platformHost!;
let single: ApiConfig;
const resolver = {
  resolve: async (req: IncomingMessage) => {
    if ((req.headers.host ?? '').split(':', 1)[0] === TENANT_HOST) return tenantId;
    throw new Error('unknown host in test');
  },
};

let app: NestExpressApplication | undefined;
let config = multi;
let port = 0;
let logs: string[] = [];

/** createApp behind a trusted loopback proxy; single_tenant uses its configured tenant. */
async function start(base: ApiConfig = multi) {
  config = { ...base, trustProxy: ['127.0.0.1'] };
  logs = [];
  const logger = createLogger('info', { write: (line: string) => void logs.push(line) });
  const options = base === single ? {} : { tenantResolver: resolver };
  app = await createApp(config, logger, [], options);
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
}

const hextet = () => randomInt(1, 0x10000).toString(16);
const freshIp = () => `2001:db8:${hextet()}:${hextet()}::1`;
type Lines = [string, string][];
const post = (host: string, path: string, body: unknown, lines: Lines = [], ip = freshIp()) =>
  sendRaw(port, 'POST', `${host}:${port}`, path, {
    body: body === undefined ? null : JSON.stringify(body),
    lines: [['x-forwarded-for', ip], ...lines],
  });
const bearer = (token: string): Lines => [['authorization', `Bearer ${token}`]];
const cookie = (value: string, name = COOKIE): Lines => [['cookie', `${name}=${value}`]];
const json = (reply: Reply) => JSON.parse(reply.text) as Record<string, unknown>;

function expectProblem(reply: Reply, status: number, code: string) {
  expect(reply.status).toBe(status);
  expect(problemSchema.parse(json(reply))).toMatchObject({ status, code });
}

/** The platform Set-Cookie line of `reply` (exactly one), parsed; never a tenant cookie. */
function refreshCookie(reply: Reply) {
  const set = reply.headers['set-cookie'] ?? [];
  expect(set.filter((l) => l.startsWith('spa_refresh='))).toEqual([]);
  const lines = set.filter((l) => l.startsWith(`${COOKIE}=`));
  expect(lines).toHaveLength(1);
  const [pair, ...attributes] = lines[0]!.split(/;\s*/);
  return {
    value: decodeURIComponent(pair!.slice(COOKIE.length + 1)),
    attributes: attributes.map((a) => a.split('=', 1)[0]!.toLowerCase()).sort(),
    expires: new Date(attributes.find((a) => a.startsWith('Expires='))!.slice(8)),
    path: attributes.find((a) => a.startsWith('Path='))?.slice(5),
    sameSite: attributes.find((a) => a.startsWith('SameSite='))?.slice(9),
  };
}
/** Cleared with the attributes it was set with: host-only, same path, flags. */
function expectCleared(reply: Reply) {
  const c = refreshCookie(reply);
  expect(c.expires.getTime()).toBeLessThanOrEqual(Date.now());
  expect(c.value).toBe('');
  expect([c.attributes, c.path, c.sameSite]).toEqual([
    ['expires', 'httponly', 'path', 'samesite', 'secure'],
    '/api/platform/auth',
    'Strict',
  ]);
}

/** An active Super Admin with PASSWORD and a fresh TOTP secret (codes at real time). */
async function admin() {
  const totp = new TotpService(new ConfigPlatformKeyProvider(config));
  const secret = totp.generateSecret();
  const { id, totpSecretEnc } = await totp.sealForNewAdmin(secret);
  const email = `root-${id}@example.vn`;
  const step = totpStep(Date.now());
  await withPlatform((tx) =>
    insertAdmin(tx, {
      id,
      email,
      fullName: 'Quản trị',
      passwordHash: HASH,
      totpSecretEnc,
      confirmedStep: step - 5,
    }),
  );
  return { id, email, code: (s = totpStep(Date.now())) => hotp(secret, s) };
}
type Admin = Awaited<ReturnType<typeof admin>>;
const login = (a: Admin, extra: Partial<Record<string, unknown>> = {}, host = PLATFORM) =>
  post(host, '/platform/auth/login', {
    email: a.email,
    password: PASSWORD,
    totpCode: a.code(),
    ...extra,
  });
/** A successful login: the access token and the refresh cookie. */
async function signedIn(a?: Admin) {
  const who = a ?? (await admin());
  const reply = await login(who);
  expect(reply.status).toBe(200);
  const body = platformAccessTokenResponseSchema.parse(json(reply));
  return { admin: who, token: body.accessToken, refresh: refreshCookie(reply).value, reply };
}
const actions = (adminId: string) =>
  withPlatform((tx) =>
    tx
      .select({ action: platformAuditLogs.action, after: platformAuditLogs.after })
      .from(platformAuditLogs)
      .where(eq(platformAuditLogs.adminId, adminId))
      .orderBy(platformAuditLogs.createdAt, platformAuditLogs.id),
  );

beforeAll(async () => {
  HASH = await passwords.hash(PASSWORD);
  tenantId = await createTestTenant('Spa platform http');
  single = loadApiConfig({
    ...process.env,
    NODE_ENV: 'test',
    DEPLOYMENT_MODE: 'single_tenant',
    SINGLE_TENANT_ID: tenantId,
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
});
afterAll(() => closeDatabase());

describe('POST /platform/auth/login', () => {
  it('logs in with email, password and TOTP: platform token, host-only strict cookie, audit', async () => {
    await start();
    const { admin: a, token, refresh, reply } = await signedIn();
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(json(reply)).toMatchObject({ tokenType: 'Bearer', expiresIn: 900 });
    const c = refreshCookie(reply);
    expect(refresh).toMatch(/^[\w-]{43}$/);
    // Host-only: no Domain attribute; the platform path; never the tenant cookie.
    expect([c.attributes, c.path, c.sameSite]).toEqual([
      ['expires', 'httponly', 'path', 'samesite', 'secure'],
      '/api/platform/auth',
      'Strict',
    ]);
    expect(c.expires.getTime()).toBeGreaterThan(Date.now() + 11 * 3600_000);
    expect(reply.text).not.toContain(refresh);
    // A platform token: verified by the platform key, refused by the tenant verification.
    expect(await new PlatformTokenService(config).verify(token)).toMatchObject({ sub: a.id });
    await expect(verifyAccessToken(config.auth!, token)).rejects.toThrow();
    expect((await actions(a.id)).map((r) => r.action)).toEqual(['platform.auth.login_succeeded']);
  });

  it('answers every credential failure with one identical 401 and never a session', async () => {
    await start();
    const a = await admin();
    const disabled = await admin();
    await withPlatform((tx) =>
      tx
        .update(platformAdmins)
        .set({ status: 'disabled' })
        .where(eq(platformAdmins.id, disabled.id)),
    );
    const used = await admin();
    const usedCode = used.code();
    expect((await login(used, { totpCode: usedCode })).status).toBe(200);
    const wrongCode = String((Number(a.code()) + 1) % 1_000_000).padStart(6, '0');
    const replies = [
      await login(a, { password: 'wrong password' }),
      await login(a, { totpCode: wrongCode }),
      await login(a, { email: 'nobody@example.vn' }),
      await login(disabled),
      await login(used, { totpCode: usedCode }), // a replayed (consumed) code
      await login(a, { email: 'not an email' }),
    ];
    for (const reply of replies) {
      expectProblem(reply, 401, 'PLATFORM_AUTH_INVALID_CREDENTIALS');
      expect(reply.headers['set-cookie']).toBeUndefined();
      const { status, code, title, type } = json(reply);
      expect({ status, code, title, type }).toEqual({
        status: 401,
        code: 'PLATFORM_AUTH_INVALID_CREDENTIALS',
        title: 'Unauthorized',
        type: 'about:blank',
      });
    }
  });

  it('refuses a password alone, a malformed code and any other body shape with 400', async () => {
    await start();
    const a = await admin();
    const bodies = [
      { email: a.email, password: PASSWORD },
      { email: a.email, password: PASSWORD, totpCode: '12345' },
      { email: a.email, password: PASSWORD, totpCode: a.code(), tenantId },
      { identifier: a.email, password: PASSWORD },
    ];
    for (const body of bodies) {
      expectProblem(await post(PLATFORM, '/platform/auth/login', body), 400, 'BAD_REQUEST');
    }
    expect(await actions(a.id)).toEqual([]);
  });

  it('limits failed logins per address: 429 with Retry-After, then even the right factors wait', async () => {
    const base = {
      ...multi,
      auth: { ...multi.auth!, ipLimit: { maxFailures: 2, windowSeconds: 600 } },
    };
    await start(base);
    const a = await admin();
    const ip = freshIp();
    const attempt = (extra = {}) =>
      post(
        PLATFORM,
        '/platform/auth/login',
        { email: a.email, password: PASSWORD, totpCode: a.code(), ...extra },
        [],
        ip,
      );
    for (let i = 0; i < 2; i++) {
      expect((await attempt({ password: 'wrong' })).status).toBe(401);
    }
    const limited = await attempt();
    expectProblem(limited, 429, 'PLATFORM_AUTH_TOO_MANY_ATTEMPTS');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    // Another address is not limited.
    expect((await login(a)).status).toBe(200);
  });

  it('has its own reserved argon2 slots; a full queue or a Redis outage is a 503', async () => {
    await start();
    const service = app!.get(PlatformLoginService) as unknown as { deps: { slots: unknown } };
    expect(service.deps.slots).toBe(PLATFORM_ARGON2_SLOTS);
    // Reserved out of the process-wide bound, never added to it.
    expect([PLATFORM_ARGON2_CONCURRENCY, PLATFORM_ARGON2_QUEUE_MAX]).toEqual([1, 4]);
    const a = await admin();
    vi.spyOn(PLATFORM_ARGON2_SLOTS, 'acquire').mockRejectedValueOnce(new LoginBusyError());
    const busy = await login(a);
    expectProblem(busy, 503, 'SERVICE_UNAVAILABLE');
    expect(busy.headers['retry-after']).toBe('1');
    vi.spyOn(LoginLimiter.prototype, 'admit').mockRejectedValueOnce(new LoginLimiterError());
    const down = await login(a);
    expectProblem(down, 503, 'SERVICE_UNAVAILABLE');
    expect(down.headers['retry-after']).toBe('5');
  });

  it('a flood of tenant logins never starves the Super Admin login', async () => {
    await start();
    const a = await admin();
    // Saturate the tenant pool: every running slot held and its queue full.
    const held = await Promise.all(
      Array.from({ length: ARGON2_CONCURRENCY - PLATFORM_ARGON2_CONCURRENCY }, () =>
        ARGON2_SLOTS.acquire(),
      ),
    );
    const queued = Array.from({ length: ARGON2_QUEUE_MAX - PLATFORM_ARGON2_QUEUE_MAX }, () =>
      ARGON2_SLOTS.acquire(),
    );
    try {
      await expect(ARGON2_SLOTS.acquire()).rejects.toThrow(LoginBusyError);
      expect((await login(a)).status).toBe(200);
    } finally {
      for (const release of held) release();
      for (const waiting of queued) (await waiting)();
    }
  });

  it('logs no password, TOTP code, email or token', async () => {
    await start();
    const a = await admin();
    const code = a.code();
    const { token, refresh } = await signedIn(a);
    await login(a, { password: 'wrong password', totpCode: code });
    await app!.close();
    app = undefined;
    const text = logs.join('\n');
    for (const secret of [PASSWORD, 'wrong password', a.email, token.split('.')[2]!, refresh]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(new RegExp(`"${code}"`));
  });
});

describe('POST /platform/auth/refresh', () => {
  it('rotates the cookie; reuse revokes the session and clears the cookie', async () => {
    await start();
    const { admin: a, refresh } = await signedIn();
    const rotated = await post(PLATFORM, '/platform/auth/refresh', undefined, cookie(refresh));
    expect(rotated.status).toBe(200);
    expect(rotated.headers['cache-control']).toBe('no-store');
    const body = platformAccessTokenResponseSchema.parse(json(rotated));
    const next = refreshCookie(rotated).value;
    expect(next).not.toBe(refresh);
    const reused = await post(PLATFORM, '/platform/auth/refresh', undefined, cookie(refresh));
    expectProblem(reused, 401, 'PLATFORM_AUTH_REFRESH_INVALID');
    expectCleared(reused);
    // The whole session is revoked: the rotated cookie and its access token fail too.
    expectProblem(
      await post(PLATFORM, '/platform/auth/refresh', undefined, cookie(next)),
      401,
      'PLATFORM_AUTH_REFRESH_INVALID',
    );
    expectProblem(
      await post(PLATFORM, '/platform/auth/logout', undefined, bearer(body.accessToken)),
      401,
      'AUTH_UNAUTHENTICATED',
    );
    const reasons = (await actions(a.id)).map(
      (r) => (r.after as { reason?: string } | null)?.reason,
    );
    expect(reasons).toContain('refresh_reuse');
  });

  it('refuses a missing, unknown, repeated or tenant-named cookie and clears it', async () => {
    await start();
    const { refresh } = await signedIn();
    const presented: Lines[] = [
      [],
      cookie('x'.repeat(43)),
      [['cookie', `${COOKIE}=${refresh}; ${COOKIE}=${refresh}`]],
      cookie(refresh, 'spa_refresh'),
    ];
    for (const lines of presented) {
      const reply = await post(PLATFORM, '/platform/auth/refresh', undefined, lines);
      expectProblem(reply, 401, 'PLATFORM_AUTH_REFRESH_INVALID');
      expectCleared(reply);
    }
    // None of those consumed the real one.
    expect(
      (await post(PLATFORM, '/platform/auth/refresh', undefined, cookie(refresh))).status,
    ).toBe(200);
  });
});

describe('POST /platform/auth/logout', () => {
  it('revokes the session, clears the cookie and refuses the unexpired token at once', async () => {
    await start();
    const { admin: a, token, refresh } = await signedIn();
    const reply = await post(PLATFORM, '/platform/auth/logout', undefined, bearer(token));
    expect(reply.status).toBe(204);
    expect(reply.headers['cache-control']).toBe('no-store');
    expectCleared(reply);
    const again = await post(PLATFORM, '/platform/auth/logout', undefined, bearer(token));
    expectProblem(again, 401, 'AUTH_UNAUTHENTICATED');
    expectCleared(again); // AuthGuard's 401 clears the cookie
    expectProblem(
      await post(PLATFORM, '/platform/auth/refresh', undefined, cookie(refresh)),
      401,
      'PLATFORM_AUTH_REFRESH_INVALID',
    );
    expect((await actions(a.id)).map((r) => r.action)).toEqual([
      'platform.auth.login_succeeded',
      'platform.auth.logout',
      'platform.auth.session_revoked',
    ]);
  });

  it('refuses no token, a tenant token, a foreign key and an expired token', async () => {
    await start();
    const { admin: a, token } = await signedIn();
    const sub = { sub: a.id, sid: (await new PlatformTokenService(config).verify(token)).sid };
    const tenant = await signAccessToken(config.auth!, { tid: tenantId, ...sub });
    const tenantKey = await signPlatformAccessToken(
      { ...config.platformAuth!, jwtSecret: config.auth!.jwtSecret },
      sub,
    );
    const none = await post(PLATFORM, '/platform/auth/logout', undefined);
    expectProblem(none, 401, 'AUTH_UNAUTHENTICATED');
    expect(none.headers['www-authenticate']).toBe('Bearer');
    for (const t of [tenant, tenantKey, `${token}x`]) {
      const reply = await post(PLATFORM, '/platform/auth/logout', undefined, bearer(t));
      expectProblem(reply, 401, 'AUTH_UNAUTHENTICATED');
      expect(reply.headers['www-authenticate']).toBe('Bearer error="invalid_token"');
    }
    const expired = await signPlatformAccessToken(config.platformAuth!, sub, Date.now() - 3600_000);
    const late = await post(PLATFORM, '/platform/auth/logout', undefined, bearer(expired));
    expectProblem(late, 401, 'AUTH_TOKEN_EXPIRED');
    expect(late.headers['set-cookie']).toBeUndefined(); // the client refreshes: cookie kept
    // The session survived all of it.
    expect((await post(PLATFORM, '/platform/auth/logout', undefined, bearer(token))).status).toBe(
      204,
    );
  });

  it('a platform token never authenticates a tenant route', async () => {
    await start();
    const { token } = await signedIn();
    const reply = await post(TENANT_HOST, '/auth/logout', undefined, bearer(token));
    expectProblem(reply, 401, 'AUTH_UNAUTHENTICATED');
  });
});

describe('same-origin policy', () => {
  it('refuses cross-site state changes before any credential is checked', async () => {
    await start();
    const { admin: a, token } = await signedIn();
    const crossSite = [
      { origin: 'https://evil.example' },
      { origin: undefined, 'sec-fetch-site': 'cross-site' },
    ];
    for (const headers of crossSite) {
      for (const path of ['login', 'refresh', 'logout']) {
        const reply = await sendRaw(port, 'POST', `${PLATFORM}:${port}`, `/platform/auth/${path}`, {
          body: JSON.stringify({ email: a.email, password: PASSWORD, totpCode: a.code() }),
          headers,
          lines: [['x-forwarded-for', freshIp()], ...bearer(token)],
        });
        expectProblem(reply, 403, 'FORBIDDEN');
      }
    }
    const plain = await sendRaw(port, 'POST', `${PLATFORM}:${port}`, '/platform/auth/login', {
      body: 'x',
      headers: { 'content-type': 'text/plain' },
    });
    expectProblem(plain, 415, 'UNSUPPORTED_MEDIA_TYPE');
    // The cross-site logouts revoked nothing.
    expect((await post(PLATFORM, '/platform/auth/logout', undefined, bearer(token))).status).toBe(
      204,
    );
  });
});

describe.each([false, true])('host isolation (single_tenant: %s)', (isSingle) => {
  const base = () => (isSingle ? single : multi);

  it('serves the platform routes on PLATFORM_HOST only', async () => {
    await start(base());
    const a = await admin();
    expect((await login(a)).status).toBe(200);
    const { token } = await signedIn();
    for (const host of [TENANT_HOST, 'unknown.example', 'bad_host', `x.${PLATFORM}`]) {
      for (const path of ['login', 'refresh', 'logout']) {
        const reply = await post(host, `/platform/auth/${path}`, {}, bearer(token));
        expectProblem(reply, 404, 'NOT_FOUND');
        expect(reply.headers['set-cookie']).toBeUndefined();
      }
    }
  });

  it('a spoofed X-Forwarded-Host never selects the platform surface, even from a trusted proxy', async () => {
    await start(base());
    const a = await admin();
    const spoofed = await post(
      TENANT_HOST,
      '/platform/auth/login',
      { email: a.email, password: PASSWORD, totpCode: a.code() },
      [['x-forwarded-host', PLATFORM]],
    );
    expectProblem(spoofed, 404, 'NOT_FOUND');
    // And the raw platform Host wins over a forwarded tenant host.
    const raw = await post(
      PLATFORM,
      '/platform/auth/login',
      { email: a.email, password: PASSWORD, totpCode: a.code() },
      [['x-forwarded-host', TENANT_HOST]],
    );
    expect(raw.status).toBe(200);
  });

  it('tenant auth routes are 404 on PLATFORM_HOST', async () => {
    await start(base());
    const { refresh } = await signedIn();
    for (const path of ['/auth/login', '/auth/refresh', '/auth/logout']) {
      const reply = await post(PLATFORM, path, { identifier: 'a@b.vn', password: 'x' }, [
        ...cookie(refresh, 'spa_refresh'),
      ]);
      expectProblem(reply, 404, 'NOT_FOUND');
    }
  });
});

describe('wiring', () => {
  it('without the platform settings no platform route exists (404)', async () => {
    await start({ ...multi, platformAuth: undefined });
    for (const path of ['login', 'refresh', 'logout']) {
      expectProblem(await post(PLATFORM, `/platform/auth/${path}`, {}), 404, 'NOT_FOUND');
    }
  });

  it('documents the platform bearer and 401 on @Platform() operations only', async () => {
    const doc = await createOpenApiDocument();
    expect(doc.components?.securitySchemes?.[PLATFORM_BEARER_SCHEME]).toEqual({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
    const op = (path: string) => doc.paths[`/platform/auth/${path}`]!.post!;
    expect(op('logout').security).toEqual([{ [PLATFORM_BEARER_SCHEME]: [] }]);
    expect(op('logout').responses['401']).toBeDefined();
    for (const path of ['login', 'refresh']) {
      expect(op(path).security).toBeUndefined();
      expect(op(path)).toHaveProperty(['x-route-access'], 'platform-entry');
    }
  });
});
