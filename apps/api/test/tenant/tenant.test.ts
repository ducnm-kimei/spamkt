// S0-09b2: request tenant resolution over HTTP, in both deployment modes, against a real Nest server
// on loopback and the Compose Postgres (spa_app). The tenant_domains directory is not writable by
// spa_app (S0-09a), so a registered hostname is simulated by wrapping lookupTenantByHost; an
// unregistered one goes to the real database. Probe routes here only echo the resolved tenant id and
// read no tenant data, so the four permission cases of definition-of-done §5 do not apply.
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import 'reflect-metadata';
import { Controller, Get, Logger, Module, Req } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { eq } from 'drizzle-orm';
import type { Request } from 'express';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger, LOG } from '@spamkt/logger';
import { createApp, main } from '../../src/app.module.js';
import { tenants } from '../../src/db/schema/index.js';
import { type Env, loadApiConfig } from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  DbAccessError,
  openDatabase,
  withTenant,
} from '../../src/platform/db/index.js';
import { READINESS_TIMEOUT_MS } from '../../src/platform/health/health.module.js';
import { PENDING_MAX } from '../../src/platform/tenant/host.js';
import {
  ConfiguredTenantResolver,
  DEBUG_TENANT_HEADER,
  READINESS_LOOKUP_HOST,
  SINGLE_TENANT_RETRY_MS,
  TENANT_UNAVAILABLE as UNAVAILABLE,
  TenantConfigError,
  tenantIdOf,
  type TenantResolver,
} from '../../src/platform/tenant/tenant.js';

/** Registered hostnames of the simulated directory; anything else reaches the real function. */
const directory = vi.hoisted(() => ({
  hosts: new Map<string, string>(),
  fail: false,
  calls: [] as string[],
  /** withTenant fails as if the database did not answer; tenantChecks counts its calls. */
  dbDown: false,
  tenantChecks: 0,
  /** When set, every lookup waits on it. */
  hang: undefined as Promise<string> | undefined,
}));
vi.mock('../../src/platform/db/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/platform/db/index.js')>();
  return {
    ...real,
    lookupTenantByHost: async (host: string) => {
      directory.calls.push(host);
      if (directory.fail) throw new real.DbAccessError('HOST_LOOKUP_FAILED');
      if (directory.hang) return directory.hang;
      return directory.hosts.get(host) ?? real.lookupTenantByHost(host);
    },
    withTenant: ((...args: Parameters<typeof real.withTenant>) => {
      directory.tenantChecks++;
      if (directory.dbDown) return Promise.reject(new Error('connect ECONNREFUSED'));
      return real.withTenant(...args);
    }) as typeof real.withTenant,
  };
});

const SECRET = 'sentinel-Secret-4c1d';
// The container's real spa_app settings: the app's pool connects with exactly these (#30).
const env: Env = {
  NODE_ENV: 'test',
  DB_HOST: process.env.DB_HOST,
  DB_PORT: process.env.DB_PORT,
  DB_NAME: process.env.DB_NAME,
  DB_PASSWORD: process.env.DB_PASSWORD ?? SECRET,
  // The api validates spa_platform's settings at startup (S1-03c).
  DB_PLATFORM_USER: 'spa_platform',
  DB_PLATFORM_PASSWORD: process.env.DB_PLATFORM_PASSWORD ?? SECRET,
  REDIS_HOST: process.env.REDIS_HOST,
};
const A = uuidv7();
const B = uuidv7();

@Controller('probe')
class TenantProbeController {
  private readonly logger = new Logger('TenantProbeService');

  @Get('tenant')
  tenant(@Req() req: Request) {
    this.logger.log('handled');
    return { tenantId: tenantIdOf(req) ?? null };
  }
}
@Module({ controllers: [TenantProbeController] })
class TenantProbeModule {}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** One request with an explicit Host (fetch cannot set it) and no body, on its own connection. */
function send(
  method: string,
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port, path, headers, agent: false, method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    })
      .on('error', reject)
      .end();
  });
}
const get = (port: number, path: string, headers: Record<string, string>) =>
  send('GET', port, path, headers);

/** A raw HTTP request (repeated headers, raw UTF-8 bytes); resolves with the status code. */
function rawStatus(port: number, head: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () =>
      socket.end(`${head}\r\nConnection: close\r\n\r\n`),
    );
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (c: string) => (text += c));
    socket.on('end', () => resolve(Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1] ?? 0)));
    socket.on('error', reject);
  });
}

