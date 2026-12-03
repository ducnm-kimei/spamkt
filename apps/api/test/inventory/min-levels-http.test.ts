// S8-13a: scoped minimum levels through real HTTP, tenant RLS and transactional audit.
import { minLevelPageSchema, minLevelsPutResultSchema } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { openDatabase, withTenant } from '../../src/platform/db/index.js';
import { codeOf, config, json } from '../support/session-http.js';
import { type ConsumptionActor, consumptionWorld } from './consumption.fixture.js';

let w: Awaited<ReturnType<typeof consumptionWorld>>;
const path = '/inventory/min-levels';
const rows = async <T extends Record<string, unknown>>(query: SQL, tenantId = w.ta) =>
  (await withTenant(tenantId, (tx) => tx.execute<T>(query))).rows;
const line = (productId = w.p1, minQuantity: string | null = '5', expectedVersion = 0) => ({
  productId,
  minQuantity,
  expectedVersion,
});
const put = (actor: ConsumptionActor = 'owner', warehouseId = w.whA, levels = [line()]) =>
  w.call(actor, 'PUT', path, { warehouseId, levels });
const privateResponse = (reply: { text: string; headers: { 'cache-control'?: string } }) => {
  expect(reply.headers['cache-control']).toBe('no-store');
  for (const canary of [w.customerCanary, w.c1, 'customerId', '+84901234567'])
    expect(reply.text).not.toContain(canary);
};
const saved = async (actor: ConsumptionActor = 'owner', warehouseId = w.whA, levels = [line()]) => {
  const reply = await put(actor, warehouseId, levels);
  expect(reply.status, reply.text).toBe(200);
  privateResponse(reply);
  return minLevelsPutResultSchema.parse(json(reply.text));
};
const page = async (actor: ConsumptionActor = 'owner', query = '') => {
  const reply = await w.get(actor, path + query);
  expect(reply.status, reply.text).toBe(200);
  privateResponse(reply);
  return minLevelPageSchema.parse(json(reply.text));
};
const snapshot = async () => ({
  levels: await rows(sql`SELECT warehouse_id, product_id, min_quantity::text, version,
    updated_by, updated_at::text FROM stock_min_levels ORDER BY warehouse_id, product_id`),
  counts: await rows(sql`SELECT (SELECT count(*)::int FROM audit_logs) AS audits,
    (SELECT count(*)::int FROM outbox_events) AS outbox`),
});
const audits = () =>
  rows(sql`SELECT a.object_type AS "objectType", a.object_id::text AS "objectId",
    a.actor_id::text AS "actorId", a.after, o.event_type AS "eventType" FROM audit_logs a
    JOIN outbox_events o ON o.id = a.outbox_event_id AND o.tenant_id = a.tenant_id
    WHERE a.action = 'inventory.min_levels_changed' ORDER BY a.created_at, a.id`);

beforeEach(async () => {
  openDatabase(undefined, config.database, config.platformDatabase);
  w = await consumptionWorld();
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await w?.close();
});

