// Tenant-optional brand routes (S23-02b): GET/HEAD /brand/info and /brand/icon/<name> reach the
// controller with or without a tenant; every other route keeps the tenant rules. No database: the
// resolver is a counting stub and the requests are plain objects. Nothing contacts a service.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { API_ERROR_CODES } from '@spamkt/shared';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { DbAccessError } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import {
  isPublicBrandRoute,
  type TenantResolver,
  TenantMiddleware,
  tenantIdOf,
} from '../../src/platform/tenant/tenant.js';

const TENANT = randomUUID();
const PLATFORM = 'admin.spa.localhost'; // PLATFORM_HOST's test default
const KNOWN = 'acme.spa.localhost';
const config = loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: 'x' });

type Req = IncomingMessage & { originalUrl?: string };
function fakeReq(
  method: string,
  url: string,
  hosts: readonly string[] | undefined,
  extra: Record<string, string> = {},
): Req {
  return {
    method,
    url,
    headers: { ...(hosts?.[0] === undefined ? {} : { host: hosts[0] }), ...extra },
    headersDistinct: hosts === undefined ? {} : { host: [...hosts] },
  } as unknown as Req;
}

/** Resolves KNOWN to TENANT, throws TENANT_NOT_FOUND for any other host. */
function stubResolver(behaviour?: () => Promise<string>): TenantResolver & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    resolve(req) {
      calls.push(String(req.headers.host));
      if (behaviour !== undefined) return behaviour();
      if (req.headers.host === KNOWN) return Promise.resolve(TENANT);
      return Promise.reject(new AppException(404, API_ERROR_CODES.TENANT_NOT_FOUND));
    },
  };
}

/** Runs the middleware and returns what next() received (exactly one call). */
async function run(
  resolver: TenantResolver,
  req: Req,
): Promise<{ args: unknown[]; calls: number }> {
  const next = vi.fn();
  new TenantMiddleware(resolver, config).use(req, {} as ServerResponse, next);
  await vi.waitFor(() => expect(next).toHaveBeenCalled());
  await new Promise((r) => setImmediate(r));
  return { args: next.mock.calls[0] ?? [], calls: next.mock.calls.length };
}

describe('isPublicBrandRoute', () => {
  it.each([
    ['GET', '/brand/info'],
    ['GET', '/brand/info/'],
    ['HEAD', '/brand/icon/icon-192'],
    ['GET', '/BRAND/Icon/X?v=1'],
  ])('%s %s is a brand route', (method, url) => {
    expect(isPublicBrandRoute(fakeReq(method, url, [KNOWN]))).toBe(true);
  });

  it('prefers originalUrl over url', () => {
    const req = fakeReq('GET', '/info', [KNOWN]);
    req.originalUrl = '/brand/info';
    expect(isPublicBrandRoute(req)).toBe(true);
  });

  it.each([
    ['POST', '/brand/info'],
    ['PUT', '/brand/icon/x'],
    ['GET', '/brand/icon/'],
    ['GET', '/brand/icon/a/b'],
    ['GET', '/brand/info/x'],
    ['GET', '/brand'],
    ['GET', '/brands/info'],
    ['GET', '/portal/brand/info'],
    ['GET', '/brand/info#x'],
    ['GET', '/brand\\info'],
    ['GET', 'brand/info'],
  ])('%s %s is not a brand route', (method, url) => {
    expect(isPublicBrandRoute(fakeReq(method, url, [KNOWN]))).toBe(false);
  });
});

