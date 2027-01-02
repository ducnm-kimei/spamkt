// AuthGuard (S1-07h) over HTTP on a real Nest server, exactly as createApp registers it (S1-07h2:
// TenantMiddleware, SameOriginGuard, AuthGuard, ProblemFilter) bound to an ephemeral loopback
// port, with sessions in the Compose Postgres. The tenant resolver is a stub mapping hosts to real
// tenants. Test-only controllers: they read no tenant data and need no permission (S1-08),
// so the definition-of-done §5 permission cases do not apply; tenant separation is the "token of A
// on host B" case. Database outages are simulated on the pg client. No external service.
import { createSecretKey, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import 'reflect-metadata';
import {
  Controller,
  type ExecutionContext,
  Get,
  HttpCode,
  Module,
  Post,
  Req,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { eq } from 'drizzle-orm';
import type { Request } from 'express';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger, LOG } from '@spamkt/logger';
import { problemSchema } from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import { users } from '../../src/db/schema/index.js';
import {
  AuthGuard,
  isDatabaseUnavailable,
  principalOf,
  SESSION_CHECK_RETRY_AFTER_S,
} from '../../src/modules/auth/auth.guard.js';
import {
  createSession,
  revokeSession,
  type SessionTimes,
} from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken, signAccessToken } from '../../src/modules/auth/token.service.js';
import {
  type ApiConfig,
  ConfigError,
  loadApiConfig,
} from '../../src/platform/config/config.module.js';
import { closeDatabase, DbAccessError, withTenant } from '../../src/platform/db/index.js';
import { Platform } from '../../src/modules/platform/auth/platform.decorator.js';
import {
  Authenticated,
  Public,
  RequirePermission,
  ROUTE_ACCESS,
  routeAccessOf,
  routeDeclarationOf,
  routePermissionOf,
} from '../../src/platform/security/route-access.js';
import { answerClientQuery, spyClientQueries } from '../support/db.js';
import { type Reply, send as sendRaw } from '../support/http.js';
import { type ControllerRoute, controllerRoutes, mountedRoutes } from '../support/routes.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { setTenantStatus } from '../support/bare-tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = config.auth!;
const PLATFORM = config.platformHost!;
const HOST_A = 'acme.spa.localhost';
const HOST_B = 'bravo.spa.localhost';
const HOST_C = 'charlie.spa.localhost';
const hosts = new Map<string, string>();

const handled: string[] = [];
const echo = (route: string, req: Request) => {
  handled.push(route);
  return { principal: principalOf(req) ?? null };
};

@Controller('ag/items')
class ItemsController {
  @Get()
  list(@Req() req: Request) {
    return echo('list', req);
  }

  @Post()
  @HttpCode(200)
  create(@Req() req: Request) {
    return echo('create', req);
  }
}

@Controller('ag/open')
@Public()
class OpenController {
  @Get()
  open(@Req() req: Request) {
    return echo('open', req);
  }

  @Get('closed')
  @Authenticated()
  closed(@Req() req: Request) {
    return echo('closed', req);
  }
}

/** Inherits @Public() from its parent controller, as the guard reads it (getClass()). */
@Controller('ag/open-child')
class OpenChildController extends OpenController {}

/** A platform route without @Platform(): the authenticated default, refused on the platform host. */
@Controller('platform/ag')
class PlatformDefaultController {
  @Get()
  get(@Req() req: Request) {
    return echo('platform-default', req);
  }
}

/** A @Platform() route: never served to a tenant token (platform.guard.test.ts serves it). */
@Controller('platform/ag-admin')
@Platform()
class PlatformAdminController {
  @Get()
  get(@Req() req: Request) {
    return echo('platform-admin', req);
  }
}

@Module({
  controllers: [
    ItemsController,
    OpenController,
    OpenChildController,
    PlatformDefaultController,
    PlatformAdminController,
  ],
})
class GuardProbeModule {}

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

async function start() {
  logs = [];
  const logger = createLogger('info', { write: (line: string) => void logs.push(line) });
  app = await createApp(config, logger, [GuardProbeModule], { tenantResolver: resolver });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
}

const bearer = (token: string): [string, string][] => [['authorization', `Bearer ${token}`]];

/** GET (or a same-origin JSON POST) on `host` with extra header lines. */
const send = (
  host: string,
  path: string,
  { method = 'GET', lines = [] as [string, string][] } = {},
) => sendRaw(port, method, `${host}:${port}`, path, { body: '{}', lines });
const bodyOf = (reply: Reply) => JSON.parse(reply.text) as Record<string, unknown>;

/** An active user of `tenantId` with one live session. */
async function signedIn(tenantId: string) {
  const userId = uuidv7();
  const session: SessionTimes = await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: 'Lan',
      email: `${userId}@spa.vn`,
      status: 'active',
    });
    return createSession(
      tx,
      { userId, refreshTokenDigest: generateRefreshToken().digest },
      { idleSeconds: auth.refreshIdleTtlSeconds, absoluteSeconds: auth.refreshAbsoluteTtlSeconds },
    );
  });
  const subject = { tid: tenantId, sub: userId, sid: session.sessionId };
  return { ...subject, token: await signAccessToken(auth, subject) };
}

/** From now on the session check's query (captured from one served request) fails with `error`. */
async function failSessionQueries(token: string, error: Error) {
  const spy = spyClientQueries();
  expect((await send(HOST_A, '/ag/items', { lines: bearer(token) })).status).toBe(200);
  spy.restore();
  handled.length = 0;
  const text = spy.calls.map((c) => c.text).find((t) => t.includes('"user_sessions"'));
  answerClientQuery(text!, error);
}
const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

/** The single 401 every refusal is, and nothing handled. `presented`: a token was sent. */
function expectRefused(reply: Reply, { code = 'AUTH_UNAUTHENTICATED', presented = true } = {}) {
  expect(reply.status).toBe(401);
  expect(reply.headers['www-authenticate']).toBe(
    presented ? 'Bearer error="invalid_token"' : 'Bearer',
  );
  expect(problemSchema.parse(bodyOf(reply))).toMatchObject({ status: 401, code });
  expect(handled).toEqual([]);
}

let A = '';
let B = '';
beforeAll(async () => {
  A = await createTestTenant('Spa guard A');
  B = await createTestTenant('Spa guard B');
  hosts.set(HOST_A, A).set(HOST_B, B);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  handled.length = 0;
});
afterAll(() => closeDatabase());

