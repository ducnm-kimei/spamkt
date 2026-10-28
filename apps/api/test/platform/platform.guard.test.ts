// Platform authorization through the global AuthGuard (S1-15l; US-ADM-01; CLAUDE.md invariants 1
// (exception 3), 2 and 7) over HTTP on a real Nest server built by createApp (TenantMiddleware,
// SameOriginGuard, AuthGuard + PlatformGuard, ProblemFilter) on an ephemeral loopback port, with
// platform sessions in the Compose Postgres (withPlatform). Test-only controllers; no route of the
// application is exposed (S1-15m). The tenant resolver is a stub mapping one host to a real tenant.
// Database outages are simulated on the pg client. No external service.
import { createHash, createSecretKey, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import 'reflect-metadata';
import { Controller, Get, HttpCode, Module, Post, Req } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { eq } from 'drizzle-orm';
import type { Request } from 'express';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { problemSchema } from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import { platformAdmins } from '../../src/db/schema/index.js';
import { principalOf } from '../../src/modules/auth/auth.guard.js';
import { signAccessToken } from '../../src/modules/auth/token.service.js';
import { Platform, PlatformAuthEntry } from '../../src/modules/platform/auth/platform.decorator.js';
import {
  createPlatformGuard,
  PlatformGuard,
  platformPrincipalOf,
} from '../../src/modules/platform/auth/platform.guard.js';
import { signPlatformAccessToken } from '../../src/modules/platform/auth/platform-token.service.js';
import {
  createPlatformSession,
  revokePlatformSession,
} from '../../src/modules/platform/auth/sessions.repository.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatform } from '../../src/platform/db/index.js';
import { Public, routeAccessOf } from '../../src/platform/security/route-access.js';
import { answerClientQuery, spyClientQueries } from '../support/db.js';
import { type Reply, send as sendRaw } from '../support/http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = config.auth!;
const platformAuth = config.platformAuth!;
const PLATFORM = config.platformHost!;
const TENANT_HOST = 'pg-acme.spa.localhost';
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

const handled: string[] = [];
const echo = (route: string, req: Request) => {
  handled.push(route);
  return { platform: platformPrincipalOf(req) ?? null, tenant: principalOf(req) ?? null };
};

/** The protected default, with one explicit entry route overriding it. */
@Controller('platform/pg')
@Platform()
class PlatformProbeController {
  @Get()
  get(@Req() req: Request) {
    return echo('platform', req);
  }

  @Post()
  @HttpCode(200)
  post(@Req() req: Request) {
    return echo('platform-post', req);
  }

  @Post('entry')
  @HttpCode(200)
  @PlatformAuthEntry()
  entry(@Req() req: Request) {
    return echo('entry', req);
  }
}

/** @Public() on the platform surface: never served (platform routes use @PlatformAuthEntry()). */
@Controller('platform/pg-public')
@Public()
class PlatformPublicController {
  @Get()
  get(@Req() req: Request) {
    return echo('platform-public', req);
  }
}

/** Platform metadata on a tenant path: the metadata never makes it a platform route. */
@Controller('pg/misplaced')
class MisplacedController {
  @Get()
  @Platform()
  get(@Req() req: Request) {
    return echo('misplaced', req);
  }

  @Post()
  @HttpCode(200)
  @PlatformAuthEntry()
  entry(@Req() req: Request) {
    return echo('misplaced-entry', req);
  }
}

@Module({ controllers: [PlatformProbeController, PlatformPublicController, MisplacedController] })
class PlatformProbeModule {}

let tenantId = '';
const resolver = {
  resolve: async (req: IncomingMessage) => {
    if ((req.headers.host ?? '').split(':', 1)[0] === TENANT_HOST) return tenantId;
    throw new Error('unknown host in test');
  },
};

let app: NestExpressApplication | undefined;
let port = 0;
let logs: string[] = [];

async function start(built = config) {
  logs = [];
  const logger = createLogger('info', { write: (line: string) => void logs.push(line) });
  app = await createApp(built, logger, [PlatformProbeModule], { tenantResolver: resolver });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
}

const bearer = (token: string): [string, string][] => [['authorization', `Bearer ${token}`]];
const send = (
  host: string,
  path: string,
  { method = 'GET', lines = [] as [string, string][], headers = {} as Record<string, string> } = {},
) => sendRaw(port, method, `${host}:${port}`, path, { body: '{}', lines, headers });
const bodyOf = (reply: Reply) => JSON.parse(reply.text) as Record<string, unknown>;

/** An active Super Admin with one live platform session and its access token. */
async function signedIn() {
  const adminId = uuidv7();
  const times = await withPlatform(async (tx) => {
    await tx.insert(platformAdmins).values({
      id: adminId,
      email: `guard-${adminId}@example.vn`,
      fullName: 'Quản trị',
      passwordHash: HASH,
      totpSecretEnc: randomBytes(52),
    });
    return createPlatformSession(
      tx,
      {
        adminId,
        refreshTokenDigest: createHash('sha256').update(randomBytes(32)).digest(),
        ip: '192.0.2.7',
      },
      { idleSeconds: 3600, absoluteSeconds: 8 * 3600 },
    );
  });
  const subject = { sub: adminId, sid: times!.sessionId };
  return { ...subject, token: await signPlatformAccessToken(platformAuth, subject) };
}

function expectRefused(reply: Reply, { code = 'AUTH_UNAUTHENTICATED', presented = true } = {}) {
  expect(reply.status).toBe(401);
  expect(reply.headers['www-authenticate']).toBe(
    presented ? 'Bearer error="invalid_token"' : 'Bearer',
  );
  expect(problemSchema.parse(bodyOf(reply))).toMatchObject({ status: 401, code });
  expect(handled).toEqual([]);
}
function expectNotFound(reply: Reply) {
  expect(reply.status).toBe(404);
  expect(problemSchema.parse(bodyOf(reply))).toMatchObject({ status: 404, code: 'NOT_FOUND' });
  expect(handled).toEqual([]);
}

beforeAll(async () => {
  tenantId = await createTestTenant('Spa platform guard');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  handled.length = 0;
});
afterAll(() => closeDatabase());

describe('@Platform(): the protected default', () => {
  it('serves a live platform session and binds a platform principal, never a tenant one', async () => {
    await start();
    const admin = await signedIn();
    const reply = await send(PLATFORM, '/platform/pg', { lines: bearer(admin.token) });
    expect(reply.status).toBe(200);
    expect(bodyOf(reply)).toEqual({
      platform: { adminId: admin.sub, sessionId: admin.sid },
      tenant: null,
    });
    const post = await send(PLATFORM, '/platform/pg', {
      method: 'POST',
      lines: bearer(admin.token),
    });
    expect(post.status).toBe(200);
    expect(handled).toEqual(['platform', 'platform-post']);
  });

  it('refuses no token, another scheme, two headers and a cookie', async () => {
    await start();
    const admin = await signedIn();
    expectRefused(await send(PLATFORM, '/platform/pg'), { presented: false });
    expectRefused(await send(PLATFORM, '/platform/pg', { method: 'POST' }), { presented: false });
    const presented = [
      [['authorization', `Basic ${admin.token}`]],
      [...bearer(admin.token), ...bearer(admin.token)],
      [['cookie', `access_token=${admin.token}`]],
    ] as [string, string][][];
    // None of these is a bearer token: the challenge carries no error.
    for (const lines of presented) {
      expectRefused(await send(PLATFORM, '/platform/pg', { lines }), { presented: false });
    }
  });

  it('refuses a tenant token, a wrong key, a tampered token and an expired one', async () => {
    await start();
    const admin = await signedIn();
    const tenant = await signAccessToken(auth, { tid: tenantId, sub: admin.sub, sid: admin.sid });
    const otherKey = await signPlatformAccessToken(
      { ...platformAuth, jwtSecret: createSecretKey(randomBytes(32)) },
      admin,
    );
    // The tenant key with the platform audience and claims: the keys are separate.
    const tenantKey = await signPlatformAccessToken(
      { ...platformAuth, jwtSecret: auth.jwtSecret },
      admin,
    );
    for (const token of [tenant, otherKey, tenantKey, `${admin.token}x`]) {
      expectRefused(await send(PLATFORM, '/platform/pg', { lines: bearer(token) }));
    }
    const expired = await signPlatformAccessToken(platformAuth, admin, Date.now() - 3_600_000);
    expectRefused(await send(PLATFORM, '/platform/pg', { lines: bearer(expired) }), {
      code: 'AUTH_TOKEN_EXPIRED',
    });
  });

  it('a platform token is never a tenant token', async () => {
    await start();
    const admin = await signedIn();
    const reply = await send(TENANT_HOST, '/pg/misplaced', { lines: bearer(admin.token) });
    expectNotFound(reply);
  });

  it('refuses an unexpired token at once when its session is revoked or its admin disabled', async () => {
    await start();
    const revoked = await signedIn();
    expect((await send(PLATFORM, '/platform/pg', { lines: bearer(revoked.token) })).status).toBe(
      200,
    );
    await withPlatform((tx) => revokePlatformSession(tx, revoked.sid, 'self'));
    handled.length = 0;
    expectRefused(await send(PLATFORM, '/platform/pg', { lines: bearer(revoked.token) }));
    const disabled = await signedIn();
    await withPlatform((tx) =>
      tx
        .update(platformAdmins)
        .set({ status: 'disabled' })
        .where(eq(platformAdmins.id, disabled.sub)),
    );
    expectRefused(await send(PLATFORM, '/platform/pg', { lines: bearer(disabled.token) }));
  });

  it('answers an unreachable database with a quiet 503, never served', async () => {
    await start();
    const admin = await signedIn();
    const spy = spyClientQueries();
    expect((await send(PLATFORM, '/platform/pg', { lines: bearer(admin.token) })).status).toBe(200);
    spy.restore();
    handled.length = 0;
    const text = spy.calls.map((c) => c.text).find((t) => t.includes('"platform_sessions"'));
    expect(text).toBeDefined();
    answerClientQuery(
      text!,
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    );
    const reply = await send(PLATFORM, '/platform/pg', { lines: bearer(admin.token) });
    expect([reply.status, bodyOf(reply).code]).toEqual([503, 'SERVICE_UNAVAILABLE']);
    expect(reply.headers['retry-after']).toBe('5');
    expect(handled).toEqual([]);
    // Any other database error is a 500, not a pass.
    vi.restoreAllMocks();
    answerClientQuery(text!, Object.assign(new Error('bug'), { code: '42P01' }));
    expect((await send(PLATFORM, '/platform/pg', { lines: bearer(admin.token) })).status).toBe(500);
    expect(handled).toEqual([]);
  });

  it('logs no platform token', async () => {
    await start();
    const admin = await signedIn();
    await send(PLATFORM, '/platform/pg', { lines: bearer(admin.token) });
    await send(PLATFORM, '/platform/pg', { lines: bearer(`${admin.token}x`) });
    await app!.close();
    app = undefined;
    const text = logs.join('\n');
    expect(text).not.toContain(admin.token.split('.')[2]!);
    expect(text).not.toMatch(/bearer/i);
  });
});

describe('@PlatformAuthEntry(): explicit entry mode', () => {
  it('is served without a token on the platform host only, with no principal', async () => {
    await start();
    const reply = await send(PLATFORM, '/platform/pg/entry', { method: 'POST' });
    expect([reply.status, bodyOf(reply)]).toEqual([200, { platform: null, tenant: null }]);
    expect(handled).toEqual(['entry']);
  });

  it('keeps the same-origin policy: a cross-origin POST is a 403', async () => {
    await start();
    const reply = await send(PLATFORM, '/platform/pg/entry', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    expect([reply.status, bodyOf(reply).code]).toEqual([403, 'FORBIDDEN']);
    expect(handled).toEqual([]);
  });
});

describe('host classification is never bypassed', () => {
  it('platform routes are 404 on a tenant, an unknown and a malformed host', async () => {
    await start();
    const admin = await signedIn();
    for (const host of [TENANT_HOST, 'unknown.example', 'bad_host']) {
      expectNotFound(await send(host, '/platform/pg', { lines: bearer(admin.token) }));
      expectNotFound(await send(host, '/platform/pg/entry', { method: 'POST' }));
    }
  });

  it('a spoofed X-Forwarded-Host never selects the platform surface', async () => {
    await start();
    const admin = await signedIn();
    const reply = await send(TENANT_HOST, '/platform/pg', {
      lines: [...bearer(admin.token), ['x-forwarded-host', PLATFORM]],
    });
    expectNotFound(reply);
  });

  it('platform metadata on a tenant path is 404; @Public() on the platform surface is 404', async () => {
    await start();
    const admin = await signedIn();
    expectNotFound(await send(TENANT_HOST, '/pg/misplaced', { lines: bearer(admin.token) }));
    expectNotFound(await send(TENANT_HOST, '/pg/misplaced', { method: 'POST' }));
    expectNotFound(await send(PLATFORM, '/platform/pg-public'));
  });

  it('tenant routes stay refused on the platform host', async () => {
    await start();
    expectNotFound(await send(PLATFORM, '/pg/misplaced'));
  });

  it('PlatformGuard.serves reads the raw Host and the path only', () => {
    const guard = new PlatformGuard({ verify: vi.fn() }, PLATFORM);
    const req = (host: string, url: string, extra: Record<string, string> = {}) => ({
      headers: { host, ...extra },
      headersDistinct: { host: [host] },
      url,
    });
    expect(guard.serves(req(`${PLATFORM}:443`, '/platform/x'))).toBe(true);
    expect(guard.serves(req(PLATFORM, '/platformx'))).toBe(false);
    expect(guard.serves(req(TENANT_HOST, '/platform/x', { 'x-forwarded-host': PLATFORM }))).toBe(
      false,
    );
    expect(guard.serves({ headers: {}, headersDistinct: {}, url: '/platform/x' })).toBe(false);
  });
});

describe('without platform auth settings (production before S1-15m, issue #238)', () => {
  it('builds no platform guard; the API still starts and refuses every platform route', async () => {
    const bare = { ...config, platformAuth: undefined };
    expect(createPlatformGuard(bare)).toBeUndefined();
    expect(createPlatformGuard(config)).toBeInstanceOf(PlatformGuard);
    await start(bare);
    const admin = await signedIn();
    expectNotFound(await send(PLATFORM, '/platform/pg', { lines: bearer(admin.token) }));
    expectNotFound(await send(PLATFORM, '/platform/pg/entry', { method: 'POST' }));
    // Tenant routes are unaffected: the health probe still answers.
    expect((await send(TENANT_HOST, '/healthz')).status).toBe(200);
  });
});

describe('route access metadata', () => {
  it('a route has one mode: the entry route overrides its @Platform() controller', () => {
    const reflector = new Reflector();
    const of = (h: object, c: object) => routeAccessOf(reflector, [h, c]);
    expect(of(PlatformProbeController.prototype.get, PlatformProbeController)).toBe('platform');
    expect(of(PlatformProbeController.prototype.entry, PlatformProbeController)).toBe(
      'platform-entry',
    );
    expect(of(MisplacedController.prototype.get, MisplacedController)).toBe('platform');
  });
});
