import {
  portalPublicPackageListSchema,
  portalPublicPackageSchema,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import type { Reply } from '../support/http.js';
import { portalWorld } from './portal.fixture.js';

let f: Awaited<ReturnType<typeof portalWorld>>;
const ok = uuid();
const hidden = {
  unpublished: uuid(),
  archived: uuid(),
  blocked: uuid(),
  empty: uuid(),
};
const foreign = uuid();
const svcZ = uuid();
const svcA = uuid();
const svcBlocked = uuid();
const internal = 'Internal text call 0901 234 567';
const read = (route: string, actor: 'owner' | 'ownerB' = 'owner') =>
  f.call(actor, 'GET', `/portal/public/${route}`, undefined, { authorization: '' });
const body = (reply: Reply) => {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(reply.headers['referrer-policy']).toBe('no-referrer');
  return JSON.parse(reply.text) as unknown;
};
const settings = async (patch: Record<string, unknown>) => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call('owner', 'GET')).text));
  const reply = await f.call('owner', 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    ...patch,
  });
  expect(reply.status, reply.text).toBe(200);
};
const publish = async (id: string, extra: Record<string, unknown> = {}) => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call('owner', 'GET')).text));
  const current = view.packages.find((p) => p.packageId === id)!;
  const reply = await f.call('owner', 'PUT', `/portal-settings/packages/${id}`, {
    version: current.version,
    published: true,
    sortOrder: 0,
    ...extra,
  });
  expect(reply.status, reply.text).toBe(200);
};
const seed = async (
  tenant: string,
  creator: string,
  id: string,
  name: string,
  options: {
    services: [string, number][];
    price?: number | null;
    description?: string;
  },
) =>
  withTenant(tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO service_packages (id, tenant_id, name, description, reference_price_vnd, created_by, updated_by)
      VALUES (${id}::uuid, ${tenant}::uuid, ${name}, ${options.description ?? internal},
        ${options.price ?? null}, ${creator}::uuid, ${creator}::uuid)`);
    for (const [serviceId, sessions] of options.services)
      await tx.execute(sql`INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
        VALUES (${uuid()}::uuid, ${tenant}::uuid, ${id}::uuid, ${serviceId}::uuid, ${sessions})`);
  });
const packageStatus = (id: string, value: 'active' | 'archived') =>
  withTenant(f.ta, (tx) =>
    tx.execute(
      value === 'active'
        ? sql`UPDATE service_packages SET status = 'active', archived_at = NULL WHERE id = ${id}::uuid`
        : sql`UPDATE service_packages SET status = 'archived', archived_at = now() WHERE id = ${id}::uuid`,
    ),
  );
const status = (id: string, value: string) =>
  withTenant(f.ta, (tx) =>
    tx.execute(
      sql`UPDATE services SET status = ${value}, archived_at = ${value === 'active' ? null : sql`now()`} WHERE id = ${id}::uuid`,
    ),
  );
const gone = async (route: string) => {
  const reply = await read(route);
  expect(reply.status).toBe(404);
  expect(JSON.parse(reply.text)).toMatchObject({ code: 'NOT_FOUND' });
  return reply.text;
};

beforeAll(async () => {
  f = await portalWorld();
  await settings({ enabled: true });
  await withTenant(f.ta, async (tx) => {
    for (const [id, name] of [
      [svcZ, 'Zeta service'],
      [svcA, 'alpha service'],
      [svcBlocked, 'Blocked service'],
    ] as const)
      await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
        VALUES (${id}::uuid, ${f.ta}::uuid, ${name}, 30, 0)`);
  });
  const owner = f.actors.owner.userId;
  await seed(f.ta, owner, ok, 'Package ok', {
    services: [
      [svcZ, 2],
      [svcA, 5],
    ],
    price: 900000,
  });
  await seed(f.ta, owner, hidden.unpublished, 'Unpublished', { services: [[svcA, 1]] });
  await seed(f.ta, owner, hidden.archived, 'Archived', { services: [[svcA, 1]] });
  await seed(f.ta, owner, hidden.blocked, 'Blocked', {
    services: [
      [svcA, 1],
      [svcBlocked, 1],
    ],
  });
  await seed(f.ta, owner, hidden.empty, 'Empty', { services: [] });
  await seed(f.tb, f.actors.ownerB.userId, foreign, 'Foreign', {
    services: [[f.foreignService, 1]],
  });
  for (const id of [ok, hidden.archived, hidden.blocked, hidden.empty]) await publish(id);
  await packageStatus(hidden.archived, 'archived');
  await status(svcBlocked, 'archived');
});
afterAll(async () => {
  await f?.close();
});