describe('AuthGuard: default deny', () => {
  it('serves a live session and binds its principal server side', async () => {
    await start();
    const user = await signedIn(A);
    const reply = await send(HOST_A, '/ag/items', { lines: bearer(user.token) });
    expect(reply.status).toBe(200);
    expect(bodyOf(reply).principal).toEqual({
      tenantId: A,
      userId: user.sub,
      sessionId: user.sid,
    });
    const post = await send(HOST_A, '/ag/items', { method: 'POST', lines: bearer(user.token) });
    expect(post.status).toBe(200);
    expect(handled).toEqual(['list', 'create']);
  });

  it('refuses a route without any access metadata when no token is sent', async () => {
    await start();
    expectRefused(await send(HOST_A, '/ag/items'), { presented: false });
    expectRefused(await send(HOST_A, '/ag/items', { method: 'POST' }), { presented: false });
  });

  it.each([
    ['another scheme', (t: string) => [['authorization', `Basic ${t}`]], true],
    ['no token', () => [['authorization', 'Bearer ']], false],
    ['two headers', (t: string) => [...bearer(t), ...bearer(t)], false],
    ['a cookie', (t: string) => [['cookie', `access_token=${t}`]], false],
    ['trailing text', (t: string) => [['authorization', `Bearer ${t} x`]], false],
  ] as [string, (t: string) => [string, string][], boolean][])(
    'refuses a token presented as %s',
    async (_, lines) => {
      await start();
      const user = await signedIn(A);
      // None of these is a bearer token the guard reads: the bare challenge.
      expectRefused(await send(HOST_A, '/ag/items', { lines: lines(user.token) }), {
        presented: false,
      });
    },
  );

  it('refuses forged, expired and garbage tokens; expiry has its own code', async () => {
    await start();
    const user = await signedIn(A);
    const forged = await signAccessToken(
      { ...auth, jwtSecret: createSecretKey(randomBytes(32)) },
      user,
    );
    const [header, payload] = user.token.split('.');
    const unsigned = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${payload}.`;
    for (const token of [forged, unsigned, `${header}.${payload}.x`, 'garbage']) {
      expectRefused(await send(HOST_A, '/ag/items', { lines: bearer(token) }));
    }
    const old = await signAccessToken(
      auth,
      user,
      Date.now() - (auth.accessTokenTtlSeconds + 60) * 1000,
    );
    expectRefused(await send(HOST_A, '/ag/items', { lines: bearer(old) }), {
      code: 'AUTH_TOKEN_EXPIRED',
    });
  });

  it("refuses tenant A's token on tenant B's host", async () => {
    await start();
    const user = await signedIn(A);
    expectRefused(await send(HOST_B, '/ag/items', { lines: bearer(user.token) }));
  });

  it('refuses a revoked session, a disabled user, a suspended tenant and a foreign session id', async () => {
    await start();
    const revoked = await signedIn(A);
    await withTenant(A, (tx) => revokeSession(tx, revoked.sid, 'self'));
    const disabled = await signedIn(A);
    await withTenant(A, (tx) =>
      tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, disabled.sub)),
    );
    const other = await signedIn(A);
    const mixed = await signAccessToken(auth, { tid: A, sub: other.sub, sid: revoked.sid });
    const unknown = await signAccessToken(auth, { tid: A, sub: other.sub, sid: uuidv7() });
    for (const token of [revoked.token, disabled.token, mixed, unknown]) {
      expectRefused(await send(HOST_A, '/ag/items', { lines: bearer(token) }));
    }
    const C = await createTestTenant('Spa guard C');
    hosts.set(HOST_C, C);
    const suspended = await signedIn(C);
    expect((await send(HOST_C, '/ag/items', { lines: bearer(suspended.token) })).status).toBe(200);
    handled.length = 0;
    await setTenantStatus(C, 'suspended');
    expectRefused(await send(HOST_C, '/ag/items', { lines: bearer(suspended.token) }));
  });

  it('an unreachable database is a quiet 503 with Retry-After, warned once a minute', async () => {
    await start();
    const user = await signedIn(A);
    await failSessionQueries(user.token, refused());
    for (let i = 0; i < 3; i++) {
      const reply = await send(HOST_A, '/ag/items', { lines: bearer(user.token) });
      expect(reply.status).toBe(503);
      expect(reply.headers['retry-after']).toBe(String(SESSION_CHECK_RETRY_AFTER_S));
      expect(problemSchema.parse(bodyOf(reply))).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    }
    expect(handled).toEqual([]);
    const lines = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.filter((l) => l.msg === LOG.requestFailed)).toEqual([]); // quiet: no error lines
    expect(lines.filter((l) => l.msg === LOG.authSessionCheckDegraded)).toEqual([
      expect.objectContaining({ level: 'warn', code: 'SESSION_CHECK_UNAVAILABLE', count: 1 }),
    ]);
  });

  it('any other session-check failure is a logged 500, never 503 and never authenticated', async () => {
    await start();
    const user = await signedIn(A);
    await failSessionQueries(
      user.token,
      Object.assign(new Error('relation missing'), { code: '42P01' }),
    );
    const reply = await send(HOST_A, '/ag/items', { lines: bearer(user.token) });
    expect(reply.status).toBe(500);
    expect(problemSchema.parse(bodyOf(reply))).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(handled).toEqual([]);
    expect(logs.some((l) => (JSON.parse(l) as { msg: string }).msg === LOG.requestFailed)).toBe(
      true,
    );
  });

  it.each([
    [refused(), true],
    [Object.assign(new Error('x'), { code: '08006' }), true],
    [Object.assign(new Error('x'), { code: '57P01' }), true],
    [Object.assign(new Error('x'), { code: '57014' }), true],
    [new Error('timeout exceeded when trying to connect'), true],
    [new Error('Connection terminated unexpectedly'), true],
    [new Error('wrapped', { cause: refused() }), true],
    [new DbAccessError('DB_CLOSED'), true],
    [new DbAccessError('TX_ABORTED'), false],
    [new DbAccessError('TENANT_ID_INVALID'), false],
    [Object.assign(new Error('x'), { code: '42P01' }), false],
    [Object.assign(new Error('Connection terminated'), { code: '23505' }), false],
    [new TypeError('bug'), false],
    ['ECONNREFUSED', false],
  ])('isDatabaseUnavailable(%s) is %s', (error, expected) => {
    expect(isDatabaseUnavailable(error)).toBe(expected);
  });

  it('the platform host: default routes and @Platform() routes refuse a tenant token', async () => {
    await start();
    const user = await signedIn(A);
    expectRefused(await send(PLATFORM, '/platform/ag', { lines: bearer(user.token) }));
    expectRefused(await send(PLATFORM, '/platform/ag'), { presented: false });
    // The platform guard (S1-15l) refuses a tenant token like no token: wrong audience and key.
    expectRefused(await send(PLATFORM, '/platform/ag-admin'), { presented: false });
    expectRefused(await send(PLATFORM, '/platform/ag-admin', { lines: bearer(user.token) }));
  });

  it('refuses @Platform() routes with 404 when no platform guard is registered', async () => {
    // createPlatformGuard builds none without the platform auth settings (production before S1-15m).
    const req = { headersDistinct: {}, headers: {}, url: '/platform/ag-admin' };
    const res = { setHeader: vi.fn() };
    const context = {
      getType: () => 'http',
      getHandler: () => PlatformAdminController.prototype.get,
      getClass: () => PlatformAdminController,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ExecutionContext;
    const refused = await new AuthGuard(new Reflector(), auth)
      .canActivate(context)
      .catch((error: { getStatus(): number }) => error.getStatus());
    expect(refused).toBe(404);
    expect(principalOf(req)).toBeUndefined();
  });

  it('serves @Public() routes anonymously, inherited too; a route-level @Authenticated() overrides', async () => {
    await start();
    for (const path of ['/ag/open', '/ag/open-child']) {
      const open = await send(HOST_A, path);
      expect([open.status, bodyOf(open).principal]).toEqual([200, null]);
    }
    handled.length = 0;
    expectRefused(await send(HOST_A, '/ag/open/closed'), { presented: false });
    expectRefused(await send(HOST_A, '/ag/open-child/closed'), { presented: false });
    const user = await signedIn(A);
    expect((await send(HOST_A, '/ag/open/closed', { lines: bearer(user.token) })).status).toBe(200);
  });

  it('runs after SameOriginGuard: a cross-origin mutation is its 403, not a 401', async () => {
    await start();
    const reply = await sendRaw(port, 'POST', `${HOST_A}:${port}`, '/ag/items', {
      body: '{}',
      headers: { origin: 'https://evil.example' },
    });
    expect([reply.status, bodyOf(reply).code]).toEqual([403, 'FORBIDDEN']);
  });

  it('logs no token or authorization header, refused or served', async () => {
    await start();
    const user = await signedIn(A);
    expect((await send(HOST_A, '/ag/items', { lines: bearer(user.token) })).status).toBe(200);
    await send(HOST_A, '/ag/items', { lines: bearer(`${user.token}x`) });
    await app!.close();
    app = undefined;
    expect(logs.length).toBeGreaterThan(0);
    const text = logs.join('\n');
    expect(text).not.toContain(user.token.split('.')[2]!);
    expect(text).not.toMatch(/bearer/i);
  });
});

describe('createApp', () => {
  it('refuses to build an api without auth settings: a ConfigError naming AUTH_* (fail closed)', async () => {
    const error = await createApp({ ...config, auth: undefined }, createLogger('silent')).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).missing).toEqual(['AUTH_JWT_SECRET_FILE']);
  });
});

describe('route access metadata', () => {
  const reflector = new Reflector();

  /** `VERB /path` → its explicit declaration (`permission:<name>` for @RequirePermission()); throws
   * listing every mounted route without one (the default deny still applies, but undeclared routes
   * fail coverage: S1-08 requires exactly one written declaration per route). */
  function coverage(routes: readonly ControllerRoute[]): Record<string, string> {
    const undeclared: string[] = [];
    const access: Record<string, string> = {};
    for (const r of routes) {
      const declared = routeDeclarationOf(reflector, [r.handler, r.controller]);
      if (declared === undefined) undeclared.push(r.route);
      else
        access[r.route] =
          typeof declared === 'string' ? declared : `permission:${declared.permission}`;
    }
    if (undeclared.length > 0) throw new Error(`routes without access declaration: ${undeclared}`);
    return access;
  }

  it('fails coverage for an undeclared route, accepts inherited declarations and overrides', () => {
    @Controller('cov/plain')
    class Plain {
      @Get()
      get() {}
    }
    expect(() => coverage(controllerRoutes(Plain))).toThrow(/GET \/cov\/plain/);
    expect(coverage(controllerRoutes(OpenChildController))).toEqual({
      'GET /ag/open-child': 'public',
      'GET /ag/open-child/closed': 'authenticated',
    });
    @Controller('cov/perm')
    @RequirePermission('customer.view')
    class Perm {
      @Get()
      list() {}

      @Get('export')
      @RequirePermission('customer.export')
      export() {}

      @Get('mine')
      @Authenticated()
      mine() {}
    }
    class PermChild extends Perm {}
    expect(coverage(controllerRoutes(PermChild))).toEqual({
      'GET /cov/perm': 'permission:customer.view',
      'GET /cov/perm/export': 'permission:customer.export',
      'GET /cov/perm/mine': 'authenticated',
    });
  });

  it('refuses two declarations on the same target and a permission outside the catalogue', () => {
    expect(() => {
      class Twice {
        @Public()
        @RequirePermission('customer.view')
        route() {}
      }
      return Twice;
    }).toThrow(TypeError);
    expect(() => {
      @Authenticated()
      @Public()
      class TwiceClass {}
      return TwiceClass;
    }).toThrow(TypeError);
    expect(() => RequirePermission('customer.fly' as never)).toThrow(TypeError);
    // A class-level declaration would not reach inherited routes (nor their OpenAPI): refused.
    class Base {
      @Get()
      get() {}
    }
    Controller('cov/base')(Base);
    expect(() => {
      @Controller('cov/child')
      @RequirePermission('customer.view')
      class Child extends Base {}
      return Child;
    }).toThrow(TypeError);
    class Overriding extends Base {
      @Get()
      override get() {}
    }
    expect(() => RequirePermission('customer.view')(Overriding)).not.toThrow();
    for (const junk of [
      'permission',
      { mode: 'permission' },
      { mode: 'permission', permission: 'x.y' },
    ]) {
      class Junk {
        @SetMetadata(ROUTE_ACCESS, junk)
        route() {}
      }
      expect(() => routeAccessOf(reflector, [Junk.prototype.route, Junk])).toThrow(TypeError);
    }
    class Valid {
      @RequirePermission('chat.send')
      route() {}
    }
    expect(routeAccessOf(reflector, [Valid.prototype.route, Valid])).toBe('permission');
    expect(routePermissionOf(reflector, [Valid.prototype.route, Valid])).toBe('chat.send');
    expect(routePermissionOf(reflector, [OpenController.prototype.open, OpenController])).toBe(
      undefined,
    );
  });

  it('reads the route, else the controller (inherited), else the authenticated default; refuses junk', () => {
    const of = (h: object, c: object) => routeAccessOf(reflector, [h, c]);
    expect(of(ItemsController.prototype.list, ItemsController)).toBe('authenticated');
    expect(of(OpenController.prototype.open, OpenController)).toBe('public');
    expect(of(OpenController.prototype.open, OpenChildController)).toBe('public');
    expect(of(OpenController.prototype.closed, OpenController)).toBe('authenticated');
    expect(of(PlatformAdminController.prototype.get, PlatformAdminController)).toBe('platform');
    class Junk {
      @SetMetadata(ROUTE_ACCESS, 'anyone')
      route() {}
    }
    expect(() => of(Junk.prototype.route, Junk)).toThrow(TypeError);
  });

  it.each(['development', 'test', 'production'] as const)(
    'every route createApp mounts (%s) has one explicit declaration; public only on the allowlist',
    async (nodeEnv: ApiConfig['nodeEnv']) => {
      const built = await createApp({ ...config, nodeEnv }, createLogger('silent'), [], {
        tenantResolver: resolver,
      });
      try {
        await built.init();
        const { routes, express } = mountedRoutes(built);
        expect(routes.map((r) => r.route).sort()).toEqual(express);
        const access = coverage(routes);
        // DevPushController is mounted in development only; the Super Admin auth routes (S1-15m)
        // whenever the platform settings exist (createPlatformGuard), in their explicit modes.
        const devPush =
          nodeEnv === 'development'
            ? { 'POST /dev/push/subscribe': 'public', 'POST /dev/push/test': 'public' }
            : {};
        expect(access).toEqual({
          'GET /portal-settings': 'permission:portal.settings',
          'POST /portal-settings/asset-uploads': 'permission:portal.settings',
          'POST /portal-settings/assets': 'permission:portal.settings',
          'POST /portal-settings/assets/remove': 'permission:portal.settings',
          'PUT /portal-settings': 'permission:portal.settings',
          'PUT /portal-settings/branches/:branchId': 'permission:portal.settings',
          'PUT /portal-settings/services/:serviceId': 'permission:portal.settings',
          'PUT /portal-settings/packages/:packageId': 'permission:portal.settings',
          'PUT /portal-settings/products/:productId': 'permission:portal.settings',
          'GET /healthz': 'public',
          'GET /readyz': 'public',
          'GET /permissions': 'permission:role.manage', // S1-14b
          'GET /roles': 'permission:role.manage',
          'POST /roles': 'permission:role.manage',
          'GET /roles/:id': 'permission:role.manage',
          'PATCH /roles/:id': 'permission:role.manage',
          'DELETE /roles/:id': 'permission:role.manage',
          'GET /branches': 'authenticated', // S1-12c
          'POST /appointments': 'authenticated',
          'PATCH /appointments/:id': 'authenticated',
          'GET /appointments': 'authenticated', // S4-07a; service rechecks appointment.view
          'GET /appointments/availability': 'authenticated', // service rechecks appointment permission
          'GET /appointments/pending-count': 'authenticated',
          'GET /appointments/affected': 'authenticated',
          'GET /appointments/:id': 'authenticated',
          'POST /appointments/:id/ack': 'authenticated', // S5-09a
          'GET /me/today': 'authenticated', // S5-09b
          'GET /me/schedule': 'permission:shift.view',
          'GET /dashboard': 'authenticated', // S5-11b; each card rechecks its own permission
          // S6: create OR approve, checked in the services (requireCampaignView + campaignViewWhere: 403/404), test/campaign/*-http.test.ts
          'GET /campaigns': 'authenticated',
          'GET /campaigns/:id': 'authenticated',
          'GET /campaigns/:id/history': 'authenticated',
          'GET /campaigns/:id/image': 'authenticated', // US-CMP-26: scope checked in the service
          'GET /campaigns/:id/recipients': 'authenticated',
          'GET /campaigns/:id/replies': 'authenticated', // scope checked in the service
          'GET /campaigns/:id/enrollments': 'authenticated',
          'GET /campaigns/:id/report': 'authenticated', // S7-11a
          'GET /reports/campaigns': 'authenticated',
          'POST /campaigns/:id/cancel': 'authenticated',
          'POST /campaigns/:id/pause': 'authenticated',
          'POST /campaigns/:id/resume': 'authenticated',
          'POST /campaigns': 'permission:campaign.create',
          'POST /campaigns/images': 'permission:campaign.create', // US-CMP-26
          'POST /campaigns/eligibility-preview': 'permission:campaign.create',
          'PATCH /campaigns/:id': 'permission:campaign.create',
          'POST /campaigns/:id/submit': 'permission:campaign.create',
          'GET /segments': 'permission:campaign.create',
          'GET /segments/:id': 'permission:campaign.create',
          'POST /segments': 'permission:campaign.create',
          'PATCH /segments/:id': 'permission:campaign.create',
          'POST /segments/preview': 'permission:campaign.create',
          'POST /campaigns/:id/approve': 'permission:campaign.approve',
          'POST /campaigns/:id/reject': 'permission:campaign.approve',
          'POST /campaigns/:id/schedule': 'permission:campaign.approve',
          'GET /tenant/campaign': 'permission:tenant.settings',
          'PATCH /tenant/campaign': 'permission:tenant.settings',
          'POST /customers/:id/opt-in': 'permission:customer.edit',
          'POST /customers/:id/opt-out': 'permission:customer.edit',
          'GET /customers/:id/orders': 'permission:customer.view', // S19-03b
          'POST /customers/:id/orders': 'permission:customer.order',
          'POST /customers/:id/orders/:oid/cancel': 'permission:customer.order',
          'GET /customers/:id/orders/:oid/returns': 'permission:customer.view', // S33-05a
          'POST /customers/:id/orders/:oid/returns': 'permission:customer.refund', // S33-03c
          'GET /customers/:id/packages': 'permission:customer.view', // S13-01c
          'POST /customers/:id/packages': 'permission:customer.package', // S13-01b
          'POST /customers/:id/package-sales': 'permission:customer.package', // S20-03b
          'GET /customer-package-templates': 'permission:customer.package', // S25-07
          'GET /orders': 'permission:customer.view', // S25-05
          'GET /customers/:id/packages/:pid': 'permission:customer.view',
          'GET /customers/:id/packages/:pid/usages': 'permission:customer.view', // S13-01c
          'POST /customers/:id/packages/:pid/usages': 'permission:customer.package',
          'POST /customers/:id/packages/:pid/usages/:uid/reverse': 'permission:customer.package',
          'POST /customers/:id/packages/:pid/convert': 'permission:customer.refund', // S33-01b
          'POST /customers/:id/packages/:pid/conversions/:uid/reverse':
            'permission:customer.refund',
          'PATCH /customers/:id/packages/:pid': 'permission:customer.package',
          'POST /customers/:id/packages/:pid/cancel': 'permission:customer.package',
          'GET /customers/:id/payments': 'permission:customer.view', // S20-01a
          'GET /customers/:id/billing': 'permission:customer.view',
          'POST /customers/:id/balance-adjustments': 'permission:customer.refund', // S33-04a
          'POST /customers/:id/balance-adjustments/:gid/void': 'permission:customer.refund',
          'POST /customers/:id/payments': 'permission:customer.payment', // S19-04b
          'POST /customers/:id/payments/:pid/reverse': 'permission:customer.payment',
          'POST /appointments/:id/confirm': 'authenticated', // service rechecks the appointment permission
          'POST /appointments/:id/propose': 'authenticated', // service rechecks the appointment permission
          'POST /appointments/:id/reject': 'authenticated', // service rechecks the appointment permission
          'POST /appointments/:id/check-in': 'authenticated', // service rechecks the appointment permission
          'POST /appointments/:id/start': 'authenticated', // service rechecks the appointment permission
          'POST /appointments/:id/complete': 'authenticated', // service rechecks the appointment permission
          'POST /appointments/:id/cancel': 'authenticated', // service rechecks the appointment permission
          'POST /appointments/:id/no-show': 'authenticated', // service rechecks the appointment permission
          'GET /conversations/:id/booking-link/branches': 'permission:appointment.create',
          'POST /conversations/:id/booking-link': 'permission:appointment.create',
          'GET /public/booking/:token': 'public',
          'GET /brand/info': 'public',
          'GET /brand/icon/:name': 'public',
          'GET /portal/public/home': 'public',
          'GET /portal/public/manifest': 'public',
          'GET /portal/public/branches': 'public',
          'GET /portal/public/branches/:id': 'public',
          'GET /portal/public/services': 'public',
          'GET /portal/public/services/:id': 'public',
          'GET /portal/public/packages': 'public',
          'GET /portal/public/packages/:id': 'public',
          'GET /portal/public/products': 'public',
          'GET /portal/public/slots': 'public',
          'POST /portal/auth/change-password': 'public',
          'POST /portal/auth/login': 'public',
          'POST /portal/auth/logout': 'public',
          'POST /portal/auth/register': 'public',
          'POST /portal/auth/reset': 'public',
          'POST /portal/auth/start': 'public',
          'POST /portal/auth/verify': 'public',
          'GET /portal/me': 'public',
          'GET /portal/me/appointments': 'public',
          'GET /portal/me/appointments/:id': 'public',
          'POST /portal/me/appointments': 'public',
          'POST /portal/me/appointments/:id/accept-proposal': 'public',
          'GET /portal/me/consents': 'public',
          'POST /portal/me/consents': 'public',
          'POST /portal/me/holds': 'public',
          'GET /portal/me/balance-history': 'public', // S33-06e
          'GET /portal/me/calls/current': 'public', // S36-02c
          'GET /portal/me/calls/:id': 'public',
          'POST /portal/me/calls': 'public',
          'POST /portal/me/calls/:id/accept': 'public',
          'POST /portal/me/calls/:id/end': 'public',
          'GET /portal/me/orders': 'public', // S20-04a
          'GET /portal/me/payments': 'public', // S20-04b
          'GET /portal/me/treatment-history': 'public', // S20-04 treatment history
          'GET /portal/me/packages/:id/clinical': 'public',
          'GET /portal/me/packages': 'public',
          'GET /portal/me/packages/:id': 'public',
          'GET /portal/me/packages/:id/sessions': 'public',
          'POST /portal/me/push-subscriptions': 'public',
          'GET /portal/me/push-subscriptions': 'public',
          'DELETE /portal/me/push-subscriptions': 'public',
          'GET /public/booking/:token/slots': 'public',
          'POST /public/booking/:token/hold': 'public',
          'POST /public/booking/:token/requests': 'public',
          'POST /public/booking/:token/proposal/confirm': 'public',
          'GET /customers/:id/appointments': 'permission:customer.view',
          'POST /customers/:id/walk-in': 'permission:appointment.create', // S30-02a
          'GET /branches/:branchId/booking-settings': 'permission:booking.settings',
          'GET /branches/:branchId/booking-settings/checklist': 'permission:booking.settings',
          'GET /branches/:branchId/booking-settings/shift-coverage': 'permission:booking.settings',
          'GET /branches/:branchId/resources': 'permission:booking.settings',
          'GET /branches/:branchId/services': 'authenticated',
          'GET /branches/:branchId/shift-swaps': 'authenticated',
          'GET /branches/:branchId/shift-swaps/:id': 'permission:shift.manage',
          'GET /branches/:branchId/shift-templates': 'permission:shift.view',
          'GET /branches/:branchId/shifts': 'permission:shift.view',
          'GET /branches/:branchId/staff-skills': 'permission:booking.settings',
          'GET /branches/:branchId/time-off': 'authenticated',
          'GET /branches/:branchId/time-off/:id': 'permission:shift.manage',
          'GET /service-packages': 'permission:booking.settings',
          'GET /vouchers': 'permission:booking.settings', // S32-04
          'GET /voucher-options': 'permission:customer.order', // S32-06
          'GET /service-packages/imports/template': 'permission:booking.settings', // S13-08c
          'GET /service-packages/imports/:id': 'permission:booking.settings',
          'GET /services': 'authenticated',
          'GET /tenant/booking': 'permission:booking.settings',
          'PATCH /branches/:branchId/resources/:resourceId': 'permission:booking.settings',
          'PATCH /service-packages/:id': 'permission:booking.settings',
          'PATCH /vouchers/:id': 'permission:booking.settings',
          'PATCH /services/:id': 'permission:booking.settings',
          'PATCH /tenant/booking': 'permission:booking.settings',
          'POST /branches/:branchId/resources': 'permission:booking.settings',
          'POST /branches/:branchId/resources/bulk': 'permission:booking.settings',
          'POST /branches/:branchId/shift-swaps': 'authenticated',
          'POST /branches/:branchId/shift-swaps/:id/approve': 'permission:shift.manage',
          'POST /branches/:branchId/shift-swaps/:id/cancel': 'authenticated',
          'POST /branches/:branchId/shift-swaps/:id/reject': 'permission:shift.manage',
          'POST /branches/:branchId/shift-templates': 'permission:shift.manage',
          'POST /branches/:branchId/shift-templates/suggested': 'permission:shift.manage',
          'POST /branches/:branchId/shifts/copy-week': 'permission:shift.manage',
          'POST /branches/:branchId/time-off': 'authenticated',
          'POST /branches/:branchId/time-off/:id/approve': 'permission:shift.manage',
          'POST /branches/:branchId/time-off/:id/cancel': 'authenticated',
          'POST /branches/:branchId/time-off/:id/reject': 'permission:shift.manage',
          'POST /service-packages': 'permission:booking.settings',
          'POST /vouchers': 'permission:booking.settings',
          'POST /service-packages/imports': 'permission:booking.settings', // S13-08c
          'POST /service-packages/imports/:id/confirm': 'permission:booking.settings',
          'POST /service-packages/:id/image': 'permission:booking.settings',
          'POST /service-packages/:id/image/remove': 'permission:booking.settings',
          'POST /service-packages/image-uploads': 'permission:booking.settings',
          'POST /services': 'permission:booking.settings',
          'POST /services/image-uploads': 'permission:booking.settings', // S28-02b
          'POST /services/:id/image': 'permission:booking.settings',
          'POST /services/:id/image/remove': 'permission:booking.settings',
          'PUT /branches/:branchId/booking-settings': 'permission:booking.settings',
          'PUT /branches/:branchId/services/:serviceId': 'permission:booking.settings',
          'PUT /branches/:branchId/shift-templates/:id': 'permission:shift.manage',
          'PUT /branches/:branchId/shifts/bulk': 'permission:shift.manage',
          'PUT /branches/:branchId/shifts/:userId/:workDate': 'permission:shift.manage',
          'PUT /branches/:branchId/staff-skills/:userId': 'permission:booking.settings',
          'GET /branches/:id': 'authenticated',
          'PATCH /branches/:id': 'permission:tenant.settings',
          'GET /channel-accounts': 'permission:channel.connect', // S2-11c
          'GET /channel-accounts/health': 'permission:channel.view', // S2-12b
          'GET /channel-accounts/status': 'permission:chat.view',
          'GET /calls': 'permission:call.answer', // S36-02c
          'POST /calls': 'permission:call.answer',
          'PUT /calls/duty': 'permission:call.answer', // S36-05c
          'POST /calls/:id/accept': 'permission:call.answer',
          'POST /calls/:id/callback': 'permission:call.answer',
          'POST /calls/:id/callback/done': 'permission:call.answer',
          'POST /calls/:id/end': 'permission:call.answer',
          'GET /conversations': 'permission:chat.view', // S2-13b
          'GET /conversations/counts': 'permission:chat.view',
          'GET /conversations/:id': 'permission:chat.view',
          'GET /conversations/:id/messages': 'permission:chat.view', // S2-13c
          'POST /conversations/:id/messages/:messageId/recalled-content':
            'permission:chat.recalled.view', // S3-09b
          'POST /conversations/:id/read': 'permission:chat.view',
          'POST /conversations/:id/done': 'permission:chat.send',
          'POST /conversations/:id/messages': 'permission:chat.send', // S2-14a
          'POST /conversations/:id/images': 'permission:chat.send', // #1902
          'POST /messages/:id/retry': 'permission:chat.send',
          'GET /conversations/:id/assignees': 'permission:chat.view', // S3-06b
          'GET /conversations/:id/assignees/candidates': 'permission:chat.assign', // S3-17b
          'GET /conversations/:id/mentionable': 'permission:chat.send', // S3-07b
          'POST /conversations/:id/assignees': 'permission:chat.assign',
          'DELETE /conversations/:id/assignees/:userId': 'permission:chat.assign',
          'POST /conversations/:id/assignees/:userId/transfer': 'permission:chat.assign',
          'GET /conversations/:id/notes': 'permission:chat.view', // S3-07a
          'POST /conversations/:id/notes': 'permission:chat.send',
          'DELETE /conversations/:id/notes/:noteId': 'permission:chat.send',
          'GET /notifications': 'authenticated', // S3-07c
          'GET /conversations/:id/quick-replies': 'permission:chat.send', // S3-08c
          'POST /customers/lookup': 'permission:customer.view', // S18-07a
          'GET /customers': 'permission:customer.view',
          'GET /customers/imports/template': 'permission:customer.import', // S7-14c/d
          'POST /customers/imports': 'permission:customer.import',
          'GET /customers/imports/:id': 'permission:customer.import',
          'POST /customers/imports/:id/confirm': 'permission:customer.import',
          'GET /customers/match-imports/template': 'permission:customer.import', // S33-10
          'POST /customers/match-imports': 'permission:customer.import',
          'GET /customers/match-imports/:id': 'permission:customer.import',
          'POST /customers/match-imports/:id/confirm': 'permission:customer.import',
          'POST /customers/match-imports/:id/segment': 'permission:customer.import',
          'POST /customers/match-imports/:id/rows/:row/decision': 'permission:customer.import',
          'GET /customers/match-imports/:id/rows': 'permission:customer.import',
          'GET /customers/match-imports/:id/rows/download': 'permission:customer.import',
          'POST /customers/exports': 'permission:customer.export', // S7-15c
          'GET /customers/exports/:id': 'permission:customer.export',
          'GET /customers/exports/:id/download': 'permission:customer.export',
          'GET /customers/:id': 'permission:customer.view', // S3-10b
          'GET /customers/duplicates': 'permission:customer.view', // S3-11f
          'GET /customers/:id/timeline': 'permission:customer.view', // S3-13a
          'GET /customers/:id/zalo-accounts': 'permission:customer.view', // S34-01b
          'POST /customers/:id/conversations': 'permission:customer.view', // S34-01b
          'GET /customers/zalo-lookups/accounts': 'permission:customer.view', // S34-03a
          'POST /customers/zalo-lookups': 'permission:customer.view', // S34-02b
          'POST /customers/zalo-lookups/confirm': 'permission:customer.view', // S34-02c
          'GET /reports/response-times': 'permission:report.view', // S3-16e
          'GET /reports/appointments': 'permission:report.view', // S5-11a
          'GET /reports/revenue': 'permission:report.view', // S19-05a
          'GET /reports/customer-debt': 'permission:report.view', // S19-05b
          'GET /reports/customer-balance': 'permission:report.view', // S32-08b
          'GET /reports/returns-conversions': 'permission:report.view', // S33-06b
          'POST /customers/:id/phone/reveal': 'permission:customer.phone.full',
          'GET /customers/:id/portal': 'permission:customer.view', // S11-06a
          'POST /customers/:id/portal/code': 'permission:customer.portal_invite',
          'POST /customers/:id/portal/code/:codeId/reveal': 'permission:customer.portal_code_view', // S24-03a2
          'POST /customers/:id/portal/revoke': 'permission:customer.portal_invite',
          'POST /conversations/:id/portal-code': 'permission:customer.portal_invite', // S24-03a3
          'GET /customers/:id/consents': 'permission:customer.view', // S3-12d
          'POST /customers/:id/consents': 'permission:customer.clinical.note',
          'GET /customers/:id/clinical': 'permission:customer.clinical.view', // S3-12e
          'GET /customers/:id/clinical/notes': 'permission:customer.clinical.view',
          'PATCH /customers/:id/clinical/profile': 'permission:customer.clinical.note', // S3-12f
          'POST /customers/:id/clinical/notes': 'permission:customer.clinical.note',
          'PUT /customers/:id/clinical/sessions/:appointmentId/metrics':
            'permission:customer.clinical.note', // S13-03b
          'PUT /customers/:id/clinical/visibility': 'permission:customer.clinical.note',
          'POST /customers/:id/clinical/photos/uploads': 'permission:customer.clinical.note', // S3-12h
          'POST /customers/:id/clinical/photos': 'permission:customer.clinical.note',
          'POST /customers/:id/clinical/photos/:photoId/url': 'permission:customer.clinical.view',
          'DELETE /customers/:id/clinical/photos/:photoId': 'permission:customer.clinical.note',
          'POST /customers': 'permission:customer.edit', // S3-10d
          'POST /customers/:id/phones': 'permission:customer.edit',
          'PUT /customers/:id/phones/:identityId': 'permission:customer.edit',
          'DELETE /customers/:id/phones/:identityId': 'permission:customer.edit',
          'PATCH /customers/:id': 'permission:customer.edit',
          'POST /customers/:id/merge': 'permission:customer.edit', // S3-11e
          'GET /customer-tags': 'permission:customer.view', // S3-10c
          'POST /customer-tags': 'permission:tenant.settings',
          'PATCH /customer-tags/:id': 'permission:tenant.settings',
          'GET /customer-fields': 'permission:customer.view',
          'POST /customer-fields': 'permission:tenant.settings',
          'PATCH /customer-fields/:id': 'permission:tenant.settings',
          'PUT /customers/:id/tags/:tagId': 'permission:customer.edit',
          'DELETE /customers/:id/tags/:tagId': 'permission:customer.edit',
          'GET /quick-replies': 'permission:chat.send',
          'POST /quick-replies': 'permission:chat.assign', // S3-08b
          'PATCH /quick-replies/:id': 'permission:chat.assign',
          'DELETE /quick-replies/:id': 'permission:chat.assign',
          'POST /notifications/read': 'authenticated',
          'POST /channel-accounts': 'permission:channel.connect',
          'GET /channel-accounts/:id/qr': 'permission:channel.connect',
          'POST /channel-accounts/:id/rescan': 'permission:channel.connect',
          'POST /channel-accounts/:id/sync-messages': 'permission:channel.connect',
          'DELETE /channel-accounts/:id': 'permission:channel.connect',
          'GET /channel-accounts/branch-links': 'permission:channel.connect', // S15-03b
          'PUT /channel-accounts/branch-links/:id': 'permission:channel.connect',
          'PATCH /tenant': 'permission:tenant.settings',
          'PATCH /tenant/login-otp': 'permission:tenant.settings',
          'POST /tenant/logo': 'permission:tenant.settings',
          'POST /tenant/logo-upload': 'permission:tenant.settings',
          'DELETE /tenant/logo': 'permission:tenant.settings',
          'GET /tenant': 'authenticated', // S1-12a
          'GET /tenant/subscription': 'permission:subscription.manage',
          // S3-15e2; US-PUSH-05, -07; brainstorm §3.9; invariants 1, 7, 10.
          'POST /push/opened': 'authenticated',
          'GET /push/settings': 'authenticated',
          'PUT /push/settings': 'authenticated',
          'GET /push/subscriptions': 'authenticated',
          'POST /push/subscriptions': 'authenticated',
          'DELETE /push/subscriptions/:id': 'authenticated',
          'POST /push/test': 'authenticated', // S3-14b
          'GET /me': 'authenticated', // S1-08i
          'GET /me/sessions': 'authenticated', // S1-09e
          'GET /me/sessions/:id': 'authenticated',
          'DELETE /me/sessions': 'authenticated',
          'DELETE /me/sessions/:id': 'authenticated',
          'GET /audit-logs': 'permission:audit.view', // S1-23a
          'GET /users': 'permission:user.manage', // S1-13c
          'GET /users/:id': 'permission:user.manage',
          'POST /users': 'permission:user.manage', // S1-13f
          'PATCH /users/:id': 'permission:user.manage', // S1-13g
          'GET /users/:id/sessions': 'permission:user.manage', // S1-09f
          'GET /users/:id/sessions/:sessionId': 'permission:user.manage',
          'DELETE /users/:id/sessions': 'permission:user.manage',
          'DELETE /users/:id/sessions/:sessionId': 'permission:user.manage',
          'POST /users/:id/disable': 'permission:user.manage', // S1-09g
          'POST /users/:id/enable': 'permission:user.manage',
          'POST /users/:id/unlock': 'permission:user.manage',
          'PUT /users/:id/branch-roles': 'permission:user.manage',
          'POST /me/password': 'authenticated', // S1-09h
          'POST /users/:id/activation-link': 'permission:user.manage', // S1-10e
          'POST /users/:id/password-reset-link': 'permission:user.manage',
          'POST /auth/credential-token/consume': 'public',
          'POST /auth/login': 'public',
          'POST /auth/otp/resend': 'public', // S1-11e
          'POST /auth/otp/verify': 'public',
          'POST /auth/refresh': 'public',
          'POST /branches': 'permission:tenant.settings',
          'POST /branches/:id/archive': 'permission:tenant.settings',
          'POST /auth/logout': 'authenticated',
          'POST /platform/auth/login': 'platform-entry',
          'POST /platform/auth/refresh': 'platform-entry',
          'POST /platform/auth/logout': 'platform',
          'GET /platform/tenants': 'platform', // S1-16l
          'GET /platform/plans': 'platform',
          'POST /platform/tenants': 'platform',
          'GET /platform/tenants/:id': 'platform',
          'POST /platform/tenants/:id/suspend': 'platform',
          'POST /platform/tenants/:id/reactivate': 'platform',
          'PATCH /platform/tenants/:id/subscription': 'platform',
          'POST /platform/tenants/:id/domains': 'platform',
          'POST /platform/tenants/:id/domains/remove': 'platform',
          'POST /platform/tenants/:id/owner-activation-link': 'platform',
          'GET /platform/channel-health': 'platform', // S2-18c
          'GET /platform/channel-health/tenants/:id': 'platform',
          // S8 inventory: reads are authenticated and the services recheck inventory.view OR
          // inventory.manage by scope (inventory-access coverageOf); writes need inventory.manage;
          // the receipt-lot lookup needs inventory.manage; consumption needs inventory.consume.
          // No inventory route is public.
          'GET /inventory/products': 'authenticated',
          'GET /inventory/products/:id': 'authenticated',
          'POST /inventory/products': 'permission:inventory.manage',
          'PATCH /inventory/products/:id': 'permission:inventory.manage',
          'POST /inventory/products/:id/archive': 'permission:inventory.manage',
          'POST /inventory/products/:id/restore': 'permission:inventory.manage',
          // S28-02b
          'POST /inventory/products/image-uploads': 'permission:inventory.manage',
          'POST /inventory/products/:id/image': 'permission:inventory.manage',
          'POST /inventory/products/:id/image/remove': 'permission:inventory.manage',
          // S25-04
          'GET /inventory/product-imports/template': 'permission:inventory.manage',
          'GET /inventory/product-imports/:id': 'permission:inventory.manage',
          'POST /inventory/product-imports': 'permission:inventory.manage',
          'POST /inventory/product-imports/:id/confirm': 'permission:inventory.manage',
          'GET /inventory/warehouses': 'authenticated',
          'POST /inventory/warehouses': 'permission:inventory.manage',
          'PATCH /inventory/warehouses/:id': 'permission:inventory.manage',
          'POST /inventory/warehouses/:id/default': 'permission:inventory.manage',
          'POST /inventory/warehouses/:id/archive': 'permission:inventory.manage',
          'POST /inventory/warehouses/:id/restore': 'permission:inventory.manage',
          'GET /inventory/suppliers': 'authenticated',
          'GET /inventory/suppliers/:id': 'authenticated',
          'POST /inventory/suppliers': 'permission:inventory.manage',
          'PATCH /inventory/suppliers/:id': 'permission:inventory.manage',
          'POST /inventory/suppliers/:id/archive': 'permission:inventory.manage',
          'POST /inventory/suppliers/:id/restore': 'permission:inventory.manage',
          'GET /inventory/purchase-orders': 'authenticated',
          'GET /inventory/purchase-orders/:id': 'authenticated',
          'GET /inventory/purchase-orders/:id/receipt-lot': 'permission:inventory.manage',
          'POST /inventory/purchase-orders': 'permission:inventory.manage',
          'PATCH /inventory/purchase-orders/:id': 'permission:inventory.manage',
          'POST /inventory/purchase-orders/:id/approve': 'permission:inventory.manage',
          'POST /inventory/purchase-orders/:id/cancel': 'permission:inventory.manage',
          'POST /inventory/purchase-orders/:id/close': 'permission:inventory.manage',
          'POST /inventory/purchase-orders/:id/receipts': 'permission:inventory.manage',
          'GET /inventory/alerts': 'authenticated',
          'GET /inventory/balances': 'authenticated',
          'GET /inventory/movements': 'authenticated',
          'GET /inventory/documents': 'authenticated',
          'GET /inventory/documents/:id': 'authenticated',
          'POST /inventory/documents': 'permission:inventory.manage',
          'POST /inventory/documents/:id/reversal': 'permission:inventory.manage',
          'GET /inventory/pending-issues': 'authenticated',
          'POST /inventory/pending-issues/:id/retry': 'permission:inventory.manage',
          'POST /inventory/pending-issues/:id/dismiss': 'permission:inventory.manage',
          'GET /inventory/min-levels': 'authenticated',
          'PUT /inventory/min-levels': 'permission:inventory.manage',
          'GET /inventory/services': 'authenticated',
          'GET /inventory/services/:serviceId/norms': 'authenticated',
          'PUT /inventory/services/:serviceId/norms': 'permission:inventory.manage',
          'GET /inventory/settings': 'authenticated',
          'PUT /inventory/settings': 'permission:inventory.manage',
          'GET /inventory/appointments/availability': 'permission:inventory.consume',
          'GET /inventory/appointments/:appointmentId/deduction': 'authenticated',
          'GET /inventory/appointments/:appointmentId/consumption-options':
            'permission:inventory.consume',
          'POST /inventory/appointments/:appointmentId/consumption': 'permission:inventory.consume',
          ...devPush,
        });
      } finally {
        await built.close();
      }
    },
  );
});
