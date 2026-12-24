// Customer-web brand info lookup (S23-03): asks the API with the page Host and caches briefly.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND_INFO_TTL_MS, getBrandInfo, resetBrandInfoCache } from '../lib/brand-info.server';

const VERSION = '0123456789abcdef0123';
const GOOD = { name: 'Đẹp Spa', brandColor: null, iconVersion: VERSION };
type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let server: Server;
let port = 0;
let handler: Handler;
let hosts: string[] = [];
const json = (body: unknown, status = 200): Handler => {
  return (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
};
const ENV = { api: process.env.API_INTERNAL_URL, platform: process.env.PLATFORM_HOST };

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
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  resetBrandInfoCache();
  hosts = [];
  handler = json(GOOD);
  process.env.API_INTERNAL_URL = `http://127.0.0.1:${port}`;
  process.env.PLATFORM_HOST = 'admin.spa.localhost';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
  for (const [key, value] of [
    ['API_INTERNAL_URL', ENV.api],
    ['PLATFORM_HOST', ENV.platform],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('getBrandInfo', () => {
  it('asks the api with the page host and caches the answer for 15 s', async () => {
    expect(await getBrandInfo('Dep.spa.localhost:3000')).toEqual(GOOD);
    expect(await getBrandInfo('Dep.spa.localhost:3000')).toEqual(GOOD);
    expect(hosts).toEqual(['dep.spa.localhost:3000']);
    vi.setSystemTime(Date.now() + BRAND_INFO_TTL_MS + 1000);
    await getBrandInfo('Dep.spa.localhost:3000');
    expect(hosts).toHaveLength(2);
  });

  it('is null for an invalid host, the platform host or a failed answer', async () => {
    expect(await getBrandInfo('a b')).toBeNull();
    expect(await getBrandInfo('admin.spa.localhost')).toBeNull();
    handler = json({}, 500);
    expect(await getBrandInfo('a.spa.localhost')).toBeNull();
  });
});
