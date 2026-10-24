// Platform/tenant host isolation over HTTP (S1-03i), on a real Nest server bound to an ephemeral
// loopback port. The routes are test-only controllers (no production platform endpoint exists
// yet); tenants come from a counting stub resolver, so "before any lookup" is observable. The
// routes read no tenant data and need no permission (platform authentication is S1-15+), so the
// definition-of-done §5 permission cases do not apply. Nothing contacts an external service.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import 'reflect-metadata';
import { Controller, Get, HttpCode, Module, Post, Req } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { problemSchema } from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import { type Env, loadApiConfig } from '../../src/platform/config/config.module.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { normalizeHost } from '../../src/platform/tenant/host.js';
import {
  PLATFORM_ROUTE_PREFIX,
  routedPath,
  surfaceOf,
  tenantIdOf,
} from '../../src/platform/tenant/tenant.js';

const TENANT = randomUUID();
const PLATFORM = 'admin.spa.localhost'; // PLATFORM_HOST's test default
const TENANTS = new Map([
  ['acme.spa.localhost', TENANT],
  ['spa-acme.vn', TENANT], // a custom domain, outside TENANT_ROOT_DOMAIN
]);

/** Every handler call (route, tenant) and every resolver call. */
const calls: { route: string; tenantId: string | undefined }[] = [];
let lookups = 0;
const handled = (route: string, req: Request) => {
  calls.push({ route, tenantId: tenantIdOf(req) });
  return { ok: true };
};

@Controller('platform')
class PlatformProbeController {
  @Get('probe')
  get(@Req() req: Request) {
    return handled('platform', req);
  }

  @Post('probe')
  @HttpCode(200)
  post(@Req() req: Request) {
    return handled('platform', req);
  }
}

@Controller('things')
class TenantProbeController {
  @Get()
  get(@Req() req: Request) {
    return handled('tenant', req);
  }

  @Post()
  @HttpCode(200)
  post(@Req() req: Request) {
    return handled('tenant', req);
  }
}

/** A tenant route whose path merely starts like the platform prefix. */
@Controller('platformish')
class LookalikeController {
  @Get()
  get(@Req() req: Request) {
    return handled('platformish', req);
  }
}

@Module({ controllers: [PlatformProbeController, TenantProbeController, LookalikeController] })
class HostProbeModule {}

const multiResolver = {
  resolve: async (req: IncomingMessage) => {
    lookups++;
    const host = normalizeHost(req.headers.host, req.headersDistinct.host ?? []) ?? '';
    const id = TENANTS.get(host);
    if (id === undefined) throw new AppException(404, 'TENANT_NOT_FOUND');
    return id;
  },
};
const singleResolver = {
  resolve: async () => {
    lookups++;
    return TENANT;
  },
};

let app: NestExpressApplication | undefined;
let port = 0;

afterEach(async () => {
  await app?.close();
  app = undefined;
  calls.length = 0;
  lookups = 0;
});

async function start({ single = false, env = {} as Env } = {}) {
  const tenancy = single ? { DEPLOYMENT_MODE: 'single_tenant', SINGLE_TENANT_ID: TENANT } : {};
  const config = loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: 'x', ...tenancy, ...env });
  app = await createApp(config, createLogger('silent'), [HostProbeModule], {
    tenantResolver: single ? singleResolver : multiResolver,
  });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
}

interface Reply {
  status: number;
  text: string;
}

/** A request with Host `host`; mutations are same-origin JSON unless `headers` override them. */
function send(
  method: 'GET' | 'POST',
  host: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const body = method === 'POST' ? '{}' : undefined;
  const all: Record<string, string> = {
    host: `${host}:${port}`,
    ...(body === undefined
      ? {}
      : {
          origin: `http://${host}:${port}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'content-length': String(body.length),
        }),
    ...headers,
  };
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: all }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A raw HTTP/1.1 request (repeated headers, absolute-form targets); the status line's code. */
function raw(lines: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`${lines.join('\r\n')}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => (data += chunk));
    socket.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1] ?? 0)));
    socket.on('error', reject);
  });
}

const codeOf = (reply: Reply) => problemSchema.parse(JSON.parse(reply.text)).code;
const METHODS = ['GET', 'POST'] as const;

describe('surfaceOf', () => {
  it.each([
    ['/platform', 'platform'],
    ['/platform/', 'platform'],
    ['/platform/tenants?x=1', 'platform'],
    ['/PLATFORM/Probe', 'platform'],
    ['/platform#x', undefined],
    ['/platform\\probe#x', undefined],
    ['/platform\\probe?#', undefined],
    ['/platform\\probe', undefined],
    ['/things?q=a\\b', undefined],
    ['/platform probe', undefined],
    ['/platform\tprobe', undefined],
    ['/platform\u00a0probe', undefined],
    ['/platformish', 'tenant'],
    ['/platform-x/y', 'tenant'],
    ['/things/platform', 'tenant'],
    ['/', 'tenant'],
    ['http://admin.spa.localhost/platform/probe', undefined],
    ['*', undefined],
    ['', undefined],
  ])('%s is %s', (url, surface) => {
    expect(surfaceOf(url)).toBe(surface);
  });
});

