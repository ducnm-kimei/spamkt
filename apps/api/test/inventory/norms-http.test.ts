// S8-07c: real HTTP/RLS, scope, optimistic replacement, product locks and transactional audit.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { PLAN_FEATURE_INVENTORY, normSetSchema, productSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app.module.js';
import {
  branches,
  rolePermissions,
  roles,
  services,
  userBranchRoles,
} from '../../src/db/schema/index.js';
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

type Key =
  | 'owner'
  | 'mgrA'
  | 'doctor'
  | 'sale'
  | 'tech'
  | 'ownerB'
  | 'ownerC'
  | 'saleC'
  | 'inventoryReader'
  | 'branchReader'
  | 'revokedReader'
  | 'inventoryReaderC';
let server: Server;
let ta: string;
let tb: string;
let tc: string;
let svcA: string;
let svcA2: string;
let svcB: string;
let consA: string;
let consA2: string;
let retailA: string;
let archA: string;
let consB: string;
let revocableRoleId: string;
const actors = {} as Record<Key, SignedIn>;
const logs: string[] = [];
const hosts: Record<string, string> = {};
const HOST = {
  a: `norm-${uuidv7()}.spa.localhost`,
  b: `norm-b-${uuidv7()}.spa.localhost`,
  c: `norm-c-${uuidv7()}.spa.localhost`,
};
const ROOT = '/inventory/services';
const inventoryServicesSchema = z.strictObject({
  items: z.array(
    z.strictObject({ id: z.uuid(), name: z.string(), status: z.enum(['active', 'archived']) }),
  ),
  nextCursor: z.uuid().nullable(),
});
const suffix = () => uuidv7().slice(-12);
const productBody = (extra: Record<string, unknown> = {}) => ({
  code: `N-${suffix()}`,
  name: `Norm product ${suffix()}`,
  kind: 'consumable',
  baseUnit: 'ml',
  ...extra,
});
const call = (key: Key, method: string, path: string, payload?: unknown) =>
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
const pathOf = (serviceId: string) => `${ROOT}/${serviceId}/norms`;
const line = (productId: string, quantity = '5') => ({ productId, quantity });
const body = (expectedVersion: number, lines: { productId: string; quantity: string }[]) => ({
  expectedVersion,
  lines,
});
async function createProduct(extra: Record<string, unknown> = {}, key: Key = 'owner') {
  const reply = await call(key, 'POST', '/inventory/products', productBody(extra));
  expect(reply.status, reply.text).toBe(201);
  return productSchema.parse(json(reply.text));
}
async function serviceId(tenantId = ta) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.insert(services).values({
      id,
      tenantId,
      name: `Norm service ${id.slice(-8)}`,
      durationMinutes: 60,
    }),
  );
  return id;
}
async function getNorms(id: string, key: Key = 'owner') {
  const reply = await call(key, 'GET', pathOf(id));
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return normSetSchema.parse(json(reply.text));
}
async function listServices(key: Key = 'inventoryReader', query = '') {
  const reply = await call(key, 'GET', `${ROOT}${query}`);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return inventoryServicesSchema.parse(json(reply.text));
}
async function audits(id: string) {
  return withTenant(
    ta,
    async (tx) =>
      (
        await tx.execute<{
          action: string;
          after: Record<string, unknown>;
          objectId: string;
        }>(sql`SELECT action, after, object_id::text AS "objectId" FROM audit_logs
        WHERE action = 'inventory.norms_replaced' AND object_id = ${id}::uuid
        ORDER BY created_at, id`)
      ).rows,
  );
}
async function normRowCount(id: string) {
  return withTenant(ta, async (tx) => {
    const rows = await tx.execute<{ sets: number; lines: number }>(sql`
      SELECT (SELECT count(*)::int FROM service_material_norm_sets WHERE service_id = ${id}::uuid) AS sets,
        (SELECT count(*)::int FROM service_material_norms WHERE service_id = ${id}::uuid) AS lines`);
    return rows.rows[0]!;
  });
}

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
    const branchId = uuidv7();
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values({ id: branchId, tenantId, name: 'Norm branch' }),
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
          branchId: role === 'owner' ? null : branchId,
        }),
      );
    }
    const readers =
      tenantId === ta
        ? ([
            ['inventoryReader', 'all'],
            ['branchReader', 'branch'],
            ['revokedReader', 'all'],
          ] as const)
        : tenantId === tc
          ? ([['inventoryReaderC', 'all']] as const)
          : [];
    for (const [key, scope] of readers) {
      actors[key] = await signedIn(tenantId, `Inventory staff ${key}`);
      const roleId = uuidv7();
      await withTenant(tenantId, async (tx) => {
        await tx.execute(sql`SELECT public.rbac_revision_lock_current()`);
        await tx.insert(roles).values({ id: roleId, tenantId, name: `Inventory only ${key}` });
        await tx.insert(rolePermissions).values({
          tenantId,
          roleId,
          permissionKey: 'inventory.view',
          scope,
        });
        await tx.insert(userBranchRoles).values({
          tenantId,
          roleId,
          userId: actors[key].userId,
          branchId: scope === 'branch' ? branchId : null,
        });
      });
      if (key === 'revokedReader') revocableRoleId = roleId;
    }
  }
  const app = await createApp(
    config,
    createLogger('warn', { write: (entry: string) => void logs.push(entry) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? ta,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };

  svcA = await serviceId();
  svcA2 = await serviceId();
  svcB = await serviceId(tb);
  consA = (await createProduct()).id;
  consA2 = (await createProduct()).id;
  retailA = (await createProduct({ kind: 'retail' })).id;
  archA = (await createProduct()).id;
  expect((await call('owner', 'POST', `/inventory/products/${archA}/archive`)).status).toBe(200);
  consB = (await createProduct({}, 'ownerB')).id;
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('inventory service selector', () => {
  it('allows inventory.view alone while retaining the booking catalog authority and norm URLs', async () => {
    const page = await listServices();
    expect(page.items).toEqual(
      expect.arrayContaining([
        { id: svcA, name: `Norm service ${svcA.slice(-8)}`, status: 'active' },
        { id: svcA2, name: `Norm service ${svcA2.slice(-8)}`, status: 'active' },
      ]),
    );
    expect(codeOf(await call('inventoryReader', 'GET', '/services'))).toBe('403 PERMISSION_DENIED');
    expect(await getNorms(svcA, 'inventoryReader')).toEqual({
      serviceId: svcA,
      version: 0,
      lines: [],
    });
    expect(codeOf(await call('inventoryReader', 'PUT', pathOf(svcA), body(0, [])))).toBe(
      '403 PERMISSION_DENIED',
    );
  });

  it('intentionally exposes the global tenant catalog to a branch inventory reader without branch offers', async () => {
    const page = await listServices('branchReader');
    expect(page).toEqual(await listServices('owner'));
    expect(page.items.map((item) => item.id)).toEqual(expect.arrayContaining([svcA, svcA2]));
    expect(await getNorms(svcA, 'branchReader')).toEqual(await getNorms(svcA));
  });

  it.each(['sale', 'tech', 'saleC'] as const)(
    'denies %s without inventory permission before package and query validation',
    async (key) => {
      expect(codeOf(await call(key, 'GET', `${ROOT}?limit=0`))).toBe('403 PERMISSION_DENIED');
    },
  );

  it.each(['ownerC', 'inventoryReaderC'] as const)(
    'denies %s without the inventory package before query validation',
    async (key) => {
      expect(codeOf(await call(key, 'GET', `${ROOT}?limit=0`))).toBe('403 INVENTORY_DISABLED');
    },
  );

  it('rechecks a revoked inventory grant for an already authenticated reader', async () => {
    await listServices('revokedReader');
    await withTenant(ta, async (tx) => {
      await tx.execute(sql`SELECT public.rbac_revision_lock_current()`);
      await tx.execute(sql`DELETE FROM role_permissions
        WHERE role_id = ${revocableRoleId}::uuid AND permission_key = 'inventory.view'`);
    });
    expect(codeOf(await call('revokedReader', 'GET', ROOT))).toBe('403 PERMISSION_DENIED');
  });

  it('isolates tenant catalogs and returns 404 for a foreign service at the existing norm URL', async () => {
    const page = await listServices('ownerB');
    expect(page).toEqual({
      items: [{ id: svcB, name: `Norm service ${svcB.slice(-8)}`, status: 'active' }],
      nextCursor: null,
    });
    expect((await listServices()).items.map((item) => item.id)).not.toContain(svcB);
    expect(codeOf(await call('inventoryReader', 'GET', pathOf(svcB)))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('ownerB', 'GET', pathOf(svcA)))).toBe('404 NOT_FOUND');
  });

  it('searches trimmed case-insensitive substrings including archived services without booking fields', async () => {
    const marker = `Selector-${suffix()}`;
    const activeId = uuidv7();
    const archivedId = uuidv7();
    const items = [
      { id: activeId, name: `Before ${marker} after`, status: 'active' as const },
      {
        id: archivedId,
        name: `Before ${marker.toUpperCase()} archived`,
        status: 'archived' as const,
      },
    ].sort((a, b) => a.id.localeCompare(b.id));
    await withTenant(ta, (tx) =>
      tx.insert(services).values(
        items.map((item) => ({
          ...item,
          tenantId: ta,
          durationMinutes: 60,
          priceVnd: 123456,
          description: 'Booking-only detail',
          archivedAt: item.status === 'archived' ? new Date() : null,
        })),
      ),
    );
    const query = encodeURIComponent(` ${marker.toLowerCase()} `);
    expect(await listServices('inventoryReader', `?q=${query}`)).toEqual({
      items,
      nextCursor: null,
    });
  });

  it('returns an empty page for no matches and accepts a 120-character query after trimming', async () => {
    const query = encodeURIComponent(` ${'x'.repeat(120)} `);
    expect(await listServices('inventoryReader', `?q=${query}`)).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it.each([
    ['q too long', `q=${'x'.repeat(121)}`],
    ['malformed cursor', 'cursor=not-a-uuid'],
    ['zero limit', 'limit=0'],
    ['limit over 50', 'limit=51'],
    ['fractional limit', 'limit=1.5'],
  ])('rejects %s with 400', async (_, query) => {
    expect(codeOf(await call('inventoryReader', 'GET', `${ROOT}?${query}`))).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('defaults to at most 50 services and paginates stably by UUID with the last returned id as cursor', async () => {
    const marker = `Selector-page-${suffix()}`;
    const ids = Array.from({ length: 51 }, () => uuidv7()).sort();
    await withTenant(ta, (tx) =>
      tx.insert(services).values(
        [...ids].reverse().map((id, index) => ({
          id,
          tenantId: ta,
          name: `${marker} ${index}`,
          durationMinutes: 60,
        })),
      ),
    );
    const query = `?q=${marker}`;
    const first = await listServices('inventoryReader', query);
    expect(first.items.map((item) => item.id)).toEqual(ids.slice(0, 50));
    expect(first.nextCursor).toBe(ids[49]);
    const second = await listServices('inventoryReader', `${query}&cursor=${first.nextCursor}`);
    expect(second.items.map((item) => item.id)).toEqual(ids.slice(50));
    expect(second.nextCursor).toBeNull();
    expect(await listServices('inventoryReader', `${query}&limit=50`)).toEqual(first);
    const single = await listServices('inventoryReader', `${query}&limit=1`);
    expect(single.items.map((item) => item.id)).toEqual(ids.slice(0, 1));
    expect(single.nextCursor).toBe(ids[0]);
  });
});

describe('service material norms', () => {
  it('four cases: owner replaces, readers see the lines, denied users get 403 and another tenant gets 404', async () => {
    const payload = body(0, [line(consA, '5'), line(consA2, '2.5')]);
    const put = await call('owner', 'PUT', pathOf(svcA), payload);
    expect(put.status, put.text).toBe(200);
    expect(put.headers['cache-control']).toBe('no-store');
    const saved = normSetSchema.parse(json(put.text));
    expect(saved).toMatchObject({ serviceId: svcA, version: 1 });
    const sortedProductIds = await withTenant(ta, async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM products
          WHERE id = ANY(${sql.param([consA, consA2])}::uuid[]) ORDER BY lower(code), id`)
      ).rows.map((row) => row.id),
    );
    expect(saved.lines.map((item) => item.productId)).toEqual(sortedProductIds);
    expect(Object.fromEntries(saved.lines.map((item) => [item.productId, item.quantity]))).toEqual({
      [consA]: '5.000',
      [consA2]: '2.500',
    });
    for (const key of ['owner', 'mgrA', 'doctor'] as const)
      expect(await getNorms(svcA, key)).toEqual(saved);
    for (const key of ['sale', 'tech'] as const)
      expect(codeOf(await call(key, 'GET', pathOf(svcA)))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await call('ownerB', 'GET', pathOf(svcA)),
      await call('ownerB', 'PUT', pathOf(svcA), payload),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
  });

  it('requires manage all for writes and checks function permission before plan and parsing', async () => {
    const id = await serviceId();
    const initial = await getNorms(id);
    for (const key of ['mgrA', 'doctor', 'sale', 'tech'] as const)
      expect(codeOf(await call(key, 'PUT', pathOf(id), { invalid: true })), key).toBe(
        '403 PERMISSION_DENIED',
      );
    expect(await getNorms(id)).toEqual(initial);
    expect(await audits(id)).toHaveLength(0);

    const disabled = await serviceId(tc);
    expect(codeOf(await call('ownerC', 'GET', pathOf(disabled)))).toBe('403 INVENTORY_DISABLED');
    expect(codeOf(await call('ownerC', 'PUT', pathOf(disabled), { invalid: true }))).toBe(
      '403 INVENTORY_DISABLED',
    );
    expect(codeOf(await call('saleC', 'GET', pathOf(disabled)))).toBe('403 PERMISSION_DENIED');
  });

  it('reads an empty service at version zero, accepts the first write once, and rejects stale zero', async () => {
    const id = await serviceId();
    expect(await getNorms(id)).toEqual({ serviceId: id, version: 0, lines: [] });
    const first = await call('owner', 'PUT', pathOf(id), body(0, [line(consA), line(consA2, '2')]));
    expect(first.status, first.text).toBe(200);
    expect(normSetSchema.parse(json(first.text))).toMatchObject({ version: 1, serviceId: id });
    expect(codeOf(await call('owner', 'PUT', pathOf(id), body(0, [line(consA)])))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect((await getNorms(id)).version).toBe(1);
  });

  it('replaces the whole set and leaves another service unchanged', async () => {
    const id = await serviceId();
    const other = svcA2;
    expect(
      (await call('owner', 'PUT', pathOf(id), body(0, [line(consA), line(consA2)]))).status,
    ).toBe(200);
    expect((await call('owner', 'PUT', pathOf(other), body(0, [line(consA2, '3')]))).status).toBe(
      200,
    );
    const replace = await call('owner', 'PUT', pathOf(id), body(1, [line(consA2, '4')]));
    expect(replace.status, replace.text).toBe(200);
    expect(normSetSchema.parse(json(replace.text))).toMatchObject({
      serviceId: id,
      version: 2,
      lines: [{ productId: consA2, quantity: '4.000' }],
    });
    expect((await getNorms(other)).lines).toMatchObject([{ productId: consA2, quantity: '3.000' }]);
    expect(await audits(id)).toHaveLength(2);
  });

  it('rejects stale versions without writing an audit row', async () => {
    const id = await serviceId();
    expect((await call('owner', 'PUT', pathOf(id), body(0, [line(consA)]))).status).toBe(200);
    const before = await audits(id);
    expect(codeOf(await call('owner', 'PUT', pathOf(id), body(0, [line(consA2)])))).toBe(
      '409 VERSION_CONFLICT',
    );
    expect(await getNorms(id)).toMatchObject({ version: 1, lines: [{ productId: consA }] });
    expect(await audits(id)).toEqual(before);
  });

  it('does not create or audit a first empty set and treats reordered numeric-equal lines as no-op', async () => {
    const empty = await serviceId();
    expect((await call('owner', 'PUT', pathOf(empty), body(0, []))).status).toBe(200);
    expect(await getNorms(empty)).toEqual({ serviceId: empty, version: 0, lines: [] });
    expect(await normRowCount(empty)).toEqual({ sets: 0, lines: 0 });
    expect(await audits(empty)).toHaveLength(0);

    const id = await serviceId();
    expect((await call('owner', 'PUT', pathOf(id), body(0, [line(consA, '5')]))).status).toBe(200);
    const before = await audits(id);
    const noOp = await call('owner', 'PUT', pathOf(id), body(1, [line(consA, '5.000')]));
    expect(noOp.status, noOp.text).toBe(200);
    expect(normSetSchema.parse(json(noOp.text))).toMatchObject({ version: 1 });
    expect(await audits(id)).toEqual(before);
  });

  it('validates products, duplicates, quantities and line limits without partial writes', async () => {
    const id = await serviceId();
    const before = await getNorms(id);
    for (const productId of [retailA, uuidv7(), consB])
      expect(codeOf(await call('owner', 'PUT', pathOf(id), body(0, [line(productId)])))).toBe(
        '422 NORM_INVALID',
      );
    expect(codeOf(await call('owner', 'PUT', pathOf(id), body(0, [line(archA)])))).toBe(
      '422 PRODUCT_ARCHIVED',
    );
    expect(
      codeOf(await call('owner', 'PUT', pathOf(id), body(0, [line(consA), line(consA)]))),
    ).toBe('422 NORM_DUPLICATE_PRODUCT');
    expect(
      codeOf(
        await call(
          'owner',
          'PUT',
          pathOf(id),
          body(
            0,
            Array.from({ length: 51 }, () => line(uuidv7())),
          ),
        ),
      ),
    ).toBe('422 NORM_TOO_MANY_LINES');
    for (const quantity of ['0', '-1', '1.2345'])
      expect(codeOf(await call('owner', 'PUT', pathOf(id), body(0, [line(consA, quantity)])))).toBe(
        '400 BAD_REQUEST',
      );
    expect(await getNorms(id)).toEqual(before);
    expect(await audits(id)).toHaveLength(0);

    const fifty = Array.from({ length: 50 }, () => uuidv7());
    const marker = `NormLimit-${suffix()}`;
    await withTenant(ta, (tx) =>
      tx.execute(sql`
        INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
        SELECT (${sql.param(fifty)}::uuid[])[n], current_setting('app.tenant_id')::uuid,
          ${marker} || n, ${marker} || n, 'consumable', 'ml', ${actors.owner.userId}::uuid
        FROM generate_series(1, 50) n`),
    );
    const accepted = await call(
      'owner',
      'PUT',
      pathOf(id),
      body(
        0,
        fifty.map((productId) => line(productId)),
      ),
    );
    expect(accepted.status, accepted.text).toBe(200);
    expect(normSetSchema.parse(json(accepted.text)).lines).toHaveLength(50);
  });

  it('returns the same 404 for a foreign, missing or malformed service', async () => {
    const misses = [
      await call('owner', 'GET', pathOf(svcB)),
      await call('owner', 'GET', pathOf(uuidv7())),
      await call('owner', 'GET', pathOf('not-a-uuid')),
    ];
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    const withoutRequestId = (text: string) => {
      const problem = json(text);
      delete problem.requestId;
      return problem;
    };
    expect(withoutRequestId(misses[1]!.text)).toEqual(withoutRequestId(misses[0]!.text));
    expect(withoutRequestId(misses[2]!.text)).toEqual(withoutRequestId(misses[0]!.text));
  });

  it('audits each change against the service and rolls the replacement back if audit fails', async () => {
    const id = await serviceId();
    const first = await call('owner', 'PUT', pathOf(id), body(0, [line(consA)]));
    expect(first.status, first.text).toBe(200);
    expect(await audits(id)).toEqual([
      expect.objectContaining({
        action: 'inventory.norms_replaced',
        objectId: id,
        after: { serviceId: id, lineCount: 1 },
      }),
    ]);
    const before = await getNorms(id);
    const beforeAudits = await audits(id);
    const spy = vi
      .spyOn(server.app.get(AuditWriter), 'record')
      .mockRejectedValueOnce(new Error('INJECTED'));
    try {
      expect((await call('owner', 'PUT', pathOf(id), body(1, [line(consA2)]))).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(await getNorms(id)).toEqual(before);
    expect(await audits(id)).toEqual(beforeAudits);
  });

  it('serializes concurrent first writes to one winner', async () => {
    const id = await serviceId();
    const replies = await Promise.all([
      call('owner', 'PUT', pathOf(id), body(0, [line(consA)])),
      call('owner', 'PUT', pathOf(id), body(0, [line(consA2)])),
    ]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(await normRowCount(id)).toEqual({ sets: 1, lines: 1 });
  });

  it('coordinates each replacement with concurrent product archival', async () => {
    for (let round = 0; round < 10; round += 1) {
      const id = await serviceId();
      const product = await createProduct();
      const [put, archive] = await Promise.all([
        call('owner', 'PUT', pathOf(id), body(0, [line(product.id)])),
        call('owner', 'POST', `/inventory/products/${product.id}/archive`),
      ]);
      expect(archive.status, archive.text).toBe(200);
      expect([200, 422].includes(put.status), put.text).toBe(true);
      if (put.status === 422) {
        expect(codeOf(put)).toBe('422 PRODUCT_ARCHIVED');
        expect((await getNorms(id)).lines.map((item) => item.productId)).not.toContain(product.id);
      }
    }
  });
});
