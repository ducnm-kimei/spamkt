import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  portalSettingsBodySchema,
  portalSettingsViewSchema,
  portalPublicHomeSchema,
  portalPublicManifestSchema,
  portalPublicProductListSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { withTenant } from '../../src/platform/db/index.js';
import { config } from '../support/session-http.js';
import { send } from '../support/http.js';
import { PUBLIC_SPECS } from '../support/permission-specs.js';
import { portalWorld } from './portal.fixture.js';

let f: Awaited<ReturnType<typeof portalWorld>>;
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let port: number;
let slotDate: string;
const pkgId = uuid();
const productId = uuid();
const endpoint = 'https://storage.example.test';
const canaries = [
  'INTERNAL-description',
  'PRIVATE-closure',
  'PRIVATE-performer',
  'PRIVATE-resource',
  'PRIVATE-customer',
  'UNPUBLISHED-branch',
  'UNPUBLISHED-service',
  'ARCHIVED-service',
];
beforeAll(async () => {
  f = await portalWorld();
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call('owner', 'GET')).text));
  expect(
    (
      await f.call('owner', 'PUT', '/portal-settings', {
        ...portalSettingsBodySchema.strip().parse(view.settings),
        enabled: true,
        displayName: 'Spa +84901234567',
      })
    ).status,
  ).toBe(200);
  for (const [path, body] of [
    [
      `branches/${f.branchA}`,
      { version: 0, published: true, publicPhone: null, zaloUrl: null, sortOrder: 0 },
    ],
    [`services/${f.svc}`, { version: 0, published: true, sortOrder: 0 }],
  ] as const)
    expect((await f.call('owner', 'PUT', `/portal-settings/${path}`, body)).status).toBe(200);
  await withTenant(f.ta, async (tx) => {
    slotDate = (
      await tx.execute<{ date: string }>(sql`SELECT
      to_char((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 2, 'YYYY-MM-DD') AS date`)
    ).rows[0]!.date;
    const unpublished = uuid();
    await tx.execute(
      sql`UPDATE services SET description=${canaries[0]}, name='Service +84901234567' WHERE id=${f.svc}`,
    );
    await tx.execute(
      sql`UPDATE branches SET phone_e164='+84901234567', address='Address +84901234567' WHERE id=${f.branchA}`,
    );
    await tx.execute(sql`UPDATE branches SET name=${canaries[5]} WHERE id=${f.branchB}`);
    await tx.execute(sql`UPDATE services SET name=${canaries[7]} WHERE id=${f.svcArchived}`);
    await tx.execute(
      sql`INSERT INTO services(id,tenant_id,name,duration_minutes) VALUES (${unpublished},${f.ta},${canaries[6]},30)`,
    );
    await tx.execute(
      sql`INSERT INTO portal_branches(tenant_id,branch_id,published,updated_by) VALUES (${f.ta},${f.branchB},false,${f.actors.owner.userId})`,
    );
    await tx.execute(
      sql`INSERT INTO portal_services(tenant_id,service_id,published,updated_by) VALUES (${f.ta},${unpublished},false,${f.actors.owner.userId})`,
    );
    await tx.execute(
      sql`INSERT INTO branch_services(tenant_id,branch_id,service_id) VALUES (${f.ta},${f.branchA},${f.svc}), (${f.ta},${f.branchA},${f.svcArchived}), (${f.ta},${f.branchA},${unpublished})`,
    );
    await tx.execute(
      sql`INSERT INTO portal_services(tenant_id,service_id,published,updated_by) VALUES (${f.ta},${f.svcArchived},true,${f.actors.owner.userId})`,
    );
    await tx.execute(
      sql`INSERT INTO branch_closures(id,tenant_id,branch_id,closed_on,reason) VALUES (${uuid()},${f.ta},${f.branchA},${slotDate}::date,${canaries[1]})`,
    );
    await tx.execute(
      sql`UPDATE users SET full_name=${canaries[2]} WHERE id=${f.actors.tech.userId}`,
    );
    await tx.execute(
      sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id) VALUES (${f.ta},${f.branchA},${f.actors.tech.userId})`,
    );
    await tx.execute(
      sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind) VALUES (${uuid()},${f.ta},${f.branchA},${canaries[3]},'bed')`,
    );
    await tx.execute(
      sql`INSERT INTO customers(id,tenant_id,source,display_name) VALUES (${uuid()},${f.ta},'manual',${canaries[4]})`,
    );
    const pkgSvc = uuid();
    await tx.execute(
      sql`INSERT INTO services(id,tenant_id,name,duration_minutes,cleanup_minutes) VALUES (${pkgSvc}::uuid,${f.ta}::uuid,'Package leak service',30,0)`,
    );
    await tx.execute(
      sql`INSERT INTO service_packages(id,tenant_id,name,description,created_by,updated_by) VALUES (${pkgId}::uuid,${f.ta}::uuid,'Leak scan package','Harmless package text',${f.actors.owner.userId}::uuid,${f.actors.owner.userId}::uuid)`,
    );
    await tx.execute(
      sql`INSERT INTO service_package_items(id,tenant_id,package_id,service_id,sessions_included) VALUES (${uuid()}::uuid,${f.ta}::uuid,${pkgId}::uuid,${pkgSvc}::uuid,3)`,
    );
    await tx.execute(
      sql`UPDATE services SET image_key=${`tenants/${f.ta}/portal/${uuid()}.png`} WHERE id=${f.svc}`,
    );
    await tx.execute(
      sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, sale_price_vnd, image_key, created_by)
        VALUES (${productId}::uuid, ${f.ta}::uuid, ${productId.slice(-12)}, 'Leak scan serum', 'retail', 'chai', 250000,
          ${`tenants/${f.ta}/portal/${uuid()}.webp`}, ${f.actors.owner.userId}::uuid)`,
    );
    await tx.execute(
      sql`INSERT INTO portal_products (tenant_id, product_id, published, updated_by)
        VALUES (${f.ta}::uuid, ${productId}::uuid, true, ${f.actors.owner.userId}::uuid)`,
    );
    await tx.execute(
      sql`UPDATE portal_settings SET logo_key=${`tenants/${f.ta}/portal/${uuid()}.png`}, cover_key=${`tenants/${f.ta}/portal/${uuid()}.webp`}`,
    );
  });
  expect(
    (
      await f.call('owner', 'PUT', `/portal-settings/packages/${pkgId}`, {
        version: 0,
        published: true,
        sortOrder: 0,
      })
    ).status,
  ).toBe(200);
  app = await createApp(
    {
      ...config,
      storage: {
        endpoint,
        publicEndpoint: endpoint,
        region: 'vn-test',
        bucket: 'portal-test',
        accessKeyId: 'fake-access',
        secretAccessKey: () => 'fake-secret',
      },
    },
    createLogger('silent'),
    [],
    { tenantResolver: { resolve: async () => f.ta } },
  );
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
});
afterAll(async () => {
  await app?.close();
  await f?.close();
});

it('scans every registered public portal response for private data and only permits storage keys in signed asset URLs', async () => {
  const routes = Object.keys(PUBLIC_SPECS).filter((key) => key.includes(' /portal/public/'));
  expect(routes).toEqual(
    expect.arrayContaining(['GET /portal/public/home', 'GET /portal/public/manifest']),
  );
  const scan = (value: unknown, path = ''): void => {
    if (Array.isArray(value)) {
      for (const child of value) scan(child, `${path}[]`);
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) scan(child, path ? `${path}.${key}` : key);
      return;
    }
    if (typeof value !== 'string') return;
    if (['spa.logoUrl', 'spa.coverUrl'].includes(path) || /(^|\.)imageUrl$/.test(path)) {
      expect(value.startsWith(`${endpoint}/`), path).toBe(true);
      return;
    }
    expect(value, path).not.toContain('tenants/');
    for (const tenant of [f.ta, f.tb, f.tc]) expect(value, path).not.toContain(tenant);
    if (!path.endsWith('publicPhoneE164')) expect(value, path).not.toMatch(/\+\d{9,15}/);
  };
  for (const route of routes) {
    const [method, path] = route.split(' ');
    let target = path!
      .replace(/\/portal\/public\/packages\/:id\b/, `/portal/public/packages/${pkgId}`)
      .replace(/:branchId\b/g, f.branchA)
      .replace(/:serviceId\b/g, f.svc)
      .replace(/:id\b/g, path!.includes('/services/') ? f.svc : f.branchA)
      .replace(/:[\w]+/g, uuid());
    if (path === '/portal/public/slots')
      target += `?branch=${f.branchA}&service=${f.svc}&date=${slotDate}`;
    const reply = await send(port, method!, 'portal-leak.spa.localhost', target, {});
    expect(reply.status, `${route}: ${reply.text}`).toBe(200);
    for (const canary of [...canaries, f.description, f.actors.owner.token])
      expect(reply.text, route).not.toContain(canary);
    const body: unknown = JSON.parse(reply.text);
    if (path === '/portal/public/home') {
      const home = portalPublicHomeSchema.parse(body);
      expect(home.spa.logoUrl).not.toBeNull();
      expect(home.spa.coverUrl).not.toBeNull();
      expect(home.branches.map((b) => b.id)).toEqual([f.branchA]);
      expect(home.serviceGroups.flatMap((g) => g.services.map((s) => s.id))).toEqual([f.svc]);
      expect(home.serviceGroups[0]!.services[0]!.imageUrl).not.toBeNull();
    }
    if (path === '/portal/public/manifest')
      expect(
        portalPublicManifestSchema.parse(body).icons.map((icon) => icon.src.split('?')[0]),
      ).toEqual([
        '/api/brand/icon/icon-192',
        '/api/brand/icon/icon-512',
        '/api/brand/icon/icon-512-maskable',
      ]);
    if (path === '/portal/public/products') {
      const products = portalPublicProductListSchema.parse(body).products;
      expect(products.map((p) => p.id)).toEqual([productId]);
      expect(products[0]!.imageUrl).not.toBeNull();
    }
    scan(body);
  }
});
