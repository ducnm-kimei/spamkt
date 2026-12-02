// S8-07c: real HTTP/RLS, scope, optimistic replacement, product locks and transactional audit.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { PLAN_FEATURE_INVENTORY, normSetSchema, productSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, services, userBranchRoles } from '../../src/db/schema/index.js';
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
let svcA: string;
let svcA2: string;
let svcB: string;
let consA: string;
let consA2: string;
let retailA: string;
let archA: string;
let consB: string;
const actors = {} as Record<Key, SignedIn>;
const logs: string[] = [];
const hosts: Record<string, string> = {};
const HOST = {
  a: `norm-${uuidv7()}.spa.localhost`,
  b: `norm-b-${uuidv7()}.spa.localhost`,
  c: `norm-c-${uuidv7()}.spa.localhost`,
};
const ROOT = '/inventory/services';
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
