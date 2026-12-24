// S23-02d: lib/brand/brand-info.server.ts against a local HTTP server standing in for the api.
// Date is faked (cache lifetimes); timers stay real, the hanging-server case waits the 1.5 s.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import {
  BRAND_INFO_FAILURE_TTL_MS,
  BRAND_INFO_MAX_HOSTS,
  BRAND_INFO_TTL_MS,
  brandHostOf,
  getBrandInfo,
  resetBrandInfoCache,
} from '../lib/brand/brand-info.server';

const VERSION = '0123456789abcdef0123';
const GOOD = { name: 'Đẹp Spa', brandColor: null, iconVersion: VERSION };

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let server: Server;
let port = 0;
let handler: Handler = () => undefined;
let hosts: string[] = [];
const json = (body: unknown, status = 200, type = 'application/json'): Handler => {
  return (_req, res) => {
    res.writeHead(status, { 'content-type': type });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
};

const ENV = { api: process.env.API_INTERNAL_URL, platform: process.env.PLATFORM_HOST };
let warn: MockInstance<typeof console.warn>;

beforeAll(async () => {
  server = createServer((req, res) => {
    hosts.push(String(req.headers.host));
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  resetBrandInfoCache();
  hosts = [];
  handler = json(GOOD);
  process.env.API_INTERNAL_URL = `http://127.0.0.1:${port}`;
  process.env.PLATFORM_HOST = 'admin.spa.localhost';
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
  warn.mockRestore();
  for (const [key, value] of [
    ['API_INTERNAL_URL', ENV.api],
    ['PLATFORM_HOST', ENV.platform],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('brandHostOf', () => {
  it('accepts a plain host[:port] in lower case and refuses the platform host in any form', () => {
    expect(brandHostOf('  Dep.SPA.localhost:3000 ', 'admin.spa.localhost')).toBe(
      'dep.spa.localhost:3000',
    );
    expect(brandHostOf('ADMIN.spa.localhost:81', 'Admin.Spa.Localhost')).toBeNull();
    expect(brandHostOf('admin.spa.localhost', 'admin.spa.localhost')).toBeNull();
    expect(brandHostOf('a b', undefined)).toBeNull();
    expect(brandHostOf('a/b', undefined)).toBeNull();
    expect(brandHostOf('', undefined)).toBeNull();
    expect(brandHostOf(undefined, undefined)).toBeNull();
    // No platform host configured: nothing is excluded.
    expect(brandHostOf('x.example', undefined)).toBe('x.example');
  });
});

describe('getBrandInfo', () => {
  it('asks the api with the page host (port included) in the Host header', async () => {
    expect(await getBrandInfo('Dep.spa.localhost:3000')).toEqual(GOOD);
    expect(hosts).toEqual(['dep.spa.localhost:3000']);
  });

  it.each([
    ['404', json({ message: 'x' }, 404)],
    ['429', json({ message: 'x' }, 429)],
    ['500', json({ message: 'x' }, 500)],
    ['bad JSON', json('{not json')],
    ['bad schema', json({ name: 5, brandColor: null, iconVersion: null })],
    ['a non-JSON content type', json(GOOD, 200, 'text/html')],
    ['a body over 8 KB', json({ ...GOOD, pad: 'x'.repeat(9000) })],
  ] as const)('is null, without throwing, for %s', async (_label, answer) => {
    handler = answer;
    await expect(getBrandInfo('a.spa.localhost')).resolves.toBeNull();
  });

  it('is null for a server that never answers, within the timeout', async () => {
    handler = () => undefined;
    const started = performance.now();
    await expect(getBrandInfo('hang.spa.localhost')).resolves.toBeNull();
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it('is null for a closed port', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const freePort = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    process.env.API_INTERNAL_URL = `http://127.0.0.1:${freePort}`;
    await expect(getBrandInfo('a.spa.localhost')).resolves.toBeNull();
  });

  it('makes no request for the platform host, a malformed host or a missing header', async () => {
    for (const host of ['admin.spa.localhost', 'ADMIN.SPA.LOCALHOST:3000', 'a b', 'a/b', null]) {
      expect(await getBrandInfo(host)).toBeNull();
    }
    expect(hosts).toEqual([]);
  });

  it('is null with one warning when API_INTERNAL_URL is unset or not http(s)', async () => {
    delete process.env.API_INTERNAL_URL;
    expect(await getBrandInfo('a.spa.localhost')).toBeNull();
    expect(await getBrandInfo('b.spa.localhost')).toBeNull();
    process.env.API_INTERNAL_URL = 'ftp://example.invalid';
    expect(await getBrandInfo('c.spa.localhost')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(hosts).toEqual([]);
  });

  it('caches an answer for 15 s and asks again after that', async () => {
    await getBrandInfo('a.spa.localhost');
    vi.setSystemTime(Date.now() + BRAND_INFO_TTL_MS - 1000);
    expect(await getBrandInfo('a.spa.localhost')).toEqual(GOOD);
    expect(hosts).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2000);
    await getBrandInfo('a.spa.localhost');
    expect(hosts).toHaveLength(2);
  });

  it('caches a failure for 5 s only', async () => {
    handler = json({}, 500);
    await getBrandInfo('a.spa.localhost');
    await getBrandInfo('a.spa.localhost');
    expect(hosts).toHaveLength(1);
    handler = json(GOOD);
    vi.setSystemTime(Date.now() + BRAND_INFO_FAILURE_TTL_MS + 1000);
    expect(await getBrandInfo('a.spa.localhost')).toEqual(GOOD);
    expect(hosts).toHaveLength(2);
  });

  it('shares one request between concurrent calls for a host', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => getBrandInfo('a.spa.localhost')),
    );
    expect(results.every((r) => r?.name === 'Đẹp Spa')).toBe(true);
    expect(hosts).toHaveLength(1);
  });

  it('keeps at most 500 hosts: the oldest is fetched again', async () => {
    handler = json(GOOD);
    for (let i = 0; i <= BRAND_INFO_MAX_HOSTS; i += 1) await getBrandInfo(`h${i}.spa.localhost`);
    expect(hosts).toHaveLength(BRAND_INFO_MAX_HOSTS + 1);
    await getBrandInfo('h0.spa.localhost');
    expect(hosts).toHaveLength(BRAND_INFO_MAX_HOSTS + 2);
    await getBrandInfo(`h${BRAND_INFO_MAX_HOSTS}.spa.localhost`);
    expect(hosts).toHaveLength(BRAND_INFO_MAX_HOSTS + 2);
  });
});