const created: string[] = [];
async function createTenant(): Promise<string> {
  const id = uuidv7();
  created.push(id);
  await withTenant(id, (tx) => tx.insert(tenants).values({ id, tenantId: id, name: 'Spa Test' }));
  return id;
}

let app: NestExpressApplication | undefined;
let lines: string[] = [];
async function start(over: Env = {}, tenantResolver?: TenantResolver): Promise<number> {
  lines = [];
  const config = loadApiConfig({ ...env, ...over });
  const logger = createLogger('debug', { write: (l: string) => void lines.push(l) });
  app = await createApp(config, logger, [TenantProbeModule], { tenantResolver });
  await app.listen(0, '127.0.0.1');
  return (app.getHttpServer().address() as AddressInfo).port;
}
const parsed = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

beforeEach(() => {
  openDatabase(); // app.close() of the previous test closed it; fixtures go through withTenant
  directory.hosts = new Map([
    ['a.spa.localhost', A],
    ['b.vn', B],
  ]);
  directory.fail = false;
  directory.calls = [];
  directory.dbDown = false;
  directory.tenantChecks = 0;
  directory.hang = undefined;
});

afterEach(async () => {
  await app?.close();
  app = undefined;
});

afterAll(async () => {
  openDatabase();
  for (const id of created) {
    await withTenant(id, (tx) => tx.delete(tenants).where(eq(tenants.id, id)));
  }
  await closeDatabase();
});

/** The problem body without its per-request id. */
const problemOf = (reply: Reply) => {
  const { requestId, ...rest } = JSON.parse(reply.body) as Record<string, unknown>;
  expect(requestId).toEqual(expect.any(String));
  return rest;
};
const NOT_FOUND = {
  type: 'about:blank',
  title: 'Not Found',
  status: 404,
  code: 'TENANT_NOT_FOUND',
  instance: '/:unmatched',
};