describe('inventory minimum levels', () => {
  it('creates a branch level and one audit with its outbox event', async () => {
    expect(await saved('mgrA')).toEqual({
      items: [
        {
          warehouseId: w.whA,
          productId: w.p1,
          productCode: 'P1',
          productName: 'Consumption P1',
          baseUnit: 'ml',
          minQuantity: '5.000',
          version: 1,
        },
      ],
      removedProductIds: [],
    });
    expect(
      await rows(sql`SELECT version, updated_by::text AS "updatedBy" FROM stock_min_levels`),
    ).toEqual([{ version: 1, updatedBy: w.actors.mgrA.userId }]);
    expect(await audits()).toEqual([
      {
        objectType: 'warehouse',
        objectId: w.whA,
        actorId: w.actors.mgrA.userId,
        after: { warehouseId: w.whA, count: 1 },
        eventType: 'audit.inventory.min_levels_changed',
      },
    ]);
  });

  it('gates readers and writers by permission and plan without writing', async () => {
    const before = await snapshot();
    for (const [actor, code] of [
      ['sale', '403 PERMISSION_DENIED'],
      ['tech', '403 PERMISSION_DENIED'],
      ['ownerC', '403 INVENTORY_DISABLED'],
    ] as const) {
      expect(codeOf(await put(actor))).toBe(code);
      expect(codeOf(await w.get(actor, path))).toBe(code);
    }
    expect(codeOf(await put('doctor'))).toBe('403 PERMISSION_DENIED');
    expect(await snapshot()).toEqual(before);
    expect(await audits()).toEqual([]);
  });

  it('hides other branches and central warehouses from branch managers', async () => {
    const before = await snapshot();
    for (const [actor, warehouseId] of [
      ['mgrA', w.whB],
      ['mgrA', w.central],
      ['mgrB', w.whA],
    ] as const) {
      expect(codeOf(await put(actor, warehouseId))).toBe('404 NOT_FOUND');
      expect(codeOf(await w.get(actor, `${path}?warehouseId=${warehouseId}`))).toBe(
        '404 NOT_FOUND',
      );
    }
    expect(await snapshot()).toEqual(before);
    expect((await saved('owner', w.central)).items[0]!.warehouseId).toBe(w.central);
  });

  it('isolates foreign warehouses, products, rows and cursors by tenant', async () => {
    await saved();
    const before = await snapshot();
    expect(codeOf(await put('ownerB'))).toBe('404 NOT_FOUND');
    expect(codeOf(await w.get('ownerB', `${path}?warehouseId=${w.whA}`))).toBe('404 NOT_FOUND');
    const foreignWarehouse = uuidv7();
    const foreignProduct = uuidv7();
    await rows(
      sql`INSERT INTO warehouses (id, tenant_id, name)
      VALUES (${foreignWarehouse}::uuid, current_setting('app.tenant_id')::uuid, 'Tenant B')`,
      w.tb,
    );
    await rows(
      sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
      VALUES (${foreignProduct}::uuid, current_setting('app.tenant_id')::uuid, 'B', 'B product',
      'consumable', 'ea', ${w.actors.ownerB.userId}::uuid)`,
      w.tb,
    );
    const own = await saved('ownerB', foreignWarehouse, [line(foreignProduct)]);
    expect((await page('ownerB')).items).toEqual(own.items);
    expect(codeOf(await put('owner', w.whA, [line(foreignProduct)]))).toBe('404 NOT_FOUND');
    const cursor = Buffer.from(JSON.stringify([w.whA, w.p1])).toString('base64url');
    expect(codeOf(await w.get('ownerB', `${path}?cursor=${cursor}`))).toBe('400 BAD_REQUEST');
    expect(await snapshot()).toEqual(before);
  });

  it('accepts zero and millesimal quantities and rejects invalid decimal forms', async () => {
    expect((await saved('owner', w.whA, [line(w.p1, '0')])).items[0]!.minQuantity).toBe('0.000');
    expect((await saved('owner', w.whA, [line(w.p1, '0.001', 1)])).items[0]).toMatchObject({
      minQuantity: '0.001',
      version: 2,
    });
    const before = await snapshot();
    for (const minQuantity of ['-1', '1.0001', '1e3', '100000000000'])
      expect(codeOf(await put('owner', w.whA, [line(w.p1, minQuantity, 2)]))).toBe(
        '400 BAD_REQUEST',
      );
    expect(await snapshot()).toEqual(before);
  });

  it('rejects stale creates, updates, deletes and missing rows atomically', async () => {
    await saved();
    const before = await snapshot();
    for (const levels of [
      [line(w.p1, '7', 0)],
      [line(w.p1, '7', 2)],
      [line(w.p1, null, 2)],
      [line(w.p2, null, 0)],
      [line(w.p2, '7', 1)],
      [line(w.p2), line(w.p3, '7', 1)],
    ])
      expect(codeOf(await put('owner', w.whA, levels))).toBe('409 VERSION_CONFLICT');
    expect(await snapshot()).toEqual(before);
  });

  it('serializes competing creates and updates with optimistic versions', async () => {
    for (const expectedVersion of [0, 1]) {
      const replies = await Promise.all([
        put('owner', w.whA, [line(w.p1, '6', expectedVersion)]),
        put('mgrA', w.whA, [line(w.p1, '7', expectedVersion)]),
      ]);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(codeOf(replies.find((r) => r.status === 409)!)).toBe('409 VERSION_CONFLICT');
      expect((await page()).items[0]!.version).toBe(expectedVersion + 1);
    }
    expect(await audits()).toHaveLength(2);
  });

  it('rolls back the batch for missing or archived products and archived warehouses', async () => {
    const archived = await w.post('owner', `/inventory/products/${w.p3}/archive`);
    expect(archived.status, archived.text).toBe(200);
    const before = await snapshot();
    for (const [warehouseId, levels, code] of [
      [w.whA, [line(w.p1), line(uuidv7())], '404 NOT_FOUND'],
      [w.whA, [line(w.p1), line(w.p3)], '422 PRODUCT_ARCHIVED'],
      [w.whArch, [line(w.p1), line(w.p2)], '422 WAREHOUSE_ARCHIVED'],
    ] as const)
      expect(codeOf(await put('owner', warehouseId, [...levels]))).toBe(code);
    expect(await snapshot()).toEqual(before);
  });

  it('removes a level with its version, including for an archived product', async () => {
    await saved('owner', w.whA, [line(w.p1), line(w.p3)]);
    const archived = await w.post('owner', `/inventory/products/${w.p3}/archive`);
    expect(archived.status, archived.text).toBe(200);
    const result = await saved('mgrA', w.whA, [line(w.p1, '6', 1), line(w.p3, null, 1)]);
    expect(result.items).toMatchObject([{ productId: w.p1, minQuantity: '6.000', version: 2 }]);
    expect(result.removedProductIds).toEqual([w.p3]);
    expect((await page()).items).toEqual(result.items);
    expect((await audits()).at(-1)!.after).toEqual({ warehouseId: w.whA, count: 2 });
    expect(await saved('mgrA', w.whA, [line(w.p1, null, 2)])).toEqual({
      items: [],
      removedProductIds: [w.p1],
    });
    expect((await page()).items).toEqual([]);
  });

  it('rejects duplicates, oversized batches and extra body fields without writing', async () => {
    const before = await snapshot();
    for (const body of [
      { warehouseId: w.whA, levels: [line(), line()] },
      { warehouseId: w.whA, levels: [line(), line(w.p1.toUpperCase())] },
      { warehouseId: w.whA, levels: Array.from({ length: 201 }, () => line(uuidv7())) },
      { warehouseId: w.whA, levels: [] },
      { warehouseId: w.whA, levels: [line()], extra: true },
      { warehouseId: w.whA, levels: [{ ...line(), extra: true }] },
    ])
      expect(codeOf(await w.call('owner', 'PUT', path, body))).toBe('400 BAD_REQUEST');
    expect(await snapshot()).toEqual(before);
  });

  it('paginates by warehouse and product and restricts every page by coverage', async () => {
    await saved('owner', w.whA, [line(w.p1), line(w.p2), line(w.p3)]);
    const first = await page('owner', '?limit=2');
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const last = await page('owner', `?limit=2&cursor=${first.nextCursor}`);
    expect(last.items).toHaveLength(1);
    expect(last.nextCursor).toBeNull();
    expect([...first.items, ...last.items]).toEqual((await page()).items);
    await saved('mgrB', w.whB);
    await saved('owner', w.central);
    expect((await page('mgrA')).items.map((i) => i.warehouseId)).toEqual([w.whA, w.whA, w.whA]);
    expect((await page('mgrB')).items.map((i) => i.warehouseId)).toEqual([w.whB]);
    expect((await page('doctor')).items).toEqual((await page()).items);
    expect((await page('owner', `?warehouseId=${w.central}`)).items).toHaveLength(1);
    const cursor = Buffer.from(JSON.stringify([w.whB, w.p1])).toString('base64url');
    expect(codeOf(await w.get('mgrA', `${path}?cursor=${cursor}`))).toBe('400 BAD_REQUEST');
    const all = (await page()).items;
    const seen = [...(await page('owner', '?limit=2')).items];
    let nextCursor = (await page('owner', '?limit=2')).nextCursor;
    while (nextCursor) {
      const result = await page('owner', `?limit=2&cursor=${nextCursor}`);
      seen.push(...result.items);
      nextCursor = result.nextCursor;
    }
    expect(seen).toEqual(all);
  });

  it('rejects malformed filters, limits and tuple cursors', async () => {
    const before = await snapshot();
    for (const query of [
      '?limit=0',
      '?limit=51',
      '?limit=1.5',
      '?warehouseId=bad',
      '?cursor=bad',
      `?cursor=${Buffer.from(JSON.stringify([w.whA])).toString('base64url')}`,
      `?cursor=${Buffer.from(JSON.stringify([w.whA, 'bad'])).toString('base64url')}`,
      `?cursor=${Buffer.from(JSON.stringify([w.whA, w.p1])).toString('base64url')}=`,
    ])
      expect(codeOf(await w.get('owner', path + query))).toBe('400 BAD_REQUEST');
    expect(await snapshot()).toEqual(before);
  });

  it('rolls back all lines when audit recording fails', async () => {
    const before = await snapshot();
    vi.spyOn(AuditWriter.prototype, 'record').mockRejectedValueOnce(new Error('AUDIT_FAILED'));
    expect((await put('owner', w.whA, [line(w.p1), line(w.p2)])).status).toBe(500);
    expect(await snapshot()).toEqual(before);
  });
});