describe('TenantMiddleware on brand routes', () => {
  it('known host: resolves the tenant and calls next() with no argument', async () => {
    const resolver = stubResolver();
    const req = fakeReq('GET', '/brand/info', [KNOWN]);
    const out = await run(resolver, req);
    expect(resolver.calls).toHaveLength(1);
    expect(tenantIdOf(req)).toBe(TENANT);
    expect(out).toEqual({ args: [], calls: 1 });
  });

  it('unknown host (TENANT_NOT_FOUND): no tenant, next() with no argument', async () => {
    const resolver = stubResolver();
    const req = fakeReq('GET', '/brand/icon/icon-192', ['nobody.example.com']);
    const out = await run(resolver, req);
    expect(resolver.calls).toHaveLength(1);
    expect(tenantIdOf(req)).toBeUndefined();
    expect(out).toEqual({ args: [], calls: 1 });
  });

  const noLookup: [string, readonly string[] | undefined][] = [
    ['a space', ['a b']],
    ['a repeated Host', [KNOWN, KNOWN]],
    ['an IPv4 address', ['127.0.0.1']],
    ['userinfo', ['a@b']],
    ['no Host', undefined],
    ['PLATFORM_HOST', [PLATFORM]],
  ];
  it.each(noLookup)('%s: the resolver is not asked, no tenant, next()', async (_name, hosts) => {
    const resolver = stubResolver();
    const req = fakeReq('GET', '/brand/info', hosts);
    const out = await run(resolver, req);
    expect(resolver.calls).toHaveLength(0);
    expect(tenantIdOf(req)).toBeUndefined();
    expect(out).toEqual({ args: [], calls: 1 });
  });

  const failures: [string, () => unknown][] = [
    ['a 503', () => new AppException(503, 'TENANT_UNAVAILABLE')],
    ['a database error', () => new DbAccessError('HOST_LOOKUP_FAILED')],
    ['a 404 with another code', () => new AppException(404, API_ERROR_CODES.NOT_FOUND)],
    ['a plain error', () => new Error('boom')],
  ];
  it.each(failures)('%s is not swallowed', async (_name, make) => {
    const error = make();
    const resolver = stubResolver(() => Promise.reject(error));
    const req = fakeReq('HEAD', '/brand/info', [KNOWN]);
    const out = await run(resolver, req);
    expect(out).toEqual({ args: [error], calls: 1 });
    expect(tenantIdOf(req)).toBeUndefined();
  });

  it('X-Forwarded-Host and Forwarded never choose a tenant', async () => {
    const resolver = stubResolver();
    const req = fakeReq('GET', '/brand/info', ['nobody.example.com'], {
      'x-forwarded-host': KNOWN,
      forwarded: `host=${KNOWN}`,
    });
    const out = await run(resolver, req);
    expect(resolver.calls).toEqual(['nobody.example.com']);
    expect(tenantIdOf(req)).toBeUndefined();
    expect(out).toEqual({ args: [], calls: 1 });
  });

  it('forwarded headers are ignored when the Host is malformed too', async () => {
    const resolver = stubResolver();
    const req = fakeReq('GET', '/brand/info', ['a b'], { 'x-forwarded-host': KNOWN });
    const out = await run(resolver, req);
    expect(resolver.calls).toHaveLength(0);
    expect(tenantIdOf(req)).toBeUndefined();
    expect(out).toEqual({ args: [], calls: 1 });
  });

  it('single_tenant: a malformed Host gives no tenant (default brand)', async () => {
    const tenancy = loadApiConfig({
      NODE_ENV: 'test',
      DB_PASSWORD: 'x',
      DEPLOYMENT_MODE: 'single_tenant',
      SINGLE_TENANT_ID: TENANT,
    });
    // The single_tenant resolver answers the configured tenant for any Host it is asked about.
    const resolver = stubResolver(() => Promise.resolve(TENANT));
    const next = vi.fn();
    const req = fakeReq('GET', '/brand/info', ['a b']);
    new TenantMiddleware(resolver, tenancy).use(req, {} as ServerResponse, next);
    await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
    expect(next).toHaveBeenCalledWith();
    expect(resolver.calls).toHaveLength(0);
    expect(tenantIdOf(req)).toBeUndefined();
  });
});

describe('every other route keeps the tenant rules', () => {
  const expectError = (args: unknown[], status: number, code: string) => {
    const [error] = args;
    expect(error).toBeInstanceOf(AppException);
    expect((error as AppException).getStatus()).toBe(status);
    expect((error as AppException).code).toBe(code);
  };

  it('/things on an unknown host is 404 TENANT_NOT_FOUND', async () => {
    const out = await run(stubResolver(), fakeReq('GET', '/things', ['nobody.example.com']));
    expectError(out.args, 404, API_ERROR_CODES.TENANT_NOT_FOUND);
  });

  it('/things on PLATFORM_HOST is 404 NOT_FOUND, without a lookup', async () => {
    const resolver = stubResolver();
    const out = await run(resolver, fakeReq('GET', '/things', [PLATFORM]));
    expectError(out.args, 404, API_ERROR_CODES.NOT_FOUND);
    expect(resolver.calls).toHaveLength(0);
  });

  it('POST /brand/info on PLATFORM_HOST is 404 NOT_FOUND', async () => {
    const resolver = stubResolver();
    const out = await run(resolver, fakeReq('POST', '/brand/info', [PLATFORM]));
    expectError(out.args, 404, API_ERROR_CODES.NOT_FOUND);
    expect(resolver.calls).toHaveLength(0);
  });

  it('POST /brand/info on an unknown host is 404 TENANT_NOT_FOUND', async () => {
    const out = await run(stubResolver(), fakeReq('POST', '/brand/info', ['nobody.example.com']));
    expectError(out.args, 404, API_ERROR_CODES.TENANT_NOT_FOUND);
  });

  it('/brand/info/extra on an unknown host is 404 TENANT_NOT_FOUND', async () => {
    const out = await run(
      stubResolver(),
      fakeReq('GET', '/brand/info/extra', ['nobody.example.com']),
    );
    expectError(out.args, 404, API_ERROR_CODES.TENANT_NOT_FOUND);
  });

  it('/platform/x on a tenant host is 404 NOT_FOUND', async () => {
    const resolver = stubResolver();
    const out = await run(resolver, fakeReq('GET', '/platform/x', [KNOWN]));
    expectError(out.args, 404, API_ERROR_CODES.NOT_FOUND);
    expect(resolver.calls).toHaveLength(0);
  });

  it('/things on a known host still resolves the tenant', async () => {
    const req = fakeReq('GET', '/things', [KNOWN]);
    const out = await run(stubResolver(), req);
    expect(out).toEqual({ args: [], calls: 1 });
    expect(tenantIdOf(req)).toBe(TENANT);
  });
});
