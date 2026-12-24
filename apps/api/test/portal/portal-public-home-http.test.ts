import type { AddressInfo } from 'node:net';
import type { Request, Response, NextFunction } from 'express';
import { createLogger } from '@spamkt/logger';
import {
  portalPublicHomeSchema,
  portalPublicManifestSchema,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, setTenantStatus } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { config } from '../support/session-http.js';
import { send, type Reply } from '../support/http.js';
import { portalWorld } from './portal.fixture.js';

let f: Awaited<ReturnType<typeof portalWorld>>;
let limited: Awaited<ReturnType<typeof createApp>> | undefined;
const noPrice = uuid();
const read = (
  route = 'home',
  actor: 'owner' | 'ownerB' | 'ownerC' = 'owner',
  headers: Record<string, string> = {},
) => f.call(actor, 'GET', `/portal/public/${route}`, undefined, { authorization: '', ...headers });
const home = (r: Reply) => {
  expect(r.status, r.text).toBe(200);
  expect(r.headers['cache-control']).toBe('no-store');
  expect(r.headers['referrer-policy']).toBe('no-referrer');
  return portalPublicHomeSchema.parse(JSON.parse(r.text));
};
const update = async (patch: Record<string, unknown>) => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call('owner', 'GET')).text));
  const reply = await f.call('owner', 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    ...patch,
  });
  expect(reply.status, reply.text).toBe(200);
};
beforeAll(async () => {
  f = await portalWorld();
  await update({ enabled: true, displayName: 'Public Spa', intro: 'Call +84901234567' });
  for (const [path, body] of [
    [
      `branches/${f.branchA}`,
      { version: 0, published: true, publicPhone: null, zaloUrl: null, sortOrder: 0 },
    ],
    [`services/${f.svc}`, { version: 0, published: true, sortOrder: 0 }],
  ] as const)
    expect((await f.call('owner', 'PUT', `/portal-settings/${path}`, body)).status).toBe(200);
  await withTenant(f.ta, async (tx) => {
    await tx.execute(sql`UPDATE services SET price_vnd=150000, category='Care' WHERE id=${f.svc}`);
    await tx.execute(
      sql`INSERT INTO services(id,tenant_id,name,duration_minutes) VALUES (${noPrice},${f.ta},'No price',45)`,
    );
    await tx.execute(
      sql`INSERT INTO branch_services(tenant_id,branch_id,service_id) VALUES (${f.ta},${f.branchA},${f.svc}),(${f.ta},${f.branchA},${noPrice})`,
    );
  });
  expect(
    (
      await f.call('owner', 'PUT', `/portal-settings/services/${noPrice}`, {
        version: 0,
        published: true,
        sortOrder: 1,
      })
    ).status,
  ).toBe(200);
});
afterAll(async () => {
  await limited?.close();
  await f?.close();
});

it('serves an anonymous strict allowlist, masks text and ignores tenant hints', async () => {
  const value = home(await read());
  expect(value.spa).toMatchObject({
    displayName: 'Public Spa',
    showPrices: false,
    logoUrl: null,
    coverUrl: null,
  });
  expect(value.spa.intro).not.toContain('+84901234567');
  expect(value.branches.map((b) => b.id)).toEqual([f.branchA]);
  expect(value.serviceGroups.map((g) => g.category)).toEqual(['Care', null]);
  expect(value.serviceGroups[0]!.services[0]).toMatchObject({
    id: f.svc,
    name: 'Portal service',
    imageUrl: null,
  });
  for (const group of value.serviceGroups)
    for (const service of group.services) expect(service).not.toHaveProperty('referencePriceVnd');
  const hinted = home(
    await read(`home?spaId=${f.tb}&tenantId=${f.tb}`, 'owner', {
      'x-tenant-id': f.tb,
      'x-spa-id': f.tb,
    }),
  );
  expect(hinted).toEqual(value);
  expect((await read('home', 'ownerB')).status).toBe(404);
  expect((await read(`home?spaId=${f.ta}`, 'ownerC')).status).toBe(404);
});

