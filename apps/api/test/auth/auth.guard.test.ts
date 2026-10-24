// AuthGuard (S1-07h) over HTTP on a real Nest server (createApp: TenantMiddleware, SameOriginGuard,
// ProblemFilter) bound to an ephemeral loopback port, with sessions in the Compose Postgres. The
// tenant resolver is a stub mapping two hosts to two real tenants. Test-only controllers: they read
// no tenant data and need no permission (S1-08), so the definition-of-done §5 permission cases do
// not apply; tenant separation is the "token of A on host B" case. No external service.
import { createSecretKey, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import 'reflect-metadata';
import { Controller, Get, HttpCode, Module, Post, Req, SetMetadata } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { eq } from 'drizzle-orm';
import type { Request } from 'express';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { problemSchema } from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import { tenants, users } from '../../src/db/schema/index.js';
import {
  Authenticated,
  Public,
  ROUTE_ACCESS,
  routeAccessOf,
} from '../../src/modules/auth/auth.decorators.js';
import { AuthGuard, principalOf } from '../../src/modules/auth/auth.guard.js';
import {
  createSession,
  revokeSession,
  type SessionTimes,
} from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken, signAccessToken } from '../../src/modules/auth/token.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = config.auth!;
const PLATFORM = config.platformHost!;
const HOST_A = 'acme.spa.localhost';
const HOST_B = 'bravo.spa.localhost';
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

@Controller('platform/ag')
class PlatformController {
  @Get()
  get(@Req() req: Request) {
    return echo('platform', req);
  }
}

@Module({ controllers: [ItemsController, OpenController, PlatformController] })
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

async function start(sessionActive?: ConstructorParameters<typeof AuthGuard>[1]) {
  logs = [];
  const destination = { write: (line: string) => void logs.push(line) };
  app = await createApp(config, createLogger('info', destination), [GuardProbeModule], {
    tenantResolver: resolver,
  });
  // createApp does not register AuthGuard yet (S1-07h2 does): added here after SameOriginGuard,
  // the order createApp will use.
  app.useGlobalGuards(new AuthGuard(auth, sessionActive));
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
}

interface Reply {
  status: number;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

/** GET (or a same-origin JSON POST) with Host `host` and raw header pairs. */
function send(
  host: string,
  path: string,
  { method = 'GET', headers = [] as [string, string][] } = {},
): Promise<Reply> {
  const body = method === 'POST' ? '{}' : undefined;
  const all: string[] = ['host', `${host}:${port}`];
  if (body !== undefined) {
    all.push('origin', `http://${host}:${port}`, 'content-type', 'application/json');
    all.push('content-length', String(body.length));
  }
  for (const [k, v] of headers) all.push(k, v);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: all }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: JSON.parse(text) as Record<string, unknown>,
        }),
      );
    });
    req.on('error', reject);
    req.end(body);
  });
}

const bearer = (token: string): [string, string][] => [['authorization', `Bearer ${token}`]];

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

/** The single 401 every refusal is, and nothing handled. */
function expectRefused(reply: Reply, code = 'AUTH_UNAUTHENTICATED') {
  expect(reply.status).toBe(401);
  expect(reply.headers['www-authenticate']).toBe('Bearer');
  expect(problemSchema.parse(reply.body)).toMatchObject({ status: 401, code });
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
  await app?.close();
  app = undefined;
  handled.length = 0;
});
afterAll(() => closeDatabase());