it('lists only published, active packages whose services are all active', async () => {
  const list = portalPublicPackageListSchema.parse(body(await read('packages')));
  expect(list.packages.map((p) => p.id)).toEqual([ok]);
  const detail = portalPublicPackageSchema.parse(body(await read(`packages/${ok}`)));
  expect(detail).toEqual(list.packages[0]);
});

it('hides every other case behind one identical 404', async () => {
  const texts = new Set<string>();
  for (const id of [...Object.values(hidden), foreign, uuid(), 'malformed'])
    texts.add(await gone(`packages/${id}`));
  expect(texts.size).toBe(1);
  expect(JSON.parse([...texts][0]!)).toMatchObject({ code: 'NOT_FOUND' });
  expect(await read(`packages/${foreign}?tenantId=${f.tb}`)).toMatchObject({ status: 404 });
});

it('shows a package again once its archived service or the package is restored', async () => {
  await status(svcBlocked, 'active');
  try {
    const list = portalPublicPackageListSchema.parse(body(await read('packages')));
    expect(list.packages.map((p) => p.id)).toContain(hidden.blocked);
  } finally {
    await status(svcBlocked, 'archived');
  }
  await gone(`packages/${hidden.blocked}`);
  await packageStatus(hidden.archived, 'active');
  expect(portalPublicPackageSchema.parse(body(await read(`packages/${hidden.archived}`))).id).toBe(
    hidden.archived,
  );
  await packageStatus(hidden.archived, 'archived');
  await gone(`packages/${hidden.archived}`);
});

it('omits the price key unless prices are shown and the package has one', async () => {
  await settings({ showPrices: false });
  const hiddenPrice = body(await read(`packages/${ok}`)) as Record<string, unknown>;
  expect('referencePriceVnd' in hiddenPrice).toBe(false);
  await settings({ showPrices: true });
  expect(body(await read(`packages/${ok}`))).toMatchObject({ referencePriceVnd: 900000 });
  await withTenant(f.ta, (tx) =>
    tx.execute(sql`UPDATE service_packages SET reference_price_vnd = NULL WHERE id = ${ok}::uuid`),
  );
  const noPrice = body(await read(`packages/${ok}`)) as Record<string, unknown>;
  expect('referencePriceVnd' in noPrice).toBe(false);
});

it('falls back to the internal description with phones masked and returns no image without storage', async () => {
  const dto = portalPublicPackageSchema.parse(body(await read(`packages/${ok}`)));
  expect(dto.description).not.toContain('0901 234 567');
  expect(dto.description).toContain('Internal text');
  expect(dto.imageUrl).toBeNull();
  await publish(ok, { publicDescription: 'Public wording' });
  expect(portalPublicPackageSchema.parse(body(await read(`packages/${ok}`))).description).toBe(
    'Public wording',
  );
});

it('orders items by service name, ignores tenant hints and gates on the portal switch', async () => {
  const dto = portalPublicPackageSchema.parse(body(await read(`packages/${ok}?tenantId=${f.tb}`)));
  expect(dto.items).toEqual([
    { serviceName: 'alpha service', sessionsIncluded: 5 },
    { serviceName: 'Zeta service', sessionsIncluded: 2 },
  ]);
  await settings({ enabled: false });
  for (const route of ['packages', `packages/${ok}`]) {
    const reply = await read(route);
    expect(reply.status).toBe(404);
    expect(JSON.parse(reply.text)).toMatchObject({ code: 'PORTAL_UNAVAILABLE' });
  }
});