it('only exposes non-null prices when enabled and returns a tenant-free manifest', async () => {
  await update({ showPrices: true, displayName: '😀😀😀😀😀😀😀😀😀😀😀😀More' });
  const value = home(await read());
  expect(value.serviceGroups[0]!.services[0]!.referencePriceVnd).toBe(150000);
  expect(value.serviceGroups[1]!.services[0]).not.toHaveProperty('referencePriceVnd');
  const reply = await read('manifest');
  expect(reply.status).toBe(200);
  const manifest = portalPublicManifestSchema.parse(JSON.parse(reply.text));
  expect(manifest).toMatchObject({
    id: '/khach/',
    start_url: '/khach/',
    scope: '/khach/',
    background_color: '#ffffff',
    theme_color: value.spa.primaryColor,
    short_name: '😀'.repeat(12),
  });
  // The icons always come from the same-origin brand route (S23-03a), cache-keyed by the icon
  // version so an existing browser/OS icon cache cannot keep serving an older logo.
  const versioned = (name: string) => new RegExp(`^/api/brand/icon/${name}\\?v=([0-9a-f]{20})$`);
  expect(manifest.icons).toEqual([
    {
      src: expect.stringMatching(versioned('icon-192')),
      sizes: '192x192',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: expect.stringMatching(versioned('icon-512')),
      sizes: '512x512',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: expect.stringMatching(versioned('icon-512-maskable')),
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable',
    },
  ]);
  const versions = manifest.icons.map((icon) => /v=([0-9a-f]{20})$/.exec(icon.src)?.[1]);
  expect(new Set(versions).size).toBe(1);
  expect(versions[0]).toBeTruthy();
  expect(reply.text).not.toMatch(/X-Amz|https?:/);
  expect(reply.text).not.toContain(f.ta);
});

it('shortens the manifest short_name at a word boundary', async () => {
  await update({ displayName: 'Lavender Spa Clinic Quận Một' });
  const manifest = portalPublicManifestSchema.parse(JSON.parse((await read('manifest')).text));
  expect(manifest.short_name).toBe('Lavender Spa');
});

it.each(['https://x/y.png', '/khach/icons/icon-192.png'])(
  'rejects the manifest icon source %s',
  (src) => {
    const icon = { src, sizes: '192x192', type: 'image/png', purpose: 'any' };
    const base = {
      id: '/khach/',
      start_url: '/khach/',
      scope: '/khach/',
      name: 'A',
      short_name: 'A',
      display: 'standalone',
      background_color: '#ffffff',
      theme_color: '#112233',
    };
    expect(() => portalPublicManifestSchema.parse({ ...base, icons: [icon] })).toThrow();
  },
);

it('removes unpublished branches and their services on the next request', async () => {
  await withTenant(f.ta, (tx) =>
    tx.execute(sql`UPDATE branch_services SET enabled=false WHERE service_id=${f.svc}`),
  );
  expect(home(await read()).serviceGroups.flatMap((g) => g.services.map((s) => s.id))).toEqual([
    noPrice,
  ]);
  await withTenant(f.ta, (tx) =>
    tx.execute(sql`UPDATE branch_services SET enabled=true WHERE service_id=${f.svc}`),
  );
  expect(
    (
      await f.call('owner', 'PUT', `/portal-settings/branches/${f.branchA}`, {
        version: 1,
        published: false,
        publicPhone: null,
        zaloUrl: null,
        sortOrder: 0,
      })
    ).status,
  ).toBe(200);
  expect(home(await read())).toMatchObject({ branches: [], serviceGroups: [] });
});

it('exposes the portal terms version scoped to its tenant', async () => {
  expect(home(await read()).spa.termsVersion).toBeNull();
  await update({ termsVersion: 'draft-1' });
  const value = home(await read());
  expect(value.spa.termsVersion).toBe('draft-1');
  expect((await read('home', 'ownerB')).status).toBe(404);
  const hinted = home(
    await read(`home?spaId=${f.tb}&tenantId=${f.tb}`, 'owner', {
      'x-tenant-id': f.tb,
      'x-spa-id': f.tb,
    }),
  );
  expect(hinted).toEqual(value);
  expect(hinted.spa.termsVersion).toBe('draft-1');
  await update({ enabled: false });
  const closed = await read();
  expect(closed.status, closed.text).toBe(404);
  expect(JSON.parse(closed.text).code).toBe('PORTAL_UNAVAILABLE');
  await update({ enabled: true });
  await update({ termsVersion: null });
});

