// S8-07a: real HTTP/RLS, permission and plan ordering, exact units and transactional audit.
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { createLogger } from '@spamkt/logger';
import { PLAN_FEATURE_INVENTORY, productPageSchema, productSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'mgrA' | 'doctor' | 'sale' | 'tech' | 'ownerB' | 'ownerC' | 'saleC';
let server: Server;
let ta: string;
let tb: string;
let tc: string;
const actors = {} as Record<Key, SignedIn>;
const logs: string[] = [];
const hosts: Record<string, string> = {};
const HOST = {
  a: `inv-${uuidv7()}.spa.localhost`,
  b: `inv-b-${uuidv7()}.spa.localhost`,
  c: `inv-c-${uuidv7()}.spa.localhost`,
};
const ROOT = '/inventory/products';
const suffix = () => uuidv7().slice(-12);
const body = (extra: Record<string, unknown> = {}) => ({
  code: `P-${suffix()}`,
  name: `Serum ${suffix()}`,
  kind: 'consumable',
  baseUnit: 'ml',
  ...extra,
});
const call = (key: Key, method: string, path = ROOT, payload?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'ownerB' ? HOST.b : key.endsWith('C') ? HOST.c : HOST.a}:${server.port}`,
    path,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    },
  );
async function created(extra: Record<string, unknown> = {}, key: Key = 'owner') {
  const reply = await call(key, 'POST', ROOT, body(extra));
  expect(reply.status, reply.text).toBe(201);
  expect(reply.headers['cache-control']).toBe('no-store');
  return productSchema.parse(json(reply.text));
}
async function get(id: string) {
  const reply = await call('owner', 'GET', `${ROOT}/${id}`);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return productSchema.parse(json(reply.text));
}
async function page(query = '', key: Key = 'owner') {
  const reply = await call(key, 'GET', `${ROOT}${query}`);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return productPageSchema.parse(json(reply.text));
}
const audits = (id: string) =>
  withTenant(
    ta,
    async (tx) =>
      (
        await tx.execute<{
          after: Record<string, unknown>;
          actorId: string;
          objectType: string;
        }>(sql`
    SELECT after, actor_id::text AS "actorId", object_type AS "objectType" FROM audit_logs
    WHERE action = 'inventory.product_changed' AND object_id = ${id}::uuid ORDER BY created_at, id`)
      ).rows,
  );
const priceAudits = (id: string) =>
  withTenant(
    ta,
    async (tx) =>
      (
        await tx.execute<{
          after: Record<string, unknown>;
          actorId: string;
          objectType: string;
        }>(sql`
    SELECT after, actor_id::text AS "actorId", object_type AS "objectType" FROM audit_logs
    WHERE action = 'inventory.product_price_changed' AND object_id = ${id}::uuid
    ORDER BY created_at, id`)
      ).rows,
  );
const writes = (id: string): [string, string, unknown?][] => [
  ['POST', ROOT, body()],
  ['PATCH', `${ROOT}/${id}`, { expectedVersion: 1, name: 'Changed' }],
  ['POST', `${ROOT}/${id}/archive`],
  ['POST', `${ROOT}/${id}/restore`],
];

beforeAll(async () => {
  [ta, tb, tc] = await Promise.all([createTestTenant(), createTestTenant(), createTestTenant()]);
  Object.assign(hosts, { [HOST.a]: ta, [HOST.b]: tb, [HOST.c]: tc });
  const inventoryPlan = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  const emptyPlan = await createTestPlan(3, 10, { features: [] });
  for (const tenantId of [ta, tb, tc]) {
    await insertSubscription(tenantId, {
      planId: tenantId === tc ? emptyPlan : inventoryPlan,
      branchQuota: 3,
      userQuota: 10,
    });
    const a = uuidv7();
    const b = uuidv7();
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values([
        { id: a, tenantId, name: 'Branch A' },
        { id: b, tenantId, name: 'Branch B' },
      ]),
    );
    const ids = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
    const assignments =
      tenantId === ta
        ? ([
            ['owner', 'owner'],
            ['mgrA', 'manager'],
            ['doctor', 'doctor'],
            ['sale', 'sale'],
            ['tech', 'technician'],
          ] as const)
        : tenantId === tb
          ? ([['ownerB', 'owner']] as const)
          : ([
              ['ownerC', 'owner'],
              ['saleC', 'sale'],
            ] as const);
    for (const [key, role] of assignments) {
      actors[key] = await signedIn(tenantId, `Staff ${key}`);
      await withTenant(tenantId, (tx) =>
        tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key].userId,
          roleId: ids[role],
          branchId: role === 'owner' ? null : a,
        }),
      );
    }
  }
  const app = await createApp(
    config,
    createLogger('warn', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? ta,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('inventory products', () => {
  it('four cases: readers see the tenant catalogue, denied users get 403, other tenants see 404', async () => {
    const p = await created({ units: [{ name: 'tube', factor: '5' }] });
    expect(p).toMatchObject({
      category: null,
      status: 'active',
      archivedAt: null,
      version: 1,
      units: [{ name: 'tube', factor: '5.000000' }],
      imageUrl: null,
      hasImage: false,
    });
    for (const key of ['owner', 'mgrA', 'doctor'] as const) {
      // S28-02b: every reader gets the two image fields and never the object key.
      const raw = (await call(key, 'GET', ROOT)).text;
      expect(raw).not.toContain('imageKey');
      expect((await page('', key)).items.map((i) => i.id)).toContain(p.id);
      const reply = await call(key, 'GET', `${ROOT}/${p.id}`);
      expect(reply.status, reply.text).toBe(200);
      if (key === 'doctor') {
        expect(json(reply.text)).not.toHaveProperty('salePriceVnd');
        const { salePriceVnd, ...withoutPrice } = p;
        expect(salePriceVnd).toBeNull();
        expect(productSchema.parse(json(reply.text))).toEqual(withoutPrice);
      } else {
        expect(productSchema.parse(json(reply.text))).toEqual(p);
      }
    }
    for (const key of ['sale', 'tech'] as const)
      for (const path of [ROOT, `${ROOT}/${p.id}`, `${ROOT}/bad`])
        expect(codeOf(await call(key, 'GET', path))).toBe('403 PERMISSION_DENIED');
    expect((await page('', 'ownerB')).items.map((i) => i.id)).not.toContain(p.id);
    for (const [method, path, payload] of writes(p.id).slice(1))
      expect(codeOf(await call('ownerB', method, path, payload))).toBe('404 NOT_FOUND');
    const missing = [];
    for (const [key, id] of [
      ['ownerB', p.id],
      ['owner', 'bad'],
      ['owner', uuidv7()],
    ] as const) {
      const reply = await call(key, 'GET', `${ROOT}/${id}`);
      expect(codeOf(reply)).toBe('404 NOT_FOUND');
      const problem = json(reply.text);
      delete problem.requestId;
      missing.push(problem);
    }
    expect(missing[1]).toEqual(missing[0]);
    expect(missing[2]).toEqual(missing[0]);
    for (const id of ['bad', uuidv7()])
      for (const [method, path, payload] of writes(id).slice(1))
        expect(codeOf(await call('owner', method, path, payload))).toBe('404 NOT_FOUND');
    expect(await get(p.id)).toEqual(p);
    expect(await audits(p.id)).toHaveLength(1);
  });

  it('requires manage all for every write before body validation and leaves rows and audit unchanged', async () => {
    const p = await created();
    const before = await audits(p.id);
    for (const key of ['mgrA', 'doctor', 'sale', 'tech'] as const)
      for (const [method, path] of writes(p.id))
        expect(
          codeOf(await call(key, method, path, { invalid: true })),
          `${key} ${method} ${path}`,
        ).toBe('403 PERMISSION_DENIED');
    expect(await get(p.id)).toEqual(p);
    expect(await audits(p.id)).toEqual(before);
  });

  it('checks function permissions before the plan and the plan before body or id validation', async () => {
    const routes: [string, string][] = [
      ['GET', `${ROOT}?status=bad`],
      ['GET', `${ROOT}/bad`],
      ...writes('bad').map(([m, p]): [string, string] => [m, p]),
    ];
    for (const [method, path] of routes) {
      expect(
        codeOf(
          await call('ownerC', method, path, method === 'GET' ? undefined : { invalid: true }),
        ),
      ).toBe('403 INVENTORY_DISABLED');
      expect(
        codeOf(await call('saleC', method, path, method === 'GET' ? undefined : { invalid: true })),
      ).toBe('403 PERMISSION_DENIED');
    }
  });

  it('reserves codes case insensitively even after archival, with independent tenant namespaces', async () => {
    const p = await created({ code: 'ABC-1' });
    expect(codeOf(await call('owner', 'POST', ROOT, body({ code: 'abc-1' })))).toBe(
      '409 PRODUCT_CODE_TAKEN',
    );
    expect((await call('owner', 'POST', `${ROOT}/${p.id}/archive`)).status).toBe(200);
    expect(codeOf(await call('owner', 'POST', ROOT, body({ code: 'abc-1' })))).toBe(
      '409 PRODUCT_CODE_TAKEN',
    );
    expect((await created({ code: 'ABC-1' }, 'ownerB')).code).toBe('ABC-1');
    expect(await audits(p.id)).toHaveLength(2);
  });

  it('validates final unit names, replaces units and preserves exact database factors', async () => {
    const p = await created({
      units: [
        { name: 'tube', factor: '5' },
        { name: 'box', factor: '50' },
      ],
    });
    const duplicateSets = [
      [
        { name: 'tube', factor: '5' },
        { name: 'TUBE', factor: '6' },
      ],
      [{ name: 'ML', factor: '5' }],
    ];
    for (const units of duplicateSets) {
      expect(codeOf(await call('owner', 'POST', ROOT, body({ units })))).toBe(
        '422 UNIT_NAME_DUPLICATE',
      );
      expect(
        codeOf(await call('owner', 'PATCH', `${ROOT}/${p.id}`, { expectedVersion: 1, units })),
      ).toBe('422 UNIT_NAME_DUPLICATE');
    }
    expect(
      codeOf(
        await call('owner', 'PATCH', `${ROOT}/${p.id}`, { expectedVersion: 1, baseUnit: 'TUBE' }),
      ),
    ).toBe('422 UNIT_NAME_DUPLICATE');
    for (const factor of ['0', '1.1234567']) {
      const units = [{ name: 'tube', factor }];
      expect(codeOf(await call('owner', 'POST', ROOT, body({ units })))).toBe('400 BAD_REQUEST');
      expect(
        codeOf(await call('owner', 'PATCH', `${ROOT}/${p.id}`, { expectedVersion: 1, units })),
      ).toBe('400 BAD_REQUEST');
    }
    expect(await get(p.id)).toEqual(p);
    expect(await audits(p.id)).toHaveLength(1);
    const reply = await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
      expectedVersion: 1,
      units: [{ name: 'bottle', factor: '10.25' }],
    });
    expect(reply.status, reply.text).toBe(200);
    expect(productSchema.parse(json(reply.text))).toMatchObject({
      version: 2,
      units: [{ name: 'bottle', factor: '10.250000' }],
    });
    expect((await get(p.id)).units).toHaveLength(1);
    const cleared = await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
      expectedVersion: 2,
      units: [],
    });
    expect(cleared.status, cleared.text).toBe(200);
    expect((await get(p.id)).units).toEqual([]);
    expect((await audits(p.id)).map((r) => r.after)).toEqual([
      { action: 'create', fields: ['code', 'name', 'kind', 'base_unit', 'units'] },
      { action: 'update', fields: ['units'] },
      { action: 'update', fields: ['units'] },
    ]);
  });

  it('rejects code and kind changes and stale versions; numeric unit no-ops do not bump or audit', async () => {
    const p = await created({
      units: [
        { name: 'tube', factor: '5' },
        { name: 'box', factor: '50' },
      ],
    });
    for (const patch of [{ kind: 'retail' }, { code: 'NEW' }])
      expect(
        codeOf(await call('owner', 'PATCH', `${ROOT}/${p.id}`, { expectedVersion: 1, ...patch })),
      ).toBe('400 BAD_REQUEST');
    for (const patch of [
      {},
      { name: p.name },
      {
        units: [
          { name: 'tube', factor: '05.0' },
          { name: 'box', factor: '50' },
        ],
      },
    ]) {
      const reply = await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
        expectedVersion: 1,
        ...patch,
      });
      expect(reply.status, reply.text).toBe(200);
      expect(productSchema.parse(json(reply.text))).toEqual(p);
    }
    expect(await audits(p.id)).toHaveLength(1);
    const reply = await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
      expectedVersion: 1,
      name: 'New name',
      category: 'Skin',
      baseUnit: 'g',
    });
    expect(reply.status, reply.text).toBe(200);
    expect(
      codeOf(
        await call('owner', 'PATCH', `${ROOT}/${p.id}`, { expectedVersion: 1, name: 'Stale' }),
      ),
    ).toBe('409 VERSION_CONFLICT');
    expect(await get(p.id)).toMatchObject({
      version: 2,
      name: 'New name',
      category: 'Skin',
      baseUnit: 'g',
    });
    expect((await audits(p.id)).map((r) => r.after)).toEqual([
      { action: 'create', fields: ['code', 'name', 'kind', 'base_unit', 'units'] },
      { action: 'update', fields: ['name', 'category', 'base_unit'] },
    ]);
  });

  it('archives and restores once each, filters status, and exposes no DELETE route', async () => {
    const p = await created();
    const archived = await call('owner', 'POST', `${ROOT}/${p.id}/archive`);
    expect(archived.status, archived.text).toBe(200);
    const gone = productSchema.parse(json(archived.text));
    expect(gone).toMatchObject({ status: 'archived', version: 2 });
    expect(gone.archivedAt).not.toBeNull();
    expect(
      productSchema.parse(json((await call('owner', 'POST', `${ROOT}/${p.id}/archive`)).text)),
    ).toEqual(gone);
    expect((await page()).items.map((i) => i.id)).not.toContain(p.id);
    expect((await page('?status=archived')).items.map((i) => i.id)).toContain(p.id);
    expect((await page('?status=all')).items.map((i) => i.id)).toContain(p.id);
    const restored = await call('owner', 'POST', `${ROOT}/${p.id}/restore`);
    expect(restored.status, restored.text).toBe(200);
    const live = productSchema.parse(json(restored.text));
    expect(live).toMatchObject({ status: 'active', version: 3, archivedAt: null });
    expect(
      productSchema.parse(json((await call('owner', 'POST', `${ROOT}/${p.id}/restore`)).text)),
    ).toEqual(live);
    expect(codeOf(await call('owner', 'DELETE', `${ROOT}/${p.id}`))).toBe('404 NOT_FOUND');
    expect((await audits(p.id)).map((r) => r.after)).toEqual([
      { action: 'create', fields: ['code', 'name', 'kind', 'base_unit'] },
      { action: 'archive', fields: ['status'] },
      { action: 'restore', fields: ['status'] },
    ]);
    expect(
      (await audits(p.id)).every(
        (r) => r.actorId === actors.owner.userId && r.objectType === 'product',
      ),
    ).toBe(true);
  });

  it('audits only column codes for every supplied create field, never business text', async () => {
    const marker = `PRIVATE-${suffix()}`;
    const p = await created({ name: marker, category: marker, units: [] });
    expect((await audits(p.id)).map((r) => r.after)).toEqual([
      { action: 'create', fields: ['code', 'name', 'category', 'kind', 'base_unit', 'units'] },
    ]);
    const reply = await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
      expectedVersion: 1,
      category: null,
    });
    expect(reply.status, reply.text).toBe(200);
    expect((await get(p.id)).category).toBeNull();
    expect((await audits(p.id)).map((r) => r.after)).toEqual([
      { action: 'create', fields: ['code', 'name', 'category', 'kind', 'base_unit', 'units'] },
      { action: 'update', fields: ['category'] },
    ]);
    expect(JSON.stringify(await audits(p.id))).not.toContain(marker);
    expect(logs.join('')).not.toContain(marker);
  });

  it('rolls back products, units and versions if the audit write fails', async () => {
    const code = `FAIL-${suffix()}`;
    const spy = vi.spyOn(server.app.get(AuditWriter), 'record');
    try {
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      expect(
        (await call('owner', 'POST', ROOT, body({ code, units: [{ name: 'tube', factor: '5' }] })))
          .status,
      ).toBe(500);
      expect(
        await withTenant(
          ta,
          async (tx) => (await tx.execute(sql`SELECT id FROM products WHERE code = ${code}`)).rows,
        ),
      ).toEqual([]);
      const p = await created({ units: [{ name: 'tube', factor: '5' }] });
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      expect(
        (
          await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
            expectedVersion: 1,
            name: 'Failed',
            units: [],
          })
        ).status,
      ).toBe(500);
      expect(await get(p.id)).toEqual(p);
      expect(await audits(p.id)).toHaveLength(1);
      expect(
        await withTenant(
          ta,
          async (tx) =>
            (
              await tx.execute(
                sql`SELECT id FROM product_units WHERE product_id NOT IN (SELECT id FROM products)`,
              )
            ).rows,
        ),
      ).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('paginates by lower(name), id without gaps or duplicates and rejects invalid cursors and filters', async () => {
    const marker = `Page-${suffix()}`;
    const products = [];
    for (let i = 0; i < 7; i++)
      products.push(await created({ name: `${marker}-${Math.floor(i / 2)}` }));
    const ids: string[] = [];
    let cursor: string | null = null;
    for (const count of [3, 3, 1]) {
      const result = await page(`?q=${marker}&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      expect(result.items).toHaveLength(count);
      ids.push(...result.items.map((p) => p.id));
      cursor = result.nextCursor;
      if (count === 3)
        expect(cursor).toBe(Buffer.from(result.items.at(-1)!.id).toString('base64url'));
    }
    expect(cursor).toBeNull();
    expect(new Set(ids).size).toBe(7);
    expect(ids).toEqual(
      products
        .sort(
          (a, b) =>
            a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id),
        )
        .map((p) => p.id),
    );
    const foreign = await created({}, 'ownerB');
    for (const query of [
      'cursor=zzz',
      `cursor=${Buffer.from(foreign.id).toString('base64url')}`,
      `cursor=${Buffer.from(uuidv7()).toString('base64url')}`,
      'limit=0',
      'limit=51',
      'limit=abc',
      'limit=1.5',
      'limit=1e1',
      'status=nope',
      'kind=nope',
    ])
      expect(codeOf(await call('owner', 'GET', `${ROOT}?${query}`)), query).toBe('400 BAD_REQUEST');
  });

  it('matches case insensitively in name or code and escapes percent, underscore and backslash', async () => {
    const marker = suffix();
    const literal = await created({ name: `MiXeD-${marker}%_\\`, kind: 'retail' });
    await created({ name: `mixed-${marker}XX`, kind: 'consumable' });
    for (const q of [`mixed-${marker}%`, `${marker}%_\\`, literal.code.toLowerCase()])
      expect((await page(`?q=${encodeURIComponent(q)}`)).items.map((p) => p.id)).toEqual([
        literal.id,
      ]);
    expect((await page(`?q=${marker}&kind=retail`)).items.map((p) => p.id)).toEqual([literal.id]);
    expect((await page(`?q=${marker}&kind=consumable`)).items).toHaveLength(1);
  });

  it('stores, updates, clears and audits retail sale prices while rejecting invalid values', async () => {
    const createdReply = await call(
      'owner',
      'POST',
      ROOT,
      body({ kind: 'retail', salePriceVnd: 150000 }),
    );
    expect(createdReply.status, createdReply.text).toBe(201);
    const createdBody = json(createdReply.text);
    expect(createdBody.salePriceVnd).toBe(150000);
    const p = productSchema.parse(createdBody);
    expect(p.salePriceVnd).toBe(150000);
    expect((await audits(p.id)).map((r) => r.after)).toEqual([
      {
        action: 'create',
        fields: ['code', 'name', 'kind', 'base_unit', 'sale_price_vnd'],
      },
    ]);
    expect(await priceAudits(p.id)).toEqual([
      {
        after: { fromVnd: null, toVnd: 150000 },
        actorId: actors.owner.userId,
        objectType: 'product',
      },
    ]);

    const updated = await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
      expectedVersion: 1,
      salePriceVnd: 200000,
    });
    expect(updated.status, updated.text).toBe(200);
    expect(productSchema.parse(json(updated.text))).toMatchObject({
      version: 2,
      salePriceVnd: 200000,
    });
    expect((await priceAudits(p.id)).map((r) => r.after)).toEqual([
      { fromVnd: null, toVnd: 150000 },
      { fromVnd: 150000, toVnd: 200000 },
    ]);
    const changed = await audits(p.id);
    expect(changed).toHaveLength(2);
    expect(changed[1]!.after).toEqual({ action: 'update', fields: ['sale_price_vnd'] });

    const unchanged = await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
      expectedVersion: 2,
      salePriceVnd: 200000,
    });
    expect(unchanged.status, unchanged.text).toBe(200);
    expect(productSchema.parse(json(unchanged.text))).toEqual(
      productSchema.parse(json(updated.text)),
    );
    expect(await audits(p.id)).toHaveLength(2);
    expect(await priceAudits(p.id)).toHaveLength(2);

    const cleared = await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
      expectedVersion: 2,
      salePriceVnd: null,
    });
    expect(cleared.status, cleared.text).toBe(200);
    expect(productSchema.parse(json(cleared.text))).toMatchObject({
      version: 3,
      salePriceVnd: null,
    });
    expect((await priceAudits(p.id)).map((r) => r.after)).toEqual([
      { fromVnd: null, toVnd: 150000 },
      { fromVnd: 150000, toVnd: 200000 },
      { fromVnd: 200000, toVnd: null },
    ]);

    const rejectedCode = `C-${suffix()}`;
    const rejected = await call(
      'owner',
      'POST',
      ROOT,
      body({ code: rejectedCode, salePriceVnd: 150000 }),
    );
    expect(codeOf(rejected)).toBe('422 SALE_PRICE_CONSUMABLE');
    expect(
      await withTenant(
        ta,
        async (tx) =>
          (
            await tx.execute<{ id: string }>(
              sql`SELECT id FROM products WHERE code = ${rejectedCode}`,
            )
          ).rows,
      ),
    ).toEqual([]);
    const consumable = await created({ salePriceVnd: null });
    expect(consumable.salePriceVnd).toBeNull();
    expect((await audits(consumable.id)).map((r) => r.after)).toEqual([
      { action: 'create', fields: ['code', 'name', 'kind', 'base_unit'] },
    ]);
    expect(
      codeOf(
        await call('owner', 'PATCH', `${ROOT}/${consumable.id}`, {
          expectedVersion: 1,
          salePriceVnd: 1,
        }),
      ),
    ).toBe('422 SALE_PRICE_CONSUMABLE');
    expect(await get(consumable.id)).toEqual(consumable);
    expect(await priceAudits(consumable.id)).toEqual([]);

    for (const salePriceVnd of [-1, 1.5, '10', 2147483648])
      expect(
        codeOf(
          await call('owner', 'PATCH', `${ROOT}/${p.id}`, { expectedVersion: 3, salePriceVnd }),
        ),
        String(salePriceVnd),
      ).toBe('400 BAD_REQUEST');
    expect(await get(p.id)).toMatchObject({ version: 3, salePriceVnd: null });
    expect(await priceAudits(p.id)).toHaveLength(3);

    const cap = await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
      expectedVersion: 3,
      salePriceVnd: 2147483647,
    });
    expect(cap.status, cap.text).toBe(200);
    expect(productSchema.parse(json(cap.text))).toMatchObject({
      version: 4,
      salePriceVnd: 2147483647,
    });

    const auditCount = (await audits(p.id)).length;
    const priceCount = (await priceAudits(p.id)).length;
    expect(
      codeOf(
        await call('owner', 'PATCH', `${ROOT}/${p.id}`, {
          expectedVersion: 3,
          salePriceVnd: 1,
        }),
      ),
    ).toBe('409 VERSION_CONFLICT');
    expect(await get(p.id)).toMatchObject({ version: 4, salePriceVnd: 2147483647 });
    expect(await audits(p.id)).toHaveLength(auditCount);
    expect(await priceAudits(p.id)).toHaveLength(priceCount);
  });

  it('exposes retail sale prices only to inventory.manage holders across tenants', async () => {
    const p = await created({ kind: 'retail', salePriceVnd: 150000 });
    expect(
      codeOf(
        await call('mgrA', 'PATCH', `${ROOT}/${p.id}`, {
          expectedVersion: 1,
          salePriceVnd: 1,
        }),
      ),
    ).toBe('403 PERMISSION_DENIED');
    const managerDetail = await call('mgrA', 'GET', `${ROOT}/${p.id}`);
    expect(managerDetail.status, managerDetail.text).toBe(200);
    expect(json(managerDetail.text)).toHaveProperty('salePriceVnd', 150000);
    const managerList = json(
      (await call('mgrA', 'GET', `${ROOT}?q=${encodeURIComponent(p.code)}`)).text,
    ) as { items: Record<string, unknown>[] };
    expect(managerList.items).toEqual([
      expect.objectContaining({ id: p.id, salePriceVnd: 150000 }),
    ]);

    const doctorDetail = await call('doctor', 'GET', `${ROOT}/${p.id}`);
    expect(doctorDetail.status, doctorDetail.text).toBe(200);
    expect(json(doctorDetail.text)).not.toHaveProperty('salePriceVnd');
    const doctorList = json(
      (await call('doctor', 'GET', `${ROOT}?q=${encodeURIComponent(p.code)}`)).text,
    ) as { items: Record<string, unknown>[] };
    expect(doctorList.items).toHaveLength(1);
    expect(doctorList.items[0]).not.toHaveProperty('salePriceVnd');

    for (const path of [ROOT, `${ROOT}/${p.id}`])
      expect(codeOf(await call('tech', 'GET', path))).toBe('403 PERMISSION_DENIED');

    const foreign = await created({ kind: 'retail', salePriceVnd: 5000 }, 'ownerB');
    expect(foreign.salePriceVnd).toBe(5000);
    expect(
      codeOf(
        await call('owner', 'PATCH', `${ROOT}/${foreign.id}`, {
          expectedVersion: 1,
          salePriceVnd: 1,
        }),
      ),
    ).toBe('404 NOT_FOUND');
    expect((await page(`?q=${encodeURIComponent(foreign.code)}`)).items).toEqual([]);
  });

  it('serves page one of 2,000 products below 300 ms p95', async () => {
    const marker = `Perf-${suffix()}`;
    const ids = Array.from({ length: 2000 }, () => uuidv7());
    await withTenant(ta, (tx) =>
      tx.execute(sql`
      INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
      SELECT (${sql.param(ids)}::uuid[])[n], current_setting('app.tenant_id')::uuid, ${marker} || n,
        ${marker} || lpad(n::text, 4, '0'), 'consumable', 'ml', ${actors.owner.userId}::uuid
      FROM generate_series(1, 2000) n`),
    );
    const times: number[] = [];
    for (let i = 0; i < 30; i++) {
      const start = performance.now();
      const result = await page();
      times.push(performance.now() - start);
      expect(result.items).toHaveLength(50);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
    console.info(`inventory products page-one p95: ${p95.toFixed(1)} ms (n=30, products=2000+)`);
    expect(p95).toBeLessThan(300);
  }, 60_000);
});
