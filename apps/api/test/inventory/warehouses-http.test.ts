// S8-07b: warehouse coverage, tenant isolation, archive rules and transactional audit over HTTP.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  type EffectivePermissions,
  PLAN_FEATURE_INVENTORY,
  warehousePageSchema,
  warehouseSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { coverageOf, covers } from '../../src/modules/inventory/inventory-access.js';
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

type Key = 'owner' | 'mgrA' | 'mgrB' | 'doctor' | 'sale' | 'tech' | 'ownerB' | 'ownerC' | 'saleC';
let server: Server;
let ta: string;
let tb: string;
let tc: string;
let branchA: string;
let branchB: string;
let foreignBranch: string;
const actors = {} as Record<Key, SignedIn>;
const hosts: Record<string, string> = {};
const HOST = {
  a: `wh-${uuidv7()}.spa.localhost`,
  b: `wh-b-${uuidv7()}.spa.localhost`,
  c: `wh-c-${uuidv7()}.spa.localhost`,
};
const ROOT = '/inventory/warehouses';
const suffix = () => uuidv7().slice(-12);
const body = (extra: Record<string, unknown> = {}) => ({
  name: `Warehouse ${suffix()}`,
  branchId: branchA,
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
const stockDocument = (
  warehouseId: string,
  productId: string,
  kind: 'receipt' | 'disposal',
  quantity: string,
) =>
  send(server.port, 'POST', `${HOST.a}:${server.port}`, '/inventory/documents', {
    lines: [
      ['authorization', `Bearer ${actors.owner.token}`],
      ['Idempotency-Key', uuidv7()],
    ],
    body: JSON.stringify({
      kind,
      warehouseId,
      lines: [{ productId, enteredUnit: 'ea', enteredQuantity: quantity, lotCode: 'WAREHOUSE' }],
    }),
  });
async function created(extra: Record<string, unknown> = {}, key: Key = 'owner') {
  const reply = await call(key, 'POST', ROOT, body(extra));
  expect(reply.status, reply.text).toBe(201);
  expect(reply.headers['cache-control']).toBe('no-store');
  return warehouseSchema.parse(json(reply.text));
}
async function page(query = '', key: Key = 'owner') {
  const reply = await call(key, 'GET', `${ROOT}${query}`);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return warehousePageSchema.parse(json(reply.text));
}
async function stored(id: string) {
  const row = (await page('?status=all')).items.find((w) => w.id === id);
  expect(row).toBeDefined();
  return row!;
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
        }>(sql`SELECT after, actor_id::text AS "actorId", object_type AS "objectType" FROM audit_logs
  WHERE action = 'inventory.warehouse_changed' AND object_id = ${id}::uuid ORDER BY created_at, id`)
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
    if (tenantId === ta) {
      branchA = a;
      branchB = b;
    }
    if (tenantId === tb) foreignBranch = a;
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
            ['mgrB', 'manager'],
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
          branchId: role === 'owner' ? null : key === 'mgrB' ? b : a,
        }),
      );
    }
  }
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: {
      resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? ta,
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('inventory coverage', () => {
  it('unions permission branches case insensitively and keeps manage coverage separate from view', () => {
    const p: EffectivePermissions = {
      isOwner: false,
      permissions: {
        'inventory.view': {
          all: false,
          branchIds: [branchA.toUpperCase(), branchB],
          assigned: false,
          own: false,
        },
        'inventory.manage': { all: false, branchIds: [branchA], assigned: false, own: false },
      },
    };
    const cov = coverageOf(p, ['inventory.view', 'inventory.manage']);
    expect(new Set(cov.branchIds)).toEqual(new Set([branchA, branchB]));
    expect(cov.all).toBe(false);
    expect(covers(cov, branchA.toUpperCase())).toBe(true);
    expect(covers(cov, null)).toBe(false);
    expect(covers(cov, foreignBranch)).toBe(false);
    expect(covers(coverageOf(p, ['inventory.manage']), branchB)).toBe(false);
    p.permissions['inventory.view'] = { all: true, branchIds: [], assigned: false, own: false };
    expect(covers(coverageOf(p, ['inventory.view', 'inventory.manage']), null)).toBe(true);
  });
  it.each([null, '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6b'])(
    'fails closed without any coverage for %s',
    (id) => {
      expect(
        covers(coverageOf({ isOwner: false, permissions: {} }, ['inventory.manage']), id),
      ).toBe(false);
    },
  );
});

describe('inventory warehouses', () => {
  it('four cases: readers see covered warehouses, denied users get 403 and foreign tenants see 404', async () => {
    const central = await created({ branchId: null });
    const a = await created();
    const b = await created({ branchId: branchB });
    expect(central).toMatchObject({
      branchId: null,
      isDefault: false,
      status: 'active',
      archivedAt: null,
      version: 1,
    });
    for (const key of ['owner', 'doctor'] as const)
      expect(new Set((await page('', key)).items.map((w) => w.id))).toEqual(
        new Set([central.id, a.id, b.id]),
      );
    expect((await page('', 'mgrA')).items.map((w) => w.id)).toEqual([a.id]);
    expect((await page('', 'mgrB')).items.map((w) => w.id)).toEqual([b.id]);
    expect((await page(`?branchId=${branchA.toUpperCase()}`)).items.map((w) => w.id)).toEqual([
      a.id,
    ]);
    expect((await page(`?branchId=${branchB}`, 'mgrA')).items).toEqual([]);
    for (const key of ['sale', 'tech'] as const)
      expect(codeOf(await call(key, 'GET'))).toBe('403 PERMISSION_DENIED');
    expect((await page('', 'ownerB')).items).toEqual([]);
    for (const w of [central, a, b])
      for (const [method, path, payload] of writes(w.id).slice(1))
        expect(codeOf(await call('ownerB', method, path, payload))).toBe('404 NOT_FOUND');
    expect((await page(`?branchId=${foreignBranch}`)).items).toEqual([]);
    expect(codeOf(await call('owner', 'POST', ROOT, body({ branchId: foreignBranch })))).toBe(
      '404 NOT_FOUND',
    );
    const own = await created({ branchId: branchA.toUpperCase() }, 'mgrA');
    expect((await page('', 'mgrA')).items.map((w) => w.id)).toContain(own.id);
    expect((await page('', 'mgrB')).items.map((w) => w.id)).not.toContain(own.id);
    expect(codeOf(await call('owner', 'GET', `${ROOT}/${a.id}`))).toBe('404 NOT_FOUND');
  });

  it('returns 404 for managers writing another branch or central, but permits their own branch', async () => {
    const a = await created({}, 'mgrA');
    const b = await created({ branchId: branchB });
    const central = await created({ branchId: null });
    for (const branchId of [branchB, null])
      expect(codeOf(await call('mgrA', 'POST', ROOT, body({ branchId })))).toBe('404 NOT_FOUND');
    for (const w of [b, central]) {
      for (const [method, path, payload] of writes(w.id).slice(1))
        expect(codeOf(await call('mgrA', method, path, payload))).toBe('404 NOT_FOUND');
      expect(await stored(w.id)).toEqual(w);
      expect(await audits(w.id)).toHaveLength(1);
    }
    const changed = await call('mgrA', 'PATCH', `${ROOT}/${a.id}`, {
      expectedVersion: 1,
      name: `Changed-${suffix()}`,
    });
    expect(changed.status, changed.text).toBe(200);
    for (const action of ['archive', 'restore']) {
      const reply = await call('mgrA', 'POST', `${ROOT}/${a.id}/${action}`);
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
    }
    expect(await stored(a.id)).toMatchObject({ status: 'active', version: 4 });
    expect((await audits(a.id)).map((r) => r.after)).toEqual([
      { action: 'create', branchId: branchA },
      { action: 'update', branchId: branchA },
      { action: 'archive', branchId: branchA },
      { action: 'restore', branchId: branchA },
    ]);
    expect((await audits(a.id)).every((r) => r.actorId === actors.mgrA.userId)).toBe(true);
    expect(
      codeOf(
        await call('mgrB', 'PATCH', `${ROOT}/${a.id}`, { expectedVersion: 4, name: 'Denied' }),
      ),
    ).toBe('404 NOT_FOUND');
    for (const id of ['bad', uuidv7()])
      for (const [method, path, payload] of writes(id).slice(1))
        expect(codeOf(await call('owner', method, path, payload))).toBe('404 NOT_FOUND');
  });

  it('requires manage on every write before parsing even when the reader has view all', async () => {
    const w = await created();
    for (const key of ['doctor', 'sale', 'tech'] as const)
      for (const [method, path] of writes(w.id))
        expect(codeOf(await call(key, method, path, { invalid: true })), `${key} ${path}`).toBe(
          '403 PERMISSION_DENIED',
        );
    expect(await stored(w.id)).toEqual(w);
    expect(await audits(w.id)).toHaveLength(1);
  });

  it('checks permissions before the plan and the plan before request parsing on every route', async () => {
    const routes: [string, string][] = [
      ['GET', `${ROOT}?status=bad&branchId=bad`],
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

  it('reserves names case insensitively per branch, including archived warehouses', async () => {
    const name = `Duplicate-${suffix()}`;
    const w = await created({ name });
    expect(codeOf(await call('owner', 'POST', ROOT, body({ name: name.toUpperCase() })))).toBe(
      '409 WAREHOUSE_NAME_TAKEN',
    );
    await created({ name, branchId: branchB });
    await created({ name, branchId: null });
    expect(
      codeOf(await call('owner', 'POST', ROOT, body({ name: name.toUpperCase(), branchId: null }))),
    ).toBe('409 WAREHOUSE_NAME_TAKEN');
    await created({ name, branchId: foreignBranch }, 'ownerB');
    const other = await created();
    expect(
      codeOf(
        await call('owner', 'PATCH', `${ROOT}/${other.id}`, {
          expectedVersion: 1,
          name: name.toUpperCase(),
        }),
      ),
    ).toBe('409 WAREHOUSE_NAME_TAKEN');
    expect(await stored(other.id)).toEqual(other);
    expect((await call('owner', 'POST', `${ROOT}/${w.id}/archive`)).status).toBe(200);
    expect(codeOf(await call('owner', 'POST', ROOT, body({ name })))).toBe(
      '409 WAREHOUSE_NAME_TAKEN',
    );
    expect(await audits(w.id)).toHaveLength(2);
  });

  it('rejects stale versions and immutable fields while same-name writes are no-ops', async () => {
    const w = await created();
    for (const extra of [{ branchId: branchB }, { isDefault: true }])
      expect(
        codeOf(
          await call('owner', 'PATCH', `${ROOT}/${w.id}`, {
            expectedVersion: 1,
            name: w.name,
            ...extra,
          }),
        ),
      ).toBe('400 BAD_REQUEST');
    expect(codeOf(await call('owner', 'POST', ROOT, { name: 'Missing branch' }))).toBe(
      '400 BAD_REQUEST',
    );
    const noop = await call('owner', 'PATCH', `${ROOT}/${w.id}`, {
      expectedVersion: 1,
      name: w.name,
    });
    expect(noop.status, noop.text).toBe(200);
    expect(warehouseSchema.parse(json(noop.text))).toEqual(w);
    expect(await audits(w.id)).toHaveLength(1);
    const name = `Renamed-${suffix()}`;
    const reply = await call('owner', 'PATCH', `${ROOT}/${w.id}`, { expectedVersion: 1, name });
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(await stored(w.id)).toMatchObject({ version: 2, name });
    expect(
      codeOf(await call('owner', 'PATCH', `${ROOT}/${w.id}`, { expectedVersion: 1, name })),
    ).toBe('409 VERSION_CONFLICT');
    expect(await audits(w.id)).toHaveLength(2);
  });

  it('rejects creating or restoring warehouses in an archived branch', async () => {
    const id = uuidv7();
    await withTenant(ta, (tx) =>
      tx.insert(branches).values({
        id,
        tenantId: ta,
        name: 'Archived branch',
        status: 'archived',
        archivedAt: new Date(),
      }),
    );
    expect(codeOf(await call('owner', 'POST', ROOT, body({ branchId: id })))).toBe(
      '422 BRANCH_ARCHIVED',
    );
    const warehouseId = uuidv7();
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name, status, archived_at)
      VALUES (${warehouseId}::uuid, current_setting('app.tenant_id')::uuid, ${id}::uuid, 'Archived warehouse', 'archived', now())`),
    );
    const before = await stored(warehouseId);
    expect(codeOf(await call('owner', 'POST', `${ROOT}/${warehouseId}/restore`))).toBe(
      '422 BRANCH_ARCHIVED',
    );
    expect(await stored(warehouseId)).toEqual(before);
    expect(await audits(warehouseId)).toEqual([]);
  });

  it('archives and restores idempotently, clears the default and audits only action and branch id', async () => {
    const w = await created();
    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE warehouses SET is_default = true WHERE id = ${w.id}::uuid`),
    );
    expect((await stored(w.id)).isDefault).toBe(true);
    const reply = await call('owner', 'POST', `${ROOT}/${w.id}/archive`);
    expect(reply.status, reply.text).toBe(200);
    const gone = warehouseSchema.parse(json(reply.text));
    expect(gone).toMatchObject({ status: 'archived', isDefault: false, version: 2 });
    expect(gone.archivedAt).toMatch(/Z$/);
    expect(
      warehouseSchema.parse(json((await call('owner', 'POST', `${ROOT}/${w.id}/archive`)).text)),
    ).toEqual(gone);
    expect((await page()).items.map((i) => i.id)).not.toContain(w.id);
    expect((await page('?status=archived')).items.map((i) => i.id)).toContain(w.id);
    const restored = await call('owner', 'POST', `${ROOT}/${w.id}/restore`);
    expect(restored.status, restored.text).toBe(200);
    const live = warehouseSchema.parse(json(restored.text));
    expect(live).toMatchObject({
      status: 'active',
      archivedAt: null,
      isDefault: false,
      version: 3,
    });
    expect(
      warehouseSchema.parse(json((await call('owner', 'POST', `${ROOT}/${w.id}/restore`)).text)),
    ).toEqual(live);
    expect((await audits(w.id)).map((r) => r.after)).toEqual([
      { action: 'create', branchId: branchA },
      { action: 'archive', branchId: branchA },
      { action: 'restore', branchId: branchA },
    ]);
    expect(
      (await audits(w.id)).every(
        (r) => r.actorId === actors.owner.userId && r.objectType === 'warehouse',
      ),
    ).toBe(true);
    const central = await created({ branchId: null });
    for (const action of ['archive', 'restore'])
      expect((await call('owner', 'POST', `${ROOT}/${central.id}/${action}`)).status).toBe(200);
    expect((await audits(central.id)).map((r) => r.after)).toEqual([
      { action: 'create', branchId: null },
      { action: 'archive', branchId: null },
      { action: 'restore', branchId: null },
    ]);
    expect(codeOf(await call('owner', 'DELETE', `${ROOT}/${w.id}`))).toBe('404 NOT_FOUND');
  });

  it('refuses to archive a warehouse with stock and permits it after the balance reaches zero', async () => {
    const w = await created();
    const productId = uuidv7();
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
        VALUES (${productId}::uuid, current_setting('app.tenant_id')::uuid, ${`P-${suffix()}`}, 'Warehouse stock test', 'consumable', 'ea', ${actors.owner.userId}::uuid)`),
    );
    const receipt = await stockDocument(w.id, productId, 'receipt', '3');
    expect(receipt.status, receipt.text).toBe(201);
    expect(codeOf(await call('owner', 'POST', `${ROOT}/${w.id}/archive`))).toBe(
      '409 WAREHOUSE_NOT_EMPTY',
    );
    expect((await stored(w.id)).status).toBe('active');
    const disposal = await stockDocument(w.id, productId, 'disposal', '3');
    expect(disposal.status, disposal.text).toBe(201);
    expect((await call('owner', 'POST', `${ROOT}/${w.id}/archive`)).status).toBe(200);
    expect(codeOf(await stockDocument(w.id, productId, 'receipt', '1'))).toBe(
      '422 WAREHOUSE_ARCHIVED',
    );
  });

  it('rolls back warehouse creation, names, versions and status on audit failure', async () => {
    const spy = vi.spyOn(server.app.get(AuditWriter), 'record');
    try {
      const name = `FAIL-${suffix()}`;
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      expect((await call('owner', 'POST', ROOT, body({ name }))).status).toBe(500);
      expect(
        await withTenant(
          ta,
          async (tx) =>
            (await tx.execute(sql`SELECT id FROM warehouses WHERE name = ${name}`)).rows,
        ),
      ).toEqual([]);
      const initial = await created();
      await withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE warehouses SET is_default = true WHERE id = ${initial.id}::uuid`),
      );
      const w = await stored(initial.id);
      for (const [method, path, payload] of writes(w.id).slice(1, 3)) {
        spy.mockRejectedValueOnce(new Error('INJECTED'));
        expect((await call('owner', method, path, payload)).status).toBe(500);
        expect(await stored(w.id)).toEqual(w);
        expect(await audits(w.id)).toHaveLength(1);
      }
      expect((await call('owner', 'POST', `${ROOT}/${w.id}/archive`)).status).toBe(200);
      const archived = await stored(w.id);
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      expect((await call('owner', 'POST', `${ROOT}/${w.id}/restore`)).status).toBe(500);
      expect(await stored(w.id)).toEqual(archived);
      expect(await audits(w.id)).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('paginates seven warehouses at limit three and rejects invalid or uncovered cursors', async () => {
    const id = uuidv7();
    await withTenant(ta, (tx) =>
      tx.insert(branches).values({ id, tenantId: ta, name: 'Paging branch' }),
    );
    const warehouses = [];
    for (let i = 0; i < 7; i++) warehouses.push(await created({ branchId: id, name: `Page-${i}` }));
    const ids: string[] = [];
    let cursor: string | null = null;
    for (const count of [3, 3, 1]) {
      const result = await page(`?branchId=${id}&limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      expect(result.items).toHaveLength(count);
      ids.push(...result.items.map((w) => w.id));
      cursor = result.nextCursor;
      if (count === 3)
        expect(cursor).toBe(Buffer.from(result.items.at(-1)!.id).toString('base64url'));
    }
    expect(cursor).toBeNull();
    expect(new Set(ids).size).toBe(7);
    expect(ids).toEqual(warehouses.map((w) => w.id));
    const foreign = await created({ branchId: foreignBranch }, 'ownerB');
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
      'branchId=bad',
    ])
      expect(codeOf(await call('owner', 'GET', `${ROOT}?${query}`)), query).toBe('400 BAD_REQUEST');
    for (const w of [warehouses[0]!, await created({ branchId: null })])
      expect(
        codeOf(
          await call('mgrA', 'GET', `${ROOT}?cursor=${Buffer.from(w.id).toString('base64url')}`),
        ),
      ).toBe('400 BAD_REQUEST');
  });
});