describe('multi_tenant (default): tenant from Host', () => {
  it('resolves a registered hostname, in any spelling, and binds it to every log line', async () => {
    const port = await start();
    for (const host of ['a.spa.localhost', 'A.Spa.Localhost:8080', 'a.spa.localhost.']) {
      const res = await get(port, '/probe/tenant', { host });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ tenantId: A });
    }
    expect(directory.calls).toEqual(['a.spa.localhost']); // cached after the first lookup
    expect(JSON.parse((await get(port, '/probe/tenant', { host: 'b.vn' })).body)).toEqual({
      tenantId: B,
    });
    const handled = parsed().filter((l) => l.context === 'TenantProbeService');
    expect(handled.map((l) => l.tenantId)).toEqual([A, A, A, B]);
    const access = parsed().filter((l) => l.msg === 'request completed');
    expect(access.map((l) => l.tenantId)).toEqual([A, A, A, B]);
  });

  it('unknown (real database), malformed and IP hosts get the same 404', async () => {
    const port = await start();
    const hosts = [
      'nobody.spa.localhost', // a real lookup_tenant() miss
      'localhost',
      '127.0.0.1',
      '[::1]',
      'a.spa.localhost:99999',
      'evil.vn,a.spa.localhost',
      'a.spa.localhost/x',
    ];
    for (const host of hosts) {
      const res = await get(port, '/probe/tenant', { host });
      expect(res.status, host).toBe(404);
      expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
      expect(problemOf(res), host).toEqual(NOT_FOUND);
      expect(res.body).not.toContain('spa.localhost');
      expect(res.body).not.toContain('127.0.0.1');
    }
    // An unknown route is the same 404 before routing: it reveals nothing either.
    expect(problemOf(await get(port, '/no-such-route', { host: 'x.vn' }))).toEqual(NOT_FOUND);
    expect(lines.join('')).not.toMatch(/nobody|evil\.vn/);
    expect(directory.calls).toEqual(['nobody.spa.localhost', 'x.vn']); // malformed never looked up
  });

  it('a Unicode Host sent as raw UTF-8 bytes is the same 404, never looked up', async () => {
    const port = await start();
    // socket.end(string) writes UTF-8; Node decodes header bytes as latin1 (mojibake).
    expect(await rawStatus(port, 'GET /probe/tenant HTTP/1.1\r\nHost: làmđẹp.vn')).toBe(404);
    expect(await rawStatus(port, 'GET /probe/tenant HTTP/1.1\r\nHost: café.vn')).toBe(404);
    expect(directory.calls).toEqual([]);
  });

  it('a repeated Host header never resolves', async () => {
    const port = await start();
    const status = await rawStatus(
      port,
      'GET /probe/tenant HTTP/1.1\r\nHost: a.spa.localhost\r\nHost: a.spa.localhost',
    );
    expect([400, 404]).toContain(status);
  });

  it('forwarding and tenant headers cannot select a tenant', async () => {
    const port = await start();
    const spoof = {
      'x-forwarded-host': 'a.spa.localhost',
      forwarded: 'host=a.spa.localhost',
      'x-tenant-id': A,
    };
    const unknown = await get(port, '/probe/tenant?tenant=a.spa.localhost', {
      host: 'nobody.spa.localhost',
      ...spoof,
    });
    expect(unknown.status).toBe(404);
    const other = await get(port, '/probe/tenant', { host: 'b.vn', ...spoof });
    expect(JSON.parse(other.body)).toEqual({ tenantId: B });
  });

  it('a failed lookup is a sanitized 503 with Retry-After, and is not cached', async () => {
    const port = await start();
    directory.fail = true;
    const res = await get(port, '/probe/tenant', { host: 'a.spa.localhost' });
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(problemOf(res)).toEqual({
      type: 'about:blank',
      title: 'Service Unavailable',
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      instance: '/:unmatched',
    });
    expect(lines.join('')).not.toContain('a.spa.localhost');
    directory.fail = false;
    expect((await get(port, '/probe/tenant', { host: 'a.spa.localhost' })).status).toBe(200);
  });

  it('the probes are tenant-free: an unknown Host never fails them (GET and HEAD)', async () => {
    const port = await start();
    directory.fail = true;
    for (const host of ['nobody.spa.localhost', '127.0.0.1']) {
      expect((await get(port, '/healthz', { host })).status).toBe(200);
      expect((await get(port, '/healthz?x=1', { host })).status).toBe(200);
      expect((await get(port, '/readyz?x=1', { host })).status).not.toBe(404);
      for (const path of ['/healthz', '/readyz']) {
        const status = await rawStatus(port, `HEAD ${path} HTTP/1.1\r\nHost: ${host}`);
        expect(status, path).not.toBe(404);
      }
    }
    expect(directory.calls).not.toContain('nobody.spa.localhost');
    // Other methods on a probe path are ordinary routes: the tenant is resolved first.
    directory.fail = false;
    for (const path of ['/healthz', '/HEALTHZ/']) {
      const res = await send('POST', port, path, { host: 'nobody.spa.localhost' });
      expect(problemOf(res), path).toEqual(NOT_FOUND);
    }
  });

  it('probe exclusion covers every spelling the router accepts (trailing slash, any case)', async () => {
    const port = await start();
    const host = 'nobody.spa.localhost';
    for (const path of ['/healthz/', '/HEALTHZ', '/Healthz/', '/readyz/', '/READYZ', '/ReadyZ/']) {
      for (const method of ['GET', 'HEAD']) {
        const res = await send(method, port, `${path}?x=1`, { host });
        expect(res.status, `${method} ${path}`).not.toBe(404);
        if (path.toLowerCase().startsWith('/healthz')) expect(res.status).toBe(200);
      }
    }
    expect(directory.calls).not.toContain(host);
    // Not a probe: tenant first.
    expect((await get(port, '/healthzz', { host })).status).toBe(404);
    expect(directory.calls).toContain(host);
  });

  it('a resolver that throws synchronously answers through next(error); the server lives on', async () => {
    const throwing = (error: unknown): TenantResolver => ({
      resolve: () => {
        throw error;
      },
    });
    let port = await start({}, throwing(new DbAccessError('HOST_LOOKUP_FAILED')));
    const res = await get(port, '/probe/tenant', { host: 'a.spa.localhost' });
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    await app?.close();
    port = await start({}, throwing(new TypeError('boom')));
    expect((await get(port, '/probe/tenant', { host: 'a.spa.localhost' })).status).toBe(500);
    expect((await get(port, '/healthz', { host: 'a.spa.localhost' })).status).toBe(200);
  });

  it('development /readyz never waits on the debug resolution longer than the check', async () => {
    const port = await start(
      { NODE_ENV: 'development' },
      { resolve: () => new Promise<string>(() => undefined) },
    );
    for (let i = 0; i < 2; i++) {
      // The first check runs (Postgres, Redis); the second is the cached answer.
      const started = performance.now();
      const res = await get(port, '/readyz', { host: 'a.spa.localhost' });
      expect(res.status).toBe(200);
      expect(res.headers[DEBUG_TENANT_HEADER.toLowerCase()]).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(i === 0 ? READINESS_TIMEOUT_MS : 200);
    }
  });

  it('X-Debug-Tenant-Id on /readyz only in development, only when resolved', async () => {
    let port = await start();
    let res = await get(port, '/readyz', { host: 'a.spa.localhost' });
    expect(res.headers[DEBUG_TENANT_HEADER.toLowerCase()]).toBeUndefined();
    await app?.close();
    port = await start({ NODE_ENV: 'development' });
    res = await get(port, '/readyz', { host: 'a.spa.localhost' });
    expect(res.headers[DEBUG_TENANT_HEADER.toLowerCase()]).toBe(A);
    // A cached readiness answer still carries a cached tenant.
    res = await get(port, '/readyz', { host: 'a.spa.localhost' });
    expect(res.headers[DEBUG_TENANT_HEADER.toLowerCase()]).toBe(A);
    for (const host of ['nobody.spa.localhost', '127.0.0.1']) {
      res = await get(port, '/readyz', { host });
      expect(res.headers[DEBUG_TENANT_HEADER.toLowerCase()]).toBeUndefined();
      expect(res.status).not.toBe(404);
    }
    directory.fail = true;
    res = await get(port, '/readyz', { host: 'b.vn' });
    expect(res.headers[DEBUG_TENANT_HEADER.toLowerCase()]).toBeUndefined();
    expect(res.status).not.toBe(404);
    // Never on another route, even in development.
    res = await get(port, '/probe/tenant', { host: 'a.spa.localhost' });
    expect(res.headers[DEBUG_TENANT_HEADER.toLowerCase()]).toBeUndefined();
  });
});

