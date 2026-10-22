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
import { createLogger } from '@spamkt/logger';
import { createApp, main } from '../../src/app.module.js';
import { tenants } from '../../src/db/schema/index.js';
import { type Env, loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, openDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  DEBUG_TENANT_HEADER,
  TenantConfigError,
  tenantIdOf,
} from '../../src/platform/tenant/tenant.js';

/** Registered hostnames of the simulated directory; anything else reaches the real function. */
const directory = vi.hoisted(() => ({
  hosts: new Map<string, string>(),
  fail: false,
  calls: [] as string[],
}));
vi.mock('../../src/platform/db/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/platform/db/index.js')>();
  return {
    ...real,
    lookupTenantByHost: async (host: string) => {
      directory.calls.push(host);
      if (directory.fail) throw new real.DbAccessError('HOST_LOOKUP_FAILED');
      return directory.hosts.get(host) ?? real.lookupTenantByHost(host);
    },
  };
});

const SECRET = 'sentinel-Secret-4c1d';
const env: Env = {
  NODE_ENV: 'test',
  DB_PASSWORD: process.env.DB_PASSWORD ?? SECRET,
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

/** One GET with an explicit Host (fetch cannot set it) on its own connection. */
function get(port: number, path: string, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    })
      .on('error', reject)
      .end();
  });
}

/** A raw HTTP/1.1 request (repeated headers); resolves with the status code. */
function rawStatus(port: number, head: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () =>
      socket.end(`${head}\r\nConnection: close\r\n\r\n`),
    );
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (c: string) => (text += c));
    socket.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0)));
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
async function start(over: Env = {}): Promise<number> {
  lines = [];
  const config = loadApiConfig({ ...env, ...over });
  const logger = createLogger('debug', { write: (l: string) => void lines.push(l) });
  app = await createApp(config, logger, [TenantProbeModule]);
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

  it('the probes are tenant-free: an unknown Host never fails them', async () => {
    const port = await start();
    directory.fail = true;
    for (const host of ['nobody.spa.localhost', '127.0.0.1']) {
      expect((await get(port, '/healthz', { host })).status).toBe(200);
      expect((await get(port, '/readyz?x=1', { host })).status).not.toBe(404);
    }
    expect(directory.calls).not.toContain('nobody.spa.localhost');
  });

  it('X-Debug-Tenant-Id on /readyz only in development, only when resolved', async () => {
    let port = await start();
    let res = await get(port, '/readyz', { host: 'a.spa.localhost' });
    expect(res.headers[DEBUG_TENANT_HEADER.toLowerCase()]).toBeUndefined();
    await app?.close();
    port = await start({ NODE_ENV: 'development' });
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

describe('single_tenant: always SINGLE_TENANT_ID', () => {
  it('ignores Host for the tenant but still refuses a malformed one; never looks up', async () => {
    const id = await createTenant();
    const port = await start({ DEPLOYMENT_MODE: 'single_tenant', SINGLE_TENANT_ID: id });
    for (const host of ['a.spa.localhost', 'anything.example.vn', 'B.VN:443']) {
      const res = await get(port, '/probe/tenant', { host });
      expect(JSON.parse(res.body), host).toEqual({ tenantId: id });
    }
    for (const host of ['127.0.0.1', 'localhost', 'x.vn/y']) {
      expect(problemOf(await get(port, '/probe/tenant', { host })), host).toEqual(NOT_FOUND);
    }
    expect(directory.calls).toEqual([]);
  });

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