describe('routedPath: the pathname Express routes on (parseurl)', () => {
  // parseurl is Express' own dependency (not ours): loaded untyped, for this comparison only.
  const parseurl = createRequire(import.meta.url)('parseurl') as (req: { url: string }) => {
    pathname: string;
  };

  it.each([
    '/platform/probe',
    '/PLATFORM/Probe/?a=1&b=/platform',
    '/things?next=/platform/x',
    '/platform%2fprobe',
    '/%70latform/probe',
    '/a/../platform',
    '//platform/x',
    '/platform;x',
    '/platform?',
  ])('%s: identical to parseurl', (url) => {
    expect(routedPath(url)).toBe(parseurl({ url }).pathname.toLowerCase());
  });
});

describe('platform routes are declared in modules/platform only', () => {
  type Callable = (...args: never[]) => unknown;
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const paths = (value: unknown): string[] =>
    (Array.isArray(value) ? value : [value ?? '']).map(String);
  /** Every route path (controller path joined with each handler path) of a controller class. */
  const routes = (target: Callable): string[] => {
    const handlers = Object.getOwnPropertyNames(target.prototype)
      .map((name) => (target.prototype as Record<string, unknown>)[name])
      .filter(
        (h): h is Callable => typeof h === 'function' && Reflect.hasMetadata(PATH_METADATA, h),
      );
    return paths(Reflect.getMetadata(PATH_METADATA, target)).flatMap((base) =>
      handlers.flatMap((h) =>
        paths(Reflect.getMetadata(PATH_METADATA, h)).map((p) =>
          `/${base}/${p}`.replace(/\/+/g, '/').toLowerCase(),
        ),
      ),
    );
  };
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? files(join(dir, e.name))
        : e.name.endsWith('.ts')
          ? [join(dir, e.name)]
          : [],
    );

  it('every controller path matches its module', async () => {
    const found: { file: string; route: string }[] = [];
    for (const file of files(src).filter((f) => readFileSync(f, 'utf8').includes('@Controller('))) {
      const exports = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
      for (const value of Object.values(exports)) {
        if (typeof value !== 'function' || !Reflect.hasMetadata(PATH_METADATA, value)) continue;
        for (const route of routes(value as Callable))
          found.push({ file: relative(src, file), route });
      }
    }
    expect(found.length).toBeGreaterThan(0); // the scan sees controllers (the probes at least)
    for (const { file, route } of found) {
      const inPlatform = file.startsWith(['modules', 'platform', ''].join(sep));
      const platformRoute = surfaceOf(route) === 'platform';
      expect({ file, route, platformRoute }).toEqual({ file, route, platformRoute: inPlatform });
    }
    expect(surfaceOf(PLATFORM_ROUTE_PREFIX)).toBe('platform');
  });
});

describe.each([false, true])('host isolation (single_tenant: %s)', (single) => {
  it.each(METHODS)('%s: a platform route answers on PLATFORM_HOST, no lookup', async (method) => {
    await start({ single });
    const reply = await send(method, PLATFORM, '/platform/probe');
    expect(reply.status).toBe(200);
    expect(calls).toEqual([{ route: 'platform', tenantId: undefined }]);
    expect(lookups).toBe(0);
  });

  it.each(METHODS)('%s: a tenant route answers on a tenant host', async (method) => {
    await start({ single });
    for (const host of ['acme.spa.localhost', 'spa-acme.vn']) {
      expect((await send(method, host, '/things')).status).toBe(200);
    }
    expect(calls).toEqual([
      { route: 'tenant', tenantId: TENANT },
      { route: 'tenant', tenantId: TENANT },
    ]);
  });

  it.each(METHODS)('%s: a platform route is 404 on any other host', async (method) => {
    await start({ single });
    for (const host of ['acme.spa.localhost', 'spa-acme.vn', 'unknown.spa.localhost']) {
      for (const path of ['/platform/probe', '/PLATFORM/probe/', '/platform']) {
        const reply = await send(method, host, path);
        expect(reply.status).toBe(404);
        expect(codeOf(reply)).toBe('NOT_FOUND');
      }
    }
    expect(calls).toEqual([]);
    expect(lookups).toBe(0);
  });

  it.each(METHODS)('%s: a tenant route is 404 on PLATFORM_HOST', async (method) => {
    await start({ single });
    for (const path of ['/things', '/platformish', '/', '/nowhere']) {
      const reply = await send(method, PLATFORM, path);
      expect(reply.status).toBe(404);
      expect(codeOf(reply)).toBe('NOT_FOUND');
    }
    expect(calls).toEqual([]);
    expect(lookups).toBe(0);
  });

  it('answers 404, not 403, to a cross-site mutation on the wrong host', async () => {
    await start({ single });
    const crossSite = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' };
    expect((await send('POST', 'acme.spa.localhost', '/platform/probe', crossSite)).status).toBe(
      404,
    );
    expect((await send('POST', PLATFORM, '/things', crossSite)).status).toBe(404);
    expect(lookups).toBe(0);
  });

  it('keeps SameOriginGuard on platform mutations', async () => {
    await start({ single });
    const crossSite = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' };
    const reply = await send('POST', PLATFORM, '/platform/probe', crossSite);
    expect(reply.status).toBe(403);
    expect(codeOf(reply)).toBe('FORBIDDEN');
    expect(calls).toEqual([]);
  });

  it('keeps the probes tenant-free on every host', async () => {
    await start({ single });
    for (const host of [PLATFORM, 'acme.spa.localhost', 'unknown.spa.localhost']) {
      expect((await send('GET', host, '/healthz')).status).toBe(200);
    }
    expect(lookups).toBe(0);
  });
});