describe('readiness of the Host lookup path', () => {
  const resolver = (logger = createLogger('silent')) =>
    new ConfiguredTenantResolver(loadApiConfig(env), logger);

  it('goes through the directory: one lookup of the reserved name, then its cached miss', async () => {
    const r = resolver();
    expect(await r.ready()).toBe(true);
    expect(await r.ready()).toBe(true);
    expect(directory.calls).toEqual([READINESS_LOOKUP_HOST]);
  });

  it('respects the directory caps: a full unknown lane is not ready, with no extra lookup', async () => {
    const r = resolver();
    const gate = Promise.withResolvers<string>();
    directory.hang = gate.promise;
    const flood = Array.from({ length: PENDING_MAX }, (_, i) =>
      r.resolve({
        headers: { host: `r${i}.vn` },
        headersDistinct: { host: [`r${i}.vn`] },
      } as never),
    );
    expect(await r.ready()).toBe(false);
    expect(directory.calls).not.toContain(READINESS_LOOKUP_HOST);
    expect(directory.calls).toHaveLength(PENDING_MAX);
    gate.resolve(A);
    await Promise.all(flood);
    directory.hang = undefined;
    expect(await r.ready()).toBe(true);
  });
});

describe('single_tenant: always SINGLE_TENANT_ID', () => {
  it('never reads Host: any value (IP, localhost, service name, none) is the tenant', async () => {
    const id = await createTenant();
    const port = await start({ DEPLOYMENT_MODE: 'single_tenant', SINGLE_TENANT_ID: id });
    const hosts = ['a.spa.localhost', 'B.VN:443', '127.0.0.1:3000', 'localhost', 'api', '[::1]'];
    for (const host of hosts) {
      const res = await get(port, '/probe/tenant', { host });
      expect(JSON.parse(res.body), host).toEqual({ tenantId: id });
    }
    expect(await rawStatus(port, 'GET /probe/tenant HTTP/1.0')).toBe(200); // no Host at all
    expect(directory.calls).toEqual([]);
  });

  it('starts when the database is unavailable: NOT_READY and 503 until the check succeeds', async () => {
    const id = await createTenant();
    directory.dbDown = true;
    const port = await start({ DEPLOYMENT_MODE: 'single_tenant', SINGLE_TENANT_ID: id });
    expect(parsed()).toContainEqual(
      expect.objectContaining({ level: 'warn', msg: LOG.tenantLookupDegraded, code: UNAVAILABLE }),
    );
    lines = [];
    for (let i = 0; i < 3; i++) {
      const refused = await get(port, '/probe/tenant', { host: 'spa.vn' });
      expect(refused.status).toBe(503);
      expect(refused.headers['retry-after']).toBe(String(SINGLE_TENANT_RETRY_MS / 1000));
      expect(problemOf(refused)).toMatchObject({ code: UNAVAILABLE });
    }
    // Rate-limited: one warn for the three, no per-request error line, warn access lines.
    expect(parsed().filter((l) => l.msg === LOG.tenantLookupDegraded)).toEqual([
      expect.objectContaining({ level: 'warn', code: UNAVAILABLE, count: 1 }),
    ]);
    expect(parsed().filter((l) => l.level === 'error')).toEqual([]);
    expect(parsed().filter((l) => l.msg === LOG.requestCompleted)).toHaveLength(3);
    expect(problemOf(await get(port, '/readyz', { host: 'spa.vn' }))).toMatchObject({
      status: 503,
      code: 'NOT_READY',
    });
    expect(lines.join('')).not.toContain(id);
    directory.dbDown = false;
    const res = await get(port, '/probe/tenant', { host: 'spa.vn' });
    expect(JSON.parse(res.body)).toEqual({ tenantId: id });
  });

  it('retries the check in the background until the database answers', async () => {
    const id = await createTenant();
    directory.dbDown = true;
    await start({ DEPLOYMENT_MODE: 'single_tenant', SINGLE_TENANT_ID: id });
    const before = directory.tenantChecks;
    directory.dbDown = false;
    await expect
      .poll(() => directory.tenantChecks, { timeout: SINGLE_TENANT_RETRY_MS * 2, interval: 100 })
      .toBeGreaterThan(before);
    const checks = directory.tenantChecks;
    await new Promise((resolve) => setTimeout(resolve, SINGLE_TENANT_RETRY_MS + 200));
    expect(directory.tenantChecks).toBe(checks); // verified: no more retries
  }, 20_000);

  it('a tenant found missing once the database answers fails like startup: exit 1', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      directory.dbDown = true;
      const missing = randomUUID();
      const port = await start({ DEPLOYMENT_MODE: 'single_tenant', SINGLE_TENANT_ID: missing });
      directory.dbDown = false;
      expect((await get(port, '/probe/tenant', { host: 'spa.vn' })).status).toBe(503);
      expect(exit).toHaveBeenCalledWith(1);
      expect(parsed()).toContainEqual(
        expect.objectContaining({
          level: 'fatal',
          msg: LOG.startupFailed,
          err: expect.objectContaining({ code: 'SINGLE_TENANT_NOT_FOUND' }),
        }),
      );
      expect(lines.join('')).not.toContain(missing);
      // The background retry stopped.
      const checks = directory.tenantChecks;
      await new Promise((resolve) => setTimeout(resolve, SINGLE_TENANT_RETRY_MS + 200));
      expect(directory.tenantChecks).toBe(checks);
    } finally {
      exit.mockRestore();
    }
  }, 20_000);

  it('the configured tenant id is matched case-insensitively', async () => {
    const id = await createTenant();
    const port = await start({
      DEPLOYMENT_MODE: 'single_tenant',
      SINGLE_TENANT_ID: id.toUpperCase(),
    });
    const res = await get(port, '/probe/tenant', { host: 'spa.vn' });
    expect(JSON.parse(res.body)).toEqual({ tenantId: id });
  });

  it('refuses to start when the configured tenant does not exist', async () => {
    const config = loadApiConfig({
      ...env,
      DEPLOYMENT_MODE: 'single_tenant',
      SINGLE_TENANT_ID: randomUUID(),
    });
    app = await createApp(config, createLogger('silent'));
    await expect(app.init()).rejects.toBeInstanceOf(TenantConfigError);
  });

  it('main() reports it as a failed startup and exits 1, without the id', async () => {
    const missing = randomUUID();
    const out: string[] = [];
    const exit = vi.fn();
    const started = await main({
      env: { ...env, DEPLOYMENT_MODE: 'single_tenant', SINGLE_TENANT_ID: missing },
      port: 0,
      destination: { write: (l: string) => void out.push(l) },
      exit,
    });
    expect(started).toBeUndefined();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(out.map((l) => JSON.parse(l) as object)).toContainEqual(
      expect.objectContaining({
        level: 'fatal',
        msg: 'startup failed',
        err: expect.objectContaining({ errorType: 'TenantConfigError' }),
      }),
    );
    expect(out.join('')).not.toContain(missing);
  });
});
