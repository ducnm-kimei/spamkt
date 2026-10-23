// Global same-origin and JSON policy over HTTP (S1-02, #147), on a real Nest server bound to an
// ephemeral loopback port. The routes are a test-only controller WITHOUT any controller guard, so
// every refusal here comes from the global SameOriginGuard registered by createApp. Tenants come
// from a stub resolver (no directory lookup); the routes read no tenant data and need no
// permission (authentication starts in S1-07), so definition-of-done §5 permission cases do not
// apply. Nothing contacts an external service.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import 'reflect-metadata';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Module,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { PROBLEM_CONTENT_TYPE, problemSchema } from '@spamkt/shared';
import { createApp } from '../src/app.module.js';
import {
  type ApiConfig,
  type Env,
  loadApiConfig,
  type NodeEnv,
} from '../src/platform/config/config.module.js';
import { DbAccessError } from '../src/platform/db/index.js';
import { AppException } from '../src/platform/errors/problem.filter.js';
import {
  assertSameOriginJson,
  isSameOrigin,
  SameOriginExempt,
} from '../src/platform/security/same-origin.guard.js';
import { normalizeHost } from '../src/platform/tenant/host.js';
import { tenantIdOf } from '../src/platform/tenant/tenant.js';

const TENANT = randomUUID();
const OTHER_TENANT = randomUUID();
const TENANTS = new Map([
  ['acme.spa.localhost', TENANT],
  ['other.spa.localhost', OTHER_TENANT],
]);
/** Handler side effects: every call a handler received (method, tenant, body). */
const calls: { method: string; tenantId: string | undefined; body: unknown }[] = [];
const record = (req: Request, body: unknown) => {
  calls.push({ method: req.method, tenantId: tenantIdOf(req), body });
  return { ok: true };
};

@Controller('sot/items')
class ItemsController {
  @Get()
  list(@Req() req: Request) {
    return record(req, undefined);
  }

  @Post()
  @HttpCode(200)
  create(@Req() req: Request, @Body() body: unknown) {
    return record(req, body);
  }

  @Put()
  replace(@Req() req: Request, @Body() body: unknown) {
    return record(req, body);
  }

  @Patch()
  update(@Req() req: Request, @Body() body: unknown) {
    return record(req, body);
  }

  @Delete()
  remove(@Req() req: Request, @Body() body: unknown) {
    return record(req, body);
  }
}

@Controller('sot/exempt')
@SameOriginExempt()
class ExemptController {
  @Post()
  @HttpCode(200)
  create(@Req() req: Request, @Body() body: unknown) {
    return record(req, body);
  }
}

@Controller('sot/route-exempt')
class RouteExemptController {
  @Post('open')
  @HttpCode(200)
  @SameOriginExempt()
  open(@Req() req: Request, @Body() body: unknown) {
    return record(req, body);
  }

  @Post('closed')
  @HttpCode(200)
  closed(@Req() req: Request, @Body() body: unknown) {
    return record(req, body);
  }
}

@Module({ controllers: [ItemsController, ExemptController, RouteExemptController] })
class SameOriginProbeModule {}

/** 'fail': every lookup fails like the directory's database (503 with Retry-After). */
let lookup: 'ok' | 'fail' = 'ok';
const multiResolver = {
  resolve: async (req: IncomingMessage) => {
    if (lookup === 'fail') throw new DbAccessError('HOST_LOOKUP_FAILED');
    const host = req.headers.host ?? '';
    const id = TENANTS.get(normalizeHost(host, [host]) ?? '');
    if (id === undefined) throw new AppException(404, 'TENANT_NOT_FOUND');
    return id;
  },
};
/** single_tenant: the configured tenant whatever the Host. */
const singleResolver = { resolve: async () => TENANT };

let app: NestExpressApplication | undefined;
let port = 0;
const at = (name: string) => `${name}:${port}`;

afterEach(async () => {
  await app?.close();
  app = undefined;
  calls.length = 0;
  lookup = 'ok';
});

function configOf(nodeEnv: NodeEnv, single: boolean, env: Env): ApiConfig {
  const tenancy = single ? { DEPLOYMENT_MODE: 'single_tenant', SINGLE_TENANT_ID: TENANT } : {};
  return {
    ...loadApiConfig({
      NODE_ENV: nodeEnv === 'production' ? 'test' : nodeEnv,
      DB_PASSWORD: 'x',
      ...tenancy,
      ...env,
    }),
    nodeEnv,
  };
}