describe('the platform host comes from the one raw Host header', () => {
  it('ignores X-Forwarded-Host, even from a trusted proxy', async () => {
    await start({ env: { TRUST_PROXY: 'loopback' } });
    const forwarded = { 'x-forwarded-host': PLATFORM, forwarded: `host=${PLATFORM}` };
    expect((await send('GET', 'acme.spa.localhost', '/platform/probe', forwarded)).status).toBe(
      404,
    );
    expect(
      (await send('GET', PLATFORM, '/things', { 'x-forwarded-host': 'acme.spa.localhost' })).status,
    ).toBe(404);
    expect(calls).toEqual([]);
  });

  it('refuses a repeated, malformed or non-canonical-looking Host on platform routes', async () => {
    await start();
    const target = 'GET /platform/probe HTTP/1.1';
    expect(await raw([target, `Host: ${PLATFORM}`, `Host: ${PLATFORM}`])).toBe(404);
    expect(await raw([target, `Host: ${PLATFORM}`, 'Host: acme.spa.localhost'])).toBe(404);
    expect(await raw([target, `Host: ${PLATFORM}@acme.spa.localhost`])).toBe(404);
    expect(await raw([target, 'Host: admin.spa.localhost.evil'])).toBe(404);
    // Equivalent spellings of the same name are the platform host (normalizeHost).
    expect(await raw([target, 'Host: ADMIN.spa.localhost.'])).toBe(200);
    expect(calls).toHaveLength(1);
    expect(lookups).toBe(0);
  });

  it('refuses an absolute-form target on every host', async () => {
    await start();
    const absolute = `GET http://${PLATFORM}/platform/probe HTTP/1.1`;
    expect(await raw([absolute, `Host: ${PLATFORM}`])).toBe(404);
    expect(await raw([absolute, 'Host: acme.spa.localhost'])).toBe(404);
    expect(
      await raw(['GET http://acme.spa.localhost/things HTTP/1.1', 'Host: acme.spa.localhost']),
    ).toBe(404);
    expect(calls).toEqual([]);
    expect(lookups).toBe(0);
  });

  it.each(['/platform\\probe#x', '/platform\\probe?#', '/PLATFORM\\probe#x'])(
    'refuses %s on a tenant host before routing (Express would route it to /platform/probe)',
    async (target) => {
      await start();
      expect(await raw([`GET ${target} HTTP/1.1`, 'Host: acme.spa.localhost'])).toBe(404);
      expect(await raw([`GET ${target} HTTP/1.1`, `Host: ${PLATFORM}`])).toBe(404);
      expect(calls).toEqual([]);
      expect(lookups).toBe(0);
    },
  );

  it.each(['/things\\#x', '/things?#', '/x\\..\\things#x', '/healthz#x'])(
    'refuses %s on PLATFORM_HOST before routing',
    async (target) => {
      await start();
      expect(await raw([`GET ${target} HTTP/1.1`, `Host: ${PLATFORM}`])).toBe(404);
      expect(await raw([`GET ${target} HTTP/1.1`, 'Host: acme.spa.localhost'])).toBe(404);
      expect(calls).toEqual([]);
      expect(lookups).toBe(0);
    },
  );

  it('follows a configured PLATFORM_HOST, not the dev default', async () => {
    await start({ env: { PLATFORM_HOST: 'ops.spa.localhost' } });
    expect((await send('GET', 'ops.spa.localhost', '/platform/probe')).status).toBe(200);
    expect((await send('GET', PLATFORM, '/platform/probe')).status).toBe(404);
    expect(calls).toHaveLength(1);
  });
});
