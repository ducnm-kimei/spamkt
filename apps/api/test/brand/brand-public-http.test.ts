// S23-02c: the public brand routes GET /brand/info and GET /brand/icon/:name. The tenant is only the
// one the Host names; an unknown, malformed or platform host gets the default spamkt brand; nothing
// identifies a tenant or a storage object; one rate-limit bucket per IP. Against the Compose
// Postgres + Redis + MinIO; the hosts come from a stub resolver, nothing else leaves the machine.
import 'reflect-metadata';
import { type IncomingHttpHeaders, type IncomingMessage, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import { createLogger } from '@spamkt/logger';
import { BRAND_ICON_NAMES, brandInfoSchema, type BrandIconName } from '@spamkt/shared';
import type { NextFunction, Request, Response } from 'express';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { tenants, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { iconVersionOf, renderIconSet } from '../../src/modules/tenant/brand-icons.js';
import {
  DEFAULT_BRAND_HEX,
  DEFAULT_ICON_VERSION,
  initialIconVersion,
  renderDefaultIcon,
  renderInitialIcon,
} from '../../src/modules/tenant/brand-initial-icon.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { BrandingStorage } from '../../src/platform/storage/branding-storage.js';
import { setTenantStatus } from '../support/bare-tenant-fixture.js';
import { realImage, removeObject } from '../support/branding-fixture.js';
import { send } from '../support/http.js';
import { config, signedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const live = process.env.STORAGE_ENDPOINT === undefined ? describe.skip : describe;
const HOST_A = 'brand-a.spa.localhost';
const HOST_B = 'brand-b.spa.localhost';
const COLOUR_A = '#1f68bc';
const COLOUR_B = '#7152b5';
const NAME_B = 'Spa B <&>"';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const hosts = new Map<string, string>();
type App = Awaited<ReturnType<typeof createApp>>;
const apps: App[] = [];
let port = 0;
let tenantA = '';
let tenantB = '';
let slugA = '';
let logoVersion = '';
let files: Record<BrandIconName, Buffer>;
let storage: BrandingStorage;

const resolver = {
  resolve: async (req: IncomingMessage) => {
    const tenantId = hosts.get((req.headers.host ?? '').split(':', 1)[0]!);
    if (tenantId === undefined) throw new AppException(404, 'TENANT_NOT_FOUND');
    return tenantId;
  },
};
type Over = { [K in keyof typeof config]?: (typeof config)[K] | undefined };
async function start(over: Over = {}, hook?: (app: App) => void) {
  const app = await createApp({ ...config, ...over } as typeof config, createLogger('silent'), [], {
    tenantResolver: resolver,
  });
  hook?.(app);
  await app.listen(0, '127.0.0.1');
  apps.push(app);
  return (app.getHttpServer().address() as AddressInfo).port;
}
interface Bin {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}
/** A GET that keeps the body as bytes; `host` may be repeated by passing extra header lines. */
function get(
  p: number,
  host: string,
  path: string,
  headers: Record<string, string> = {},
  extraHost?: string,
): Promise<Bin> {
  const lines: string[] = ['host', host];
  if (extraHost !== undefined) lines.push('host', extraHost);
  for (const [k, v] of Object.entries(headers)) lines.push(k, v);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: p, path, method: 'GET', headers: lines },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}
const at = (host: string, path: string, headers: Record<string, string> = {}) =>
  get(port, `${host}:${port}`, path, headers);
const infoOf = (r: Bin) => {
  expect(r.status, r.body.toString()).toBe(200);
  expect(r.headers['cache-control']).toBe('no-store');
  expect(r.headers['referrer-policy']).toBe('no-referrer');
  return brandInfoSchema.parse(JSON.parse(r.body.toString()));
};
const corner = async (png: Uint8Array) => {
  const { data } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  return `#${[data[0]!, data[1]!, data[2]!].map((n) => n.toString(16).padStart(2, '0')).join('')}`;
};
const setSettings = (tid: string, key: string, value: unknown) =>
  withTenant(tid, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings = jsonb_set(settings, ${`{${key}}`}::text[], ${JSON.stringify(value)}::jsonb)`,
    ),
  );
const storeLogo = async () => {
  await setSettings(tenantA, 'logoKey', `tenants/${tenantA}/branding/logo/test`);
  await setSettings(tenantA, 'logoIconVersion', logoVersion);
};

live('public brand routes', () => {
  beforeAll(async () => {
    storage = new BrandingStorage(config);
    tenantA = await createTestTenant('Đẹp Spa');
    tenantB = await createTestTenant(NAME_B);
    hosts.set(HOST_A, tenantA);
    hosts.set(HOST_B, tenantB);
    const logo = await realImage(600, 600, [31, 104, 188]);
    const set = (await renderIconSet(logo, COLOUR_A))!;
    files = set.files;
    logoVersion = iconVersionOf(logo, set.background, `tenants/${tenantA}/branding/logo/test`);
    await storage.putIconSet(tenantA, logoVersion, set.files);
    await storeLogo();
    await setSettings(tenantA, 'brandColor', COLOUR_A);
    await setSettings(tenantB, 'brandColor', COLOUR_B);
    slugA = await withTenant(tenantA, async (tx) => {
      const [r] = await tx.select({ s: tenants.slug }).from(tenants).where(eq(tenants.id, tenantA));
      return r!.s;
    });
    port = await start();
  });
  afterAll(async () => {
    for (const app of apps) await app.close();
    await closeDatabase();
  });

  it('info of a host with a logo: exactly name, colour and the logo icon version', async () => {
    const r = await at(HOST_A, '/brand/info');
    expect(JSON.parse(r.body.toString())).toEqual({
      name: 'Đẹp Spa',
      brandColor: COLOUR_A,
      iconVersion: logoVersion,
    });
    expect(infoOf(r).iconVersion).toBe(logoVersion);
  });

  it('serves the stored logo icons, immutable only for the served version', async () => {
    for (const name of BRAND_ICON_NAMES) {
      const r = await at(HOST_A, `/brand/icon/${name}?v=${logoVersion}`);
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toBe('image/png');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
      expect(r.headers['cache-control']).toBe(IMMUTABLE);
      expect(r.headers.etag).toBe(`"${logoVersion}.${name}"`);
      expect(r.body.equals(files[name])).toBe(true);
    }
  });

  it('another host gets its own brand: plain-text name, its letter on its colour, never A', async () => {
    const info = infoOf(await at(HOST_B, '/brand/info'));
    expect(info).toEqual({
      name: NAME_B,
      brandColor: COLOUR_B,
      iconVersion: initialIconVersion('S', COLOUR_B),
    });
    const icon = await at(HOST_B, `/brand/icon/icon-512-maskable?v=${info.iconVersion}`);
    expect(icon.status).toBe(200);
    expect(icon.headers['cache-control']).toBe(IMMUTABLE);
    expect(icon.body.equals(await renderInitialIcon('icon-512-maskable', 'S', COLOUR_B))).toBe(
      true,
    );
    expect(await corner(icon.body)).toBe(COLOUR_B);
    expect(icon.body.equals(files['icon-512-maskable'])).toBe(false);
  });

  it('no query, forwarded or Forwarded header can select another tenant', async () => {
    const via = `/brand/info?tenant=${tenantA}&tenantId=${tenantA}`;
    const r = await at(HOST_B, via, {
      'x-forwarded-host': HOST_A,
      forwarded: `host=${HOST_A}`,
    });
    expect(infoOf(r).name).toBe(NAME_B);
    const icon = await at(HOST_B, `/brand/icon/icon-512?tenant=${tenantA}`, {
      'x-forwarded-host': HOST_A,
      forwarded: `host=${HOST_A}`,
    });
    expect(icon.body.equals(files['icon-512'])).toBe(false);
  });

  it('an unknown, malformed or platform host gets the default brand', async () => {
    const hostsToTry: [string, string | undefined][] = [
      [`nobody.spa.localhost:${port}`, undefined],
      [`bad_host..spa.localhost:${port}`, undefined],
      [`${config.platformHost!}:${port}`, undefined],
      [`${HOST_A}:${port}`, `${HOST_B}:${port}`], // repeated Host
    ];
    for (const [host, extra] of hostsToTry) {
      const info = await get(port, host, '/brand/info', {}, extra);
      expect(JSON.parse(info.body.toString()), host).toEqual({
        name: null,
        brandColor: null,
        iconVersion: null,
      });
      expect(info.status).toBe(200);
      const icon = await get(
        port,
        host,
        `/brand/icon/icon-192?v=${DEFAULT_ICON_VERSION}`,
        {},
        extra,
      );
      expect(icon.status, host).toBe(200);
      expect(icon.headers['cache-control']).toBe(IMMUTABLE);
      expect(icon.headers.etag).toBe(`"${DEFAULT_ICON_VERSION}.icon-192"`);
      expect(icon.body.equals(await renderDefaultIcon('icon-192'))).toBe(true);
    }
  });

  it('a suspended tenant keeps name and colour but never serves its logo', async () => {
    await setTenantStatus(tenantA, 'suspended');
    try {
      const info = infoOf(await at(HOST_A, '/brand/info'));
      expect(info.name).toBe('Đẹp Spa');
      expect(info.brandColor).toBe(COLOUR_A);
      expect(info.iconVersion).toBe(initialIconVersion('Đ', COLOUR_A));
      expect(info.iconVersion).not.toBe(logoVersion);
      const icon = await at(HOST_A, `/brand/icon/icon-512?v=${logoVersion}`);
      expect(icon.status).toBe(200);
      expect(icon.body.equals(files['icon-512'])).toBe(false);
      expect(icon.headers['cache-control']).toBe('no-cache');
    } finally {
      await setTenantStatus(tenantA, 'active');
    }
  });

  it('without logo or colour: the letter on the default colour', async () => {
    const t = await createTestTenant('Lan Spa');
    hosts.set('brand-plain.spa.localhost', t);
    const info = infoOf(await at('brand-plain.spa.localhost', '/brand/info'));
    expect(info).toEqual({
      name: 'Lan Spa',
      brandColor: null,
      iconVersion: initialIconVersion('L', DEFAULT_BRAND_HEX),
    });
    const icon = await at('brand-plain.spa.localhost', '/brand/icon/icon-512-maskable');
    expect(await corner(icon.body)).toBe(DEFAULT_BRAND_HEX);
  });

  it('an old version after a logo change, or none: 200, no-cache, the current icon and ETag', async () => {
    const old = 'a'.repeat(20);
    for (const q of [`?v=${old}`, '']) {
      const r = await at(HOST_A, `/brand/icon/icon-192${q}`);
      expect(r.status).toBe(200);
      expect(r.headers['cache-control']).toBe('no-cache');
      expect(r.headers.etag).toBe(`"${logoVersion}.icon-192"`);
      expect(r.body.equals(files['icon-192'])).toBe(true);
    }
  });

  it('If-None-Match: exact, weak, in a list and * give 304 without a body; another value 200', async () => {
    const etag = `"${logoVersion}.icon-192"`;
    for (const value of [etag, `W/${etag}`, `"x.y", ${etag}`, `W/"x.y" , W/${etag}`, '*']) {
      const r = await at(HOST_A, '/brand/icon/icon-192', { 'if-none-match': value });
      expect(r.status, value).toBe(304);
      expect(r.body.length).toBe(0);
      expect(r.headers.etag).toBe(etag);
      expect(r.headers['cache-control']).toBe('no-cache');
    }
    const other = await at(HOST_A, '/brand/icon/icon-192', { 'if-none-match': '"x.y"' });
    expect(other.status).toBe(200);
  });

  it('a missing icon object or unavailable storage falls back to the letter icon, never a 500', async () => {
    const key = `tenants/${tenantA}/branding/icons/${logoVersion}/icon-512.png`;
    await removeObject(config, key);
    try {
      const r = await at(HOST_A, '/brand/icon/icon-512');
      expect(r.status).toBe(200);
      expect(r.body.equals(await renderInitialIcon('icon-512', 'Đ', COLOUR_A))).toBe(true);
      expect(r.headers.etag).toBe(`"${initialIconVersion('Đ', COLOUR_A)}.icon-512"`);
      const down = await start({ storage: undefined });
      const r2 = await get(down, `${HOST_A}:${down}`, '/brand/icon/icon-192');
      expect(r2.status).toBe(200);
      expect(r2.body.equals(files['icon-192'])).toBe(false);
      expect(r2.body.equals(await renderInitialIcon('icon-192', 'Đ', COLOUR_A))).toBe(true);
    } finally {
      await storage.putIconSet(tenantA, logoVersion, files);
    }
  });

  it('an icon name outside the set is 404 NOT_FOUND', async () => {
    const r = await at(HOST_A, '/brand/icon/icon-1024');
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body.toString()).code).toBe('NOT_FOUND');
  });

  it('renaming the spa changes the info name but not the logo icon version', async () => {
    const owner = await signedIn(tenantA, 'Chu A');
    await withTenant(tenantA, async (tx) => {
      const ids = await seedSystemRoles(tx, tenantA);
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: tenantA, userId: owner.userId, branchId: null, roleId: ids.owner });
    });
    try {
      const patch = await send(port, 'PATCH', `${HOST_A}:${port}`, '/tenant', {
        body: JSON.stringify({ name: 'Spa Mới' }),
        lines: [['authorization', `Bearer ${owner.token}`]],
      });
      expect(patch.status, patch.text).toBe(200);
      const info = infoOf(await at(HOST_A, '/brand/info'));
      expect(info.name).toBe('Spa Mới');
      expect(info.iconVersion).toBe(logoVersion);
    } finally {
      await withTenant(tenantA, (tx) => tx.execute(sql`UPDATE tenants SET name = 'Đẹp Spa'`));
    }
  });

  it('limits each IP, keeps brand and portal buckets apart, and refuses without an IP', async () => {
    const p = await start({
      trustProxy: ['loopback'],
      brandPublicRateLimits: { ip: { max: 3, windowSeconds: 60 } },
      portalPublicRateLimits: { ip: { max: 1, windowSeconds: 60 } },
    });
    const ask = (ip: string, path = '/brand/info', host = HOST_A) =>
      get(p, `${host}:${p}`, path, { 'x-forwarded-for': ip });
    for (let i = 0; i < 3; i++) expect((await ask('203.0.113.50')).status).toBe(200);
    const refused = await ask('203.0.113.50');
    expect(refused.status).toBe(429);
    expect(JSON.parse(refused.body.toString()).code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect((await ask('203.0.113.51')).status).toBe(200);
    // Tenant-less requests share one bucket per IP.
    for (let i = 0; i < 3; i++)
      expect((await ask('203.0.113.52', '/brand/info', 'nobody.spa.localhost')).status).toBe(200);
    expect((await ask('203.0.113.52', '/brand/info', 'nobody.spa.localhost')).status).toBe(429);
    // The portal bucket is another one: exhausting it leaves the brand routes alone.
    const portal = (ip: string) => ask(ip, '/portal/public/home', HOST_B);
    await portal('203.0.113.60');
    expect((await portal('203.0.113.60')).status).toBe(429);
    expect((await ask('203.0.113.60', '/brand/info', HOST_B)).status).toBe(200);
  });

  it('answers 503 RATE_LIMIT_UNAVAILABLE when the limiter cannot run (no client IP)', async () => {
    const p = await start({}, (app) =>
      app.use((req: Request, _res: Response, next: NextFunction) => {
        if (req.headers['x-test-no-ip']) Object.defineProperty(req, 'ip', { value: undefined });
        next();
      }),
    );
    for (const path of ['/brand/info', '/brand/icon/icon-192']) {
      const r = await get(p, `${HOST_A}:${p}`, path, { 'x-test-no-ip': '1' });
      expect(r.status).toBe(503);
      expect(JSON.parse(r.body.toString()).code).toBe('RATE_LIMIT_UNAVAILABLE');
    }
  });

  it('leaks no tenant id, slug, storage key, bucket, signed URL or status', async () => {
    const replies = [
      await at(HOST_A, '/brand/info'),
      await at(HOST_A, `/brand/icon/icon-192?v=${logoVersion}`),
      await at(HOST_A, '/brand/icon/icon-192', { 'if-none-match': '*' }),
      await at(HOST_A, '/brand/icon/nope'),
      await at(HOST_B, '/brand/info'),
    ];
    const bucket = config.storage!.bucket;
    for (const r of replies) {
      const headers = JSON.stringify(r.headers);
      const text = r.headers['content-type']?.toString().includes('png') ? '' : r.body.toString();
      for (const hay of [headers, text]) {
        for (const secret of [tenantA, tenantB, slugA, 'tenants/', bucket, 'X-Amz-', 'x-amz-'])
          expect(hay).not.toContain(secret);
      }
      expect(text).not.toMatch(/"slug"|"tenantId"|"tenant_id"/);
      if (r.status === 200) expect(text).not.toContain('"status"');
    }
  });
});
