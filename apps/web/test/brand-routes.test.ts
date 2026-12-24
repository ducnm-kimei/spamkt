// S23-02d: the three route files (layout metadata/viewport, manifest) end to end against a local
// HTTP server that answers by Host, like GET /brand/info does. Only next/headers is mocked.
import { brandIconPath, brandPalette, LEGACY_BRAND_COLOR_HEX as HEX } from '@spamkt/shared';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateMetadata, generateViewport } from '../app/layout';
import manifest from '../app/manifest';
import { brandColors } from '../lib/generated/brand-colors';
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

const VERSION_A = '0123456789abcdef0123';
const VERSION_B = 'fedcba9876543210fedc';
type Info = { name: string | null; brandColor: string | null; iconVersion: string | null };
const NONE: Info = { name: null, brandColor: null, iconVersion: null };
let answers: Record<string, Info> = {};
let server: Server;
let port = 0;
const ENV = { api: process.env.API_INTERNAL_URL, platform: process.env.PLATFORM_HOST };

beforeAll(async () => {
  server = createServer((req, res) => {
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
  process.env.API_INTERNAL_URL = `http://127.0.0.1:${port}`;
  process.env.PLATFORM_HOST = 'admin.spa.localhost';
  answers = {
    'a.spa.localhost': { name: 'Đẹp Spa', brandColor: HEX.teal, iconVersion: VERSION_A },
    'b.spa.localhost': {
      name: 'Lá Spa Quận Một Rất Dài',
      brandColor: HEX.violet,
      iconVersion: VERSION_B,
    },
  };
  state.host = 'a.spa.localhost';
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

const iconUrls = (m: Awaited<ReturnType<typeof generateMetadata>>) =>
  [m.icons as { icon: { url: string }[]; apple: { url: string }[] }].flatMap((i) =>
    [...i.icon, ...i.apple].map((icon) => icon.url),
  );

describe('per-host routes', () => {
  it('give each spa its own title, icons, colours and manifest', async () => {
    state.host = 'a.spa.localhost';
    const a = { m: await generateMetadata(), v: await generateViewport(), man: await manifest() };
    state.host = 'b.spa.localhost';
    const b = { m: await generateMetadata(), v: await generateViewport(), man: await manifest() };
    expect(a.m.title).toBe('Đẹp Spa');
    expect(b.m.title).toBe('Lá Spa Quận Một Rất Dài');
    expect(iconUrls(a.m).every((url) => url.endsWith(`?v=${VERSION_A}`))).toBe(true);
    expect(iconUrls(b.m).every((url) => url.endsWith(`?v=${VERSION_B}`))).toBe(true);
    expect(a.v.themeColor).toEqual([
      { media: '(prefers-color-scheme: light)', color: brandPalette(HEX.teal).light.brand },
      { media: '(prefers-color-scheme: dark)', color: brandPalette(HEX.teal).dark.brand },
    ]);
    expect(b.v.themeColor).not.toEqual(a.v.themeColor);
    expect(a.man.name).toBe('Đẹp Spa');
    expect(b.man.name).toBe('Lá Spa Quận Một Rất Dài');
    expect(a.man.short_name).toBe('Đẹp Spa');
    expect(b.man.short_name).not.toBe(b.man.name);
    expect(a.man.theme_color).toBe(brandPalette(HEX.teal).light.brand);
    expect(b.man.theme_color).toBe(brandPalette(HEX.violet).light.brand);
    expect(a.man.icons?.[0]?.src).toBe(brandIconPath('icon-192', VERSION_A));
    expect(b.man.icons?.[0]?.src).toBe(brandIconPath('icon-192', VERSION_B));
  });

  it('give the default brand on the platform host, for an unknown host and when the api is down', async () => {
    const expectDefault = async () => {
      const m = await generateMetadata();
      expect(m.title).toBe(messages.meta.title);
      expect(iconUrls(m)).toContain('/icons/icon-192.png');
      expect((await generateViewport()).themeColor).toEqual([
        { media: '(prefers-color-scheme: light)', color: brandColors.light.brand },
        { media: '(prefers-color-scheme: dark)', color: brandColors.dark.brand },
      ]);
      const man = await manifest();
      expect(man.name).toBe(messages.meta.title);
      expect(man.icons?.[0]?.src).toBe('/icons/icon-192.png');
    };
    state.host = 'admin.spa.localhost';
    await expectDefault();
    state.host = 'unknown.spa.localhost'; // the api answers all-null
    await expectDefault();
    state.host = 'a.spa.localhost';
    process.env.API_INTERNAL_URL = 'http://127.0.0.1:1';
    resetBrandInfoCache();
    await expectDefault();
  });

  it('follow a rename after the cache lifetime, with the same icon version', async () => {
    expect((await manifest()).short_name).toBe('Đẹp Spa');
    answers['a.spa.localhost'] = { name: 'Lá Spa', brandColor: HEX.teal, iconVersion: VERSION_A };
    vi.setSystemTime(Date.now() + 16_000);
    const m = await generateMetadata();
    expect(m.title).toBe('Lá Spa');
    expect((await manifest()).short_name).toBe('Lá Spa');
    expect(iconUrls(m).every((url) => url.endsWith(`?v=${VERSION_A}`))).toBe(true);
  });

  it('keep a name with <>&" as a plain string', async () => {
    const name = 'Spa <b>&"x"</b>';
    answers['a.spa.localhost'] = { name, brandColor: null, iconVersion: VERSION_A };
    expect((await generateMetadata()).title).toBe(name);
    expect((await manifest()).name).toBe(name);
  });
});