async function start({ nodeEnv = 'test' as NodeEnv, single = false, env = {} as Env } = {}) {
  app = await createApp(
    configOf(nodeEnv, single, env),
    createLogger('silent'),
    [SameOriginProbeModule],
    {
      tenantResolver: single ? singleResolver : multiResolver,
    },
  );
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
  return at('acme.spa.localhost');
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

/** A raw request with Host `host`: same-origin JSON by default; `undefined` removes a header. */
function send(
  method: string,
  host: string,
  path: string,
  body: string | null = '{"name":"x"}',
  headers: Record<string, string | undefined> = {},
): Promise<Reply> {
  const all: Record<string, string> = {
    host,
    'content-type': 'application/json',
    origin: `http://${host}`,
    'sec-fetch-site': 'same-origin',
  };
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) delete all[name];
    else all[name] = value;
  }
  // null: no body at all (no Content-Length, no Transfer-Encoding).
  const payload = method === 'GET' || method === 'HEAD' || body === null ? undefined : body;
  // Node sends no length for a DELETE body by default: declare it.
  if (payload !== undefined) all['content-length'] = String(Buffer.byteLength(payload));
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: all }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (data += chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: data }),
      );
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** The problem code of `reply`, checked against the shared contract. */
function codeOf(reply: Reply, status: number): string {
  expect(reply.status).toBe(status);
  expect(String(reply.headers['content-type']).split(';')[0]).toBe(PROBLEM_CONTENT_TYPE);
  return problemSchema.parse(JSON.parse(reply.text)).code;
}

const UNSAFE = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
const BODY = '{"name":"x"}';
const ITEMS = '/sot/items';