describe('AuthGuard: default deny', () => {
  it('serves a live session and binds its principal server side', async () => {
    await start();
    const user = await signedIn(A);
    const reply = await send(HOST_A, '/ag/items', { headers: bearer(user.token) });
    expect(reply.status).toBe(200);
    expect(reply.body.principal).toEqual({
      tenantId: A,
      userId: user.sub,
      sessionId: user.sid,
    });
    const post = await send(HOST_A, '/ag/items', { method: 'POST', headers: bearer(user.token) });
    expect(post.status).toBe(200);
    expect(handled).toEqual(['list', 'create']);
  });

  it('refuses a route without any access metadata when no token is sent', async () => {
    await start();
    expectRefused(await send(HOST_A, '/ag/items'));
    expectRefused(await send(HOST_A, '/ag/items', { method: 'POST' }));
  });

  it.each([
    ['another scheme', (t: string) => [['authorization', `Basic ${t}`]]],
    ['no token', () => [['authorization', 'Bearer ']]],
    ['two headers', (t: string) => [...bearer(t), ...bearer(t)]],
    ['a cookie', (t: string) => [['cookie', `access_token=${t}`]]],
    ['trailing text', (t: string) => [['authorization', `Bearer ${t} x`]]],
  ] as [string, (t: string) => [string, string][]][])(
    'refuses a token presented as %s',
    async (_, headers) => {
      await start();
      const user = await signedIn(A);
      expectRefused(await send(HOST_A, '/ag/items', { headers: headers(user.token) }));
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
      expectRefused(await send(HOST_A, '/ag/items', { headers: bearer(token) }));
    }
    const old = await signAccessToken(
      auth,
      user,
      Date.now() - (auth.accessTokenTtlSeconds + 60) * 1000,
    );
    expectRefused(await send(HOST_A, '/ag/items', { headers: bearer(old) }), 'AUTH_TOKEN_EXPIRED');
  });

  it("refuses tenant A's token on tenant B's host", async () => {
    await start();
    const user = await signedIn(A);
    expectRefused(await send(HOST_B, '/ag/items', { headers: bearer(user.token) }));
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
      expectRefused(await send(HOST_A, '/ag/items', { headers: bearer(token) }));
    }
    const C = await createTestTenant('Spa guard C');
    hosts.set('charlie.spa.localhost', C);
    const suspended = await signedIn(C);
    expect(
      (await send('charlie.spa.localhost', '/ag/items', { headers: bearer(suspended.token) }))
        .status,
    ).toBe(200);
    handled.length = 0;
    await withPlatformTenant(C, (tx) =>
      tx.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, C)),
    );
    expectRefused(
      await send('charlie.spa.localhost', '/ag/items', { headers: bearer(suspended.token) }),
    );
  });

  it('answers 503 and never authenticates when the session check fails', async () => {
    await start(async () => {
      throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    });
    const user = await signedIn(A);
    const reply = await send(HOST_A, '/ag/items', { headers: bearer(user.token) });
    expect(reply.status).toBe(503);
    expect(problemSchema.parse(reply.body)).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(handled).toEqual([]);
    expect(logs.join('\n')).toContain('ECONNREFUSED'); // the cause's code, logged server side
  });

  it('never accepts a tenant token on the platform host', async () => {
    await start();
    const user = await signedIn(A);
    expectRefused(await send(PLATFORM, '/platform/ag', { headers: bearer(user.token) }));
    expectRefused(await send(PLATFORM, '/platform/ag'));
  });

  it('serves @Public() routes anonymously; a route-level @Authenticated() overrides', async () => {
    await start();
    const open = await send(HOST_A, '/ag/open');
    expect([open.status, open.body.principal]).toEqual([200, null]);
    handled.length = 0;
    expectRefused(await send(HOST_A, '/ag/open/closed'));
    const user = await signedIn(A);
    expect((await send(HOST_A, '/ag/open/closed', { headers: bearer(user.token) })).status).toBe(
      200,
    );
  });

  it('runs after SameOriginGuard: a cross-origin mutation is its 403, not a 401', async () => {
    await start();
    const reply = await send(HOST_A, '/ag/items', {
      method: 'POST',
      headers: [['origin', 'https://evil.example']],
    });
    expect([reply.status, reply.body.code]).toEqual([403, 'FORBIDDEN']);
  });

  it('logs no token or authorization header, refused or served', async () => {
    await start(async () => {
      throw new Error('down');
    });
    const user = await signedIn(A);
    await send(HOST_A, '/ag/items', { headers: bearer(user.token) });
    await send(HOST_A, '/ag/items', { headers: bearer(`${user.token}x`) });
    await app!.close();
    app = undefined;
    expect(logs.length).toBeGreaterThan(0);
    const text = logs.join('\n');
    expect(text).not.toContain(user.token.split('.')[2]!);
    expect(text).not.toMatch(/bearer/i);
  });
});

describe('route access metadata', () => {
  it('reads the route, else the controller, else the authenticated default; refuses junk', () => {
    expect(routeAccessOf(ItemsController.prototype.list, ItemsController)).toBe('authenticated');
    expect(routeAccessOf(OpenController.prototype.open, OpenController)).toBe('public');
    expect(routeAccessOf(OpenController.prototype.closed, OpenController)).toBe('authenticated');
    class Junk {
      @SetMetadata(ROUTE_ACCESS, 'anyone')
      route() {}
    }
    expect(() => routeAccessOf(Junk.prototype.route, Junk)).toThrow(TypeError);
  });

  it('every production route is authenticated unless it is on the public allowlist', async () => {
    type Callable = (...args: never[]) => unknown;
    const src = fileURLToPath(new URL('../../src/', import.meta.url));
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? files(join(dir, e.name))
          : e.name.endsWith('.ts')
            ? [join(dir, e.name)]
            : [],
      );
    const paths = (value: unknown): string[] =>
      (Array.isArray(value) ? value : [value ?? '']).map(String);
    const VERBS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD', 'SEARCH'];
    const found = new Map<string, string>();
    for (const file of files(src).filter((f) => readFileSync(f, 'utf8').includes('@Controller('))) {
      const exports = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
      for (const target of Object.values(exports)) {
        if (typeof target !== 'function' || !Reflect.hasMetadata(PATH_METADATA, target)) continue;
        const proto = (target as Callable).prototype as Record<string, unknown>;
        for (const name of Object.getOwnPropertyNames(proto)) {
          const handler = name === 'constructor' ? undefined : proto[name];
          if (typeof handler !== 'function' || !Reflect.hasMetadata(PATH_METADATA, handler))
            continue;
          const verb = VERBS[Reflect.getMetadata(METHOD_METADATA, handler) as number];
          for (const base of paths(Reflect.getMetadata(PATH_METADATA, target)))
            for (const path of paths(Reflect.getMetadata(PATH_METADATA, handler))) {
              const route = `${verb} ${`/${base}/${path}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1')}`;
              found.set(`${route} (${relative(src, file)})`, routeAccessOf(handler, target));
            }
        }
      }
    }
    expect(Object.fromEntries(found)).toEqual({
      'GET /healthz (platform/health/health.module.ts)': 'public',
      'GET /readyz (platform/health/health.module.ts)': 'public',
      'POST /dev/push/subscribe (modules/push/dev-push.module.ts)': 'public',
      'POST /dev/push/test (modules/push/dev-push.module.ts)': 'public',
    });
  });
});
