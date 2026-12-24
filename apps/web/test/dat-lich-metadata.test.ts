// S23-03a: the public booking page title carries the spa name from GET /brand/info by Host. Only
// next/headers is mocked; the brand info comes from a local HTTP server like brand-routes.test.ts.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateMetadata } from '../app/dat-lich/[token]/page';
import { resetBrandInfoCache } from '../lib/brand/brand-info.server';
import messages from '../messages/vi.json';

const state = vi.hoisted(() => ({ host: null as string | null }));
vi.mock('next/headers', () => ({
  headers: async () => {
    const h = new Headers();
    if (state.host !== null) h.set('host', state.host);
    return h;
  },
}));

type Info = { name: string | null; brandColor: string | null; iconVersion: string | null };
const NONE: Info = { name: null, brandColor: null, iconVersion: null };
let answers: Record<string, Info> = {};
let apiDown = false;
let server: Server;
let port = 0;
const ENV = { api: process.env.API_INTERNAL_URL, platform: process.env.PLATFORM_HOST };
const BASE = messages.publicBooking.title;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (apiDown) {
      res.writeHead(503);
      res.end();
      return;
    }
    const info = answers[String(req.headers.host)] ?? NONE;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(info));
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
  apiDown = false;
  process.env.API_INTERNAL_URL = `http://127.0.0.1:${port}`;
  process.env.PLATFORM_HOST = 'admin.spa.localhost';
  answers = {
    'a.spa.localhost': { name: 'Đẹp Spa', brandColor: null, iconVersion: null },
    'b.spa.localhost': { name: 'Lá Spa Quận Một Rất Dài', brandColor: null, iconVersion: null },
  };
  state.host = 'a.spa.localhost';
});
afterEach(() => {
  for (const [key, value] of [
    ['API_INTERNAL_URL', ENV.api],
    ['PLATFORM_HOST', ENV.platform],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('dat-lich generateMetadata', () => {
  it('appends the spa name of the host', async () => {
    expect((await generateMetadata()).title).toBe(`${BASE} · Đẹp Spa`);
  });

  it('differs per tenant host', async () => {
    state.host = 'b.spa.localhost';
    expect((await generateMetadata()).title).toBe(`${BASE} · Lá Spa Quận Một Rất Dài`);
  });

  it.each([
    ['the platform host', 'admin.spa.localhost'],
    ['an unknown host', 'zzz.spa.localhost'],
    ['no host', null],
  ])('uses the plain title for %s', async (_name, host) => {
    state.host = host;
    expect((await generateMetadata()).title).toBe(BASE);
  });

  it('uses the plain title when the API is down', async () => {
    apiDown = true;
    expect((await generateMetadata()).title).toBe(BASE);
  });

  it('stays out of search engines and sends no referrer', async () => {
    const m = await generateMetadata();
    expect(m.robots).toEqual({ index: false, follow: false });
    expect(m.referrer).toBe('no-referrer');
  });
});