describe('global policy on a route without controller guards', () => {
  it.each(UNSAFE)('%s: same-origin JSON reaches the handler with its tenant', async (method) => {
    const host = await start();
    const reply = await send(method, host, ITEMS);
    expect(reply.status).toBe(200);
    expect(calls).toEqual([{ method, tenantId: TENANT, body: { name: 'x' } }]);
  });

  it.each(UNSAFE)('%s from another origin: 403 FORBIDDEN, no handler', async (method) => {
    const host = await start();
    for (const origin of ['http://evil.example', `http://${at('other.spa.localhost')}`]) {
      expect(codeOf(await send(method, host, ITEMS, BODY, { origin }), 403)).toBe('FORBIDDEN');
    }
    expect(calls).toEqual([]);
  });

  it.each(UNSAFE)('%s declaring text/plain: 415 UNSUPPORTED_MEDIA_TYPE, no handler', async (m) => {
    const host = await start();
    const reply = await send(m, host, ITEMS, '{"name":"x"}', { 'content-type': 'text/plain' });
    expect(codeOf(reply, 415)).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(calls).toEqual([]);
  });

  it.each([
    ['no Origin', { origin: undefined }],
    ['no Origin, Sec-Fetch-Site cross-site', { origin: undefined, 'sec-fetch-site': 'cross-site' }],
    ['no Origin nor Sec-Fetch-Site', { origin: undefined, 'sec-fetch-site': undefined }],
    ['Origin null', { origin: 'null' }],
    ['a non-http Origin', { origin: 'file:///tmp/x' }],
    ['a malformed Origin', { origin: 'http://' }],
    ['matching Origin, Sec-Fetch-Site cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['matching Origin, Sec-Fetch-Site same-site', { 'sec-fetch-site': 'same-site' }],
    ['matching Origin, Sec-Fetch-Site none', { 'sec-fetch-site': 'none' }],
    ['another port', { origin: 'http://acme.spa.localhost:1' }],
  ] as const)('rejects %s with 403 before the handler', async (_name, headers) => {
    const host = await start();
    expect(codeOf(await send('POST', host, ITEMS, BODY, headers), 403)).toBe('FORBIDDEN');
    expect(calls).toEqual([]);
  });

  it('answers 403 before 415 (cross-origin text/plain)', async () => {
    const host = await start();
    const headers = { origin: 'http://evil.example', 'content-type': 'text/plain' };
    expect(codeOf(await send('POST', host, ITEMS, 'x', headers), 403)).toBe('FORBIDDEN');
  });

  it('rejects an Origin whose scheme is not the one the request used', async () => {
    const host = await start();
    for (const site of ['same-origin', undefined]) {
      const headers = { origin: `https://${host}`, 'sec-fetch-site': site };
      expect(codeOf(await send('POST', host, ITEMS, BODY, headers), 403)).toBe('FORBIDDEN');
    }
    expect(calls).toEqual([]);
  });

  it('compares host names as tenant resolution does (case, trailing dot); default port elided', async () => {
    await start();
    for (const [host, origin] of [
      [at('ACME.spa.localhost.'), `http://${at('acme.spa.localhost')}`],
      [at('acme.spa.localhost'), `http://${at('Acme.Spa.Localhost.')}`],
    ] as const) {
      expect((await send('POST', host, ITEMS, BODY, { origin })).status).toBe(200);
    }
    // Host without a port and Origin with the scheme's default one name the same origin.
    const req = {
      protocol: 'http',
      headersDistinct: { host: ['acme.spa.localhost'], origin: ['http://acme.spa.localhost:80'] },
    };
    expect(isSameOrigin(req)).toBe(true);
    expect(isSameOrigin({ ...req, protocol: 'https' })).toBe(false);
  });

  it('accepts a same-origin request without Sec-Fetch-Site (older browsers)', async () => {
    const host = await start();
    const reply = await send('POST', host, ITEMS, BODY, { 'sec-fetch-site': undefined });
    expect(reply.status).toBe(200);
  });

  it.each([
    ['application/json; charset=utf-8', 200],
    ['Application/JSON', 200],
    ['application/x-www-form-urlencoded', 415],
    ['application/jsonx', 415],
    [undefined, 415],
  ] as const)('content type %s: %i', async (type, status) => {
    const host = await start();
    const reply = await send('POST', host, ITEMS, '{"name":"x"}', { 'content-type': type });
    expect(reply.status).toBe(status);
    expect(calls.length).toBe(status === 200 ? 1 : 0);
  });

  it('lets an empty JSON request (Content-Length 0) through to endpoint validation', async () => {
    const host = await start();
    expect((await send('POST', host, ITEMS, '')).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it('rejects a repeated Host or Origin with 403', async () => {
    const host = await start();
    const body = '{"name":"x"}';
    for (const extra of [`Host: ${at('other.spa.localhost')}`, `Origin: http://${host}`]) {
      const socket = connect(port, '127.0.0.1');
      await once(socket, 'connect');
      socket.end(
        [
          `POST ${ITEMS} HTTP/1.1`,
          `Host: ${host}`,
          `Origin: http://${host}`,
          extra,
          'Content-Type: application/json',
          `Content-Length: ${Buffer.byteLength(body)}`,
          'Connection: close',
          '',
          body,
        ].join('\r\n'),
      );
      let text = '';
      for await (const chunk of socket) text += String(chunk);
      expect(text.split('\r\n', 1)[0]).toBe('HTTP/1.1 403 Forbidden');
    }
    expect(calls).toEqual([]);
  });

  it.each(['GET', 'HEAD'] as const)('%s is never refused for origin or media type', async (m) => {
    const host = await start();
    const headers = { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' };
    const reply = await send(m, host, ITEMS, BODY, {
      ...headers,
      'content-type': 'text/plain',
    });
    expect(reply.status).toBe(200);
  });

  it('OPTIONS gets no CSRF or JSON refusal', async () => {
    const host = await start();
    const reply = await send('OPTIONS', host, ITEMS, BODY, { origin: 'http://evil.example' });
    expect([403, 415]).not.toContain(reply.status);
  });

  it.each(['development', 'production'] as const)('applies in NODE_ENV=%s too', async (nodeEnv) => {
    const host = await start({ nodeEnv });
    const reply = await send('POST', host, ITEMS, BODY, { origin: 'http://evil.example' });
    expect(codeOf(reply, 403)).toBe('FORBIDDEN');
    expect(calls).toEqual([]);
  });
});

describe('single_tenant (Host never read for the tenant)', () => {
  it.each(UNSAFE)('%s: same policy, against the request Host', async (method) => {
    const host = await start({ single: true });
    expect((await send(method, host, ITEMS)).status).toBe(200);
    const cross = await send(method, host, ITEMS, BODY, { origin: 'http://evil.example' });
    expect(codeOf(cross, 403)).toBe('FORBIDDEN');
    const plain = await send(method, host, ITEMS, 'x', { 'content-type': 'text/plain' });
    expect(codeOf(plain, 415)).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(calls).toEqual([{ method, tenantId: TENANT, body: { name: 'x' } }]);
  });
});

describe('ordering with tenant resolution and the body parser', () => {
  it('an unknown Host is the tenant 404, even cross-origin', async () => {
    await start();
    const host = at('attacker.example.net');
    const reply = await send('POST', host, ITEMS, BODY, { origin: 'http://evil.example' });
    expect(codeOf(reply, 404)).toBe('TENANT_NOT_FOUND');
    expect(calls).toEqual([]);
  });

  it('a failed tenant lookup is the 503 with Retry-After, even cross-origin', async () => {
    const host = await start();
    lookup = 'fail';
    const reply = await send('POST', host, ITEMS, BODY, { origin: 'http://evil.example' });
    expect(codeOf(reply, 503)).toBe('SERVICE_UNAVAILABLE');
    expect(Number(reply.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(calls).toEqual([]);
  });

  it('malformed JSON is the parser 400, whatever the origin', async () => {
    const host = await start();
    const reply = await send('POST', host, ITEMS, '{"name":', { origin: 'http://evil.example' });
    expect(codeOf(reply, 400)).toBe('BAD_REQUEST');
    expect(calls).toEqual([]);
  });
});

describe('requests without a body', () => {
  it.each(UNSAFE)('%s without a body needs no media type, but same origin', async (method) => {
    const host = await start();
    for (const type of [undefined, 'text/plain']) {
      const reply = await send(method, host, ITEMS, null, { 'content-type': type });
      expect(reply.status).toBe(200);
    }
    const cross = await send(method, host, ITEMS, null, {
      origin: 'http://evil.example',
      'content-type': undefined,
    });
    expect(codeOf(cross, 403)).toBe('FORBIDDEN');
    expect(calls.map((c) => c.method)).toEqual([method, method]);
  });

  it('a chunked body (Transfer-Encoding, no Content-Length) still needs JSON', async () => {
    const host = await start();
    const reply = await new Promise<number>((resolve, reject) => {
      const headers = { host, origin: `http://${host}`, 'content-type': 'text/plain' };
      const req = httpRequest(
        { host: '127.0.0.1', port, path: ITEMS, method: 'POST', headers },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.write('x');
      req.end();
    });
    expect(reply).toBe(415);
    expect(calls).toEqual([]);
  });
});

describe('TRUST_PROXY (TLS terminated by a reverse proxy)', () => {
  const https = (host: string) => ({ origin: `https://${host}`, 'x-forwarded-proto': 'https' });

  it('trusted proxy: X-Forwarded-Proto https matches an https Origin', async () => {
    const host = await start({ env: { TRUST_PROXY: 'loopback' } });
    expect((await send('POST', host, ITEMS, BODY, https(host))).status).toBe(200);
    // ...and the http Origin no longer matches the forwarded scheme.
    const http = await send('POST', host, ITEMS, BODY, { 'x-forwarded-proto': 'https' });
    expect(codeOf(http, 403)).toBe('FORBIDDEN');
  });

  it('a peer outside TRUST_PROXY cannot set the scheme', async () => {
    const host = await start({ env: { TRUST_PROXY: '10.0.0.1' } });
    expect(codeOf(await send('POST', host, ITEMS, BODY, https(host)), 403)).toBe('FORBIDDEN');
  });

  it('unset: a spoofed X-Forwarded-Proto is ignored', async () => {
    const host = await start();
    expect(codeOf(await send('POST', host, ITEMS, BODY, https(host)), 403)).toBe('FORBIDDEN');
    const plain = await send('POST', host, ITEMS, BODY, { 'x-forwarded-proto': 'https' });
    expect(plain.status).toBe(200);
  });
});

describe('single_tenant opened by IP, localhost or a one-label name', () => {
  it.each([
    ['192.168.1.10', 'http://192.168.1.10'],
    ['localhost:8080', 'http://localhost:8080'],
    ['LOCALHOST:8080', 'http://localhost:8080'],
    ['spa:8080', 'http://spa:8080'],
    ['[::1]:8080', 'http://[::1]:8080'],
    ['192.168.1.10:80', 'http://192.168.1.10'],
  ])('Host %s with Origin %s is same-origin', async (host, origin) => {
    await start({ single: true });
    expect((await send('POST', host, ITEMS, BODY, { origin })).status).toBe(200);
  });

  it.each([
    ['192.168.1.10', 'http://192.168.1.11'],
    ['localhost:8080', 'http://localhost:8081'],
    ['localhost:8080', 'https://localhost:8080'],
    ['localhost:8080', 'http://127.0.0.1:8080'],
    ['localhost:8080', 'http://localhost:8080/path'],
    ['localhost:8080', 'http://user@localhost:8080'],
  ])('Host %s with Origin %s is refused', async (host, origin) => {
    await start({ single: true });
    expect(codeOf(await send('POST', host, ITEMS, BODY, { origin }), 403)).toBe('FORBIDDEN');
    expect(calls).toEqual([]);
  });
});

describe('explicit exemptions', () => {
  it('no production route is exempt beyond the allowlist', () => {
    const ALLOWED: string[] = []; // paths under apps/api/src; add one only with a review
    const src = fileURLToPath(new URL('../src', import.meta.url));
    const users = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => /^\s*@SameOriginExempt\(/m.test(readFileSync(join(src, file), 'utf8')))
      .map((file) => file.split(sep).join('/'));
    expect(users).toEqual(ALLOWED);
  });

  it('@SameOriginExempt() on a controller or route skips the policy, nothing else', async () => {
    const host = await start();
    const headers = { origin: 'http://evil.example', 'content-type': 'text/plain' };
    expect((await send('POST', host, '/sot/exempt', 'x', headers)).status).toBe(200);
    expect((await send('POST', host, '/sot/route-exempt/open', 'x', headers)).status).toBe(200);
    const closed = await send('POST', host, '/sot/route-exempt/closed', 'x', headers);
    expect(codeOf(closed, 403)).toBe('FORBIDDEN');
    expect(calls.map((c) => c.tenantId)).toEqual([TENANT, TENANT]);
    // The exemption is no tenant bypass: an exempt route still needs a known Host.
    const unknown = await send('POST', at('nobody.example'), '/sot/exempt', 'x', headers);
    expect(codeOf(unknown, 404)).toBe('TENANT_NOT_FOUND');
  });

  it('probes answer GET/HEAD without Origin or tenant, in their accepted spellings', async () => {
    await start();
    for (const path of ['/healthz', '/HEALTHZ', '/healthz/']) {
      for (const method of ['GET', 'HEAD']) {
        const reply = await send(method, at('nobody.example'), path, BODY, {
          origin: undefined,
          'sec-fetch-site': undefined,
          'content-type': undefined,
        });
        expect(reply.status).toBe(200);
      }
    }
  });

  it('a POST to a probe path is not tenant-free (404 TENANT_NOT_FOUND on an unknown Host)', async () => {
    await start();
    const reply = await send('POST', at('nobody.example'), '/healthz');
    expect(codeOf(reply, 404)).toBe('TENANT_NOT_FOUND');
  });
});

describe('assertSameOriginJson', () => {
  const req = (headers: Record<string, string[]>) => ({
    protocol: 'http',
    headersDistinct: headers,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.join(', ')])),
  });

  /** The code of the AppException `assertSameOriginJson` throws, or undefined. */
  const thrown = (headers: Record<string, string[]>) => {
    try {
      assertSameOriginJson(req(headers));
      return undefined;
    } catch (error) {
      return error instanceof AppException ? [error.getStatus(), error.code] : error;
    }
  };

  it('throws 403 then 415, in that order', () => {
    const host = ['acme.spa.localhost'];
    const ok = { host, origin: ['http://acme.spa.localhost'], 'content-length': ['2'] };
    expect(thrown({ ...ok, 'content-type': ['application/json'] })).toBeUndefined();
    expect(thrown({ ...ok, 'content-type': ['text/plain'] })).toEqual([
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    ]);
    expect(thrown({ host, 'content-type': ['text/plain'] })).toEqual([403, 'FORBIDDEN']);
    // No body (no length, or 0): no media type needed.
    expect(thrown({ ...ok, 'content-length': ['0'], 'content-type': ['text/plain'] })).toBe(
      undefined,
    );
  });
});