it('reports features.phase2 from the plan of the Host tenant only', async () => {
  const setPlan = (tenantId: string, plan: string) =>
    asOwnerTenant(tenantId, async (c) => {
      const result = await c.query<{ plan_id: string }>(
        'SELECT plan_id FROM subscriptions WHERE tenant_id=$1',
        [tenantId],
      );
      await c.query('UPDATE subscriptions SET plan_id=$1 WHERE tenant_id=$2', [plan, tenantId]);
      return result.rows[0]!.plan_id;
    });
  const setPortalB = async (enabled: boolean) => {
    const view = portalSettingsViewSchema.parse(JSON.parse((await f.call('ownerB', 'GET')).text));
    const reply = await f.call('ownerB', 'PUT', '/portal-settings', {
      ...portalSettingsBodySchema.strip().parse(view.settings),
      enabled,
    });
    expect(reply.status, reply.text).toBe(200);
  };
  expect(home(await read()).features).toEqual({ phase2: false });
  const phase2 = await createTestPlan(3, 10, {
    features: ['customer_app', 'customer_app_phase2'],
  });
  const only = await createTestPlan(3, 10, { features: ['customer_app_phase2'] });
  const previous = await setPlan(f.ta, phase2);
  try {
    expect(home(await read()).features).toEqual({ phase2: true });
    const hinted = await read(`home?tenantId=${f.tb}`, 'owner', { 'x-tenant-id': f.tb });
    expect(home(hinted).features).toEqual({ phase2: true });
    await setPortalB(true);
    try {
      expect(home(await read('home', 'ownerB')).features).toEqual({ phase2: false });
    } finally {
      await setPortalB(false);
    }
    await setPlan(f.ta, only);
    const closed = await read();
    expect(closed.status, closed.text).toBe(404);
    expect(JSON.parse(closed.text).code).toBe('PORTAL_UNAVAILABLE');
  } finally {
    await setPlan(f.ta, previous);
  }
  expect(home(await read()).features).toEqual({ phase2: false });
});

it('conceals all unavailable states with the same bytes across routes and immediately observes recovery', async () => {
  const bodies: string[] = [];
  const unavailable = async (actor: 'owner' | 'ownerC' = 'owner') => {
    for (const route of ['home', 'manifest']) {
      const reply = await read(route, actor);
      expect(reply.status, reply.text).toBe(404);
      expect(JSON.parse(reply.text).code).toBe('PORTAL_UNAVAILABLE');
      bodies.push(reply.text);
    }
  };
  await update({ enabled: false });
  await unavailable();
  await update({ enabled: true });
  home(await read());
  const empty = await createTestPlan(3, 10, { features: [] });
  const previous = await asOwnerTenant(f.ta, async (c) => {
    const result = await c.query<{ plan_id: string }>(
      'SELECT plan_id FROM subscriptions WHERE tenant_id=$1',
      [f.ta],
    );
    await c.query('UPDATE subscriptions SET plan_id=$1 WHERE tenant_id=$2', [empty, f.ta]);
    return result.rows[0]!.plan_id;
  });
  await unavailable();
  await asOwnerTenant(f.ta, (c) =>
    c.query('UPDATE subscriptions SET plan_id=$1 WHERE tenant_id=$2', [previous, f.ta]),
  );
  home(await read());
  await setTenantStatus(f.ta, 'suspended');
  await unavailable();
  await setTenantStatus(f.ta, 'active');
  home(await read());
  await asOwnerTenant(f.tc, (c) =>
    c.query('UPDATE subscriptions SET plan_id=$1 WHERE tenant_id=$2', [previous, f.tc]),
  );
  await unavailable('ownerC');
  expect(new Set(bodies).size).toBe(1);
});

it('uses trusted proxy IPs and keeps the platform host unavailable', async () => {
  limited = await createApp(
    {
      ...config,
      trustProxy: ['loopback'],
      portalPublicRateLimits: { ip: { max: 2, windowSeconds: 60 } },
    },
    createLogger('silent'),
    [],
    { tenantResolver: { resolve: async () => f.ta } },
  );
  limited.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.headers['x-test-no-ip']) Object.defineProperty(req, 'ip', { value: undefined });
    next();
  });
  await limited.listen(0, '127.0.0.1');
  const port = (limited.getHttpServer().address() as AddressInfo).port;
  const request = (ip: string, host = 'portal-limit.spa.localhost') =>
    send(port, 'GET', host, '/portal/public/home', { headers: { 'x-forwarded-for': ip } });
  home(await request('203.0.113.1'));
  home(await request('203.0.113.1'));
  const refused = await request('203.0.113.1');
  expect(refused.status).toBe(429);
  expect(JSON.parse(refused.text).code).toBe('RATE_LIMITED');
  expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(60);
  home(await request('203.0.113.2'));
  const noIp = await send(port, 'GET', 'portal-limit.spa.localhost', '/portal/public/home', {
    headers: { 'x-test-no-ip': '1' },
  });
  expect(noIp.status).toBe(503);
  expect(JSON.parse(noIp.text).code).toBe('RATE_LIMIT_UNAVAILABLE');
  const platform = await request('203.0.113.3', config.platformHost!);
  expect(platform.status).toBe(404);
  expect(JSON.parse(platform.text).code).toBe('NOT_FOUND');
});
