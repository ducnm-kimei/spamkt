// S8-08c: real tenant/RBAC/ledger fixtures, with all stock seeded through HTTP.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  PLAN_FEATURE_INVENTORY,
  stockBalancePageSchema,
  stockDocumentPageSchema,
  stockDocumentSchema,
  stockMovementPageSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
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
let branchA: string;
let branchB: string;
let wa: string;
let wb: string;
let central: string;
let foreignWarehouse: string;
let productId: string;
let bReceipt: string;
let transfer: string;
let reversal: string;
let incomingReversal: string;
let hiddenTransfer: string;
const actors = {} as Record<Key, SignedIn>;
const hosts: Record<string, string> = {};
const HOST = {
  a: `reads-${uuidv7()}.spa.localhost`,
  b: `reads-b-${uuidv7()}.spa.localhost`,
  c: `reads-c-${uuidv7()}.spa.localhost`,
};
const routes = ['balances', 'movements', 'documents'] as const;
type Route = (typeof routes)[number];
const schemas = {
  balances: stockBalancePageSchema,
  movements: stockMovementPageSchema,
  documents: stockDocumentPageSchema,
};
const call = (key: Key, path: string, method = 'GET', body?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'ownerB' ? HOST.b : key.endsWith('C') ? HOST.c : HOST.a}:${server.port}`,
    `/inventory/${path}`,
    {
      lines: [
        ['authorization', `Bearer ${actors[key].token}`],
        ['Idempotency-Key', uuidv7()],
      ],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
async function create(path: string, body: unknown, key: Key = 'owner') {
  const reply = await call(key, path, 'POST', body);
  expect(reply.status, reply.text).toBe(201);
  return json(reply.text) as { id: string };
}
const receipt = (warehouseId: string, id = productId, extra: Record<string, unknown> = {}) =>
  create('documents', {
    kind: 'receipt',
    warehouseId,
    lines: [
      { productId: id, enteredUnit: 'ea', enteredQuantity: '100', lotCode: 'BASE', ...extra },
    ],
  });
const move = (warehouseId: string, destWarehouseId: string) =>
  create('documents', {
    kind: 'transfer',
    warehouseId,
    destWarehouseId,
    lines: [{ productId, enteredUnit: 'ea', enteredQuantity: '2', lotCode: 'BASE' }],
  });
async function page(route: Route, key: Key = 'owner', query = '') {
  const reply = await call(key, route + query);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return schemas[route].parse(json(reply.text));
}
function safeKeys(value: unknown) {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    expect(key).not.toMatch(/^(customer|phone)/i);
    safeKeys(child);
  }
}

beforeAll(async () => {
  const tenants = await Promise.all([createTestTenant(), createTestTenant(), createTestTenant()]);
  ta = tenants[0]!;
  Object.assign(hosts, { [HOST.a]: ta, [HOST.b]: tenants[1], [HOST.c]: tenants[2] });
  const inventoryPlan = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  const emptyPlan = await createTestPlan(3, 10, { features: [] });
  for (const [index, tenantId] of tenants.entries()) {
    await insertSubscription(tenantId, {
      planId: index === 2 ? emptyPlan : inventoryPlan,
      branchQuota: 3,
      userQuota: 10,
    });
    const [a, b] = [uuidv7(), uuidv7()];
    if (index === 0) [branchA, branchB] = [a, b];
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values([
        { id: a, tenantId, name: 'Branch A' },
        { id: b, tenantId, name: 'Branch B' },
      ]),
    );
    const roles = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
    const people =
      index === 0
        ? ([
            ['owner', 'owner'],
            ['mgrA', 'manager'],
            ['doctor', 'doctor'],
            ['sale', 'sale'],
            ['tech', 'technician'],
          ] as const)
        : index === 1
          ? ([['ownerB', 'owner']] as const)
          : ([
              ['ownerC', 'owner'],
              ['saleC', 'sale'],
            ] as const);
    for (const [key, role] of people) {
      actors[key] = await signedIn(tenantId, `Stock reader ${key}`);
      await withTenant(tenantId, (tx) =>
        tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key].userId,
          roleId: roles[role],
          branchId: role === 'owner' ? null : a,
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
  wa = (await create('warehouses', { name: 'Read A', branchId: branchA })).id;
  wb = (await create('warehouses', { name: 'Read B', branchId: branchB })).id;
  central = (await create('warehouses', { name: 'Read central', branchId: null })).id;
  foreignWarehouse = (await create('warehouses', { name: 'Foreign', branchId: null }, 'ownerB')).id;
  productId = (
    await create('products', {
      code: 'READ',
      name: 'Read product',
      kind: 'consumable',
      baseUnit: 'ea',
    })
  ).id;
  await receipt(wa);
  await receipt(wa, productId, { lotCode: 'EXPIRING', expiryDate: '2030-01-01' });
  bReceipt = (await receipt(wb)).id;
  await receipt(wb, productId, { lotCode: 'B-LOT' });
  await receipt(central);
  transfer = (await move(wa, wb)).id;
  const undoReceipt = await receipt(wa);
  await create(`documents/${undoReceipt.id}/reversal`, {});
  hiddenTransfer = (await move(wb, central)).id;
  reversal = (await create(`documents/${transfer}/reversal`, {})).id;
  const incoming = await move(wb, wa);
  incomingReversal = (await create(`documents/${incoming.id}/reversal`, {})).id;
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('scoped stock reads', () => {
  it('allows owner and view-only doctor including central and restricts manager rows in SQL', async () => {
    for (const route of routes) {
      for (const key of ['owner', 'doctor'] as const) {
        const result = await page(route, key);
        expect(result.items.some((row) => row.warehouseId === central)).toBe(true);
        const reply = await call(key, route);
        safeKeys(json(reply.text));
      }
      const result = await page(route, 'mgrA');
      expect(result.items.length).toBeGreaterThan(0);
      if (route !== 'documents')
        expect(result.items.every((row) => row.warehouseId === wa)).toBe(true);
      else {
        expect(result.items.map((row) => ('id' in row ? row.id : ''))).toEqual(
          expect.arrayContaining([transfer, reversal, incomingReversal]),
        );
        expect(result.items.map((row) => ('id' in row ? row.id : ''))).not.toContain(bReceipt);
        expect(result.items.some((row) => 'id' in row && row.id === hiddenTransfer)).toBe(false);
      }
      expect((await page(route, 'ownerB')).items).toEqual([]);
    }
    const balances = stockBalancePageSchema.parse(await page('balances'));
    expect(balances.items.find((row) => row.lotCode === 'EXPIRING')).toMatchObject({
      productCode: 'READ',
      productName: 'Read product',
      baseUnit: 'ea',
      expiryDate: '2030-01-01',
      quantity: '100.000',
    });
    const noLot = stockBalancePageSchema.parse(await page('balances', 'owner', '?lotCode='));
    expect(noLot.items.every((row) => row.lotCode === null)).toBe(true);
    expect((await page('balances', 'owner', '?lotCode=EXPIRING')).items).toHaveLength(1);
  });

  it('hides uncovered, missing and foreign warehouse filters after validating their syntax', async () => {
    for (const route of routes) {
      for (const id of [wb, central, foreignWarehouse, uuidv7()])
        expect(codeOf(await call('mgrA', `${route}?warehouseId=${id}`))).toBe('404 NOT_FOUND');
      expect(codeOf(await call('mgrA', `${route}?warehouseId=bad`))).toBe('400 BAD_REQUEST');
      expect(codeOf(await call('mgrA', `${route}?warehouseId=${wb}&limit=51`))).toBe(
        '400 BAD_REQUEST',
      );
      expect(
        (await page(route, 'mgrA', `?warehouseId=${wa.toUpperCase()}`)).items.length,
      ).toBeGreaterThan(0);
    }
    for (const route of ['balances', 'movements'] as const)
      expect((await page(route, 'owner', `?productId=${uuidv7()}`)).items).toEqual([]);
    const docs = stockDocumentPageSchema.parse(
      await page('documents', 'mgrA', `?warehouseId=${wa}`),
    );
    expect(docs.items.map((row) => row.id)).toContain(incomingReversal);
    expect(docs.items.find((row) => row.id === transfer)?.lineCount).toBe(1);
    expect(docs.items.every((row) => !('lines' in row))).toBe(true);
  });

  it('returns only covered lines to a branch manager and all lines to an owner', async () => {
    for (const id of [transfer, reversal, incomingReversal]) {
      const reply = await call('mgrA', `documents/${id}`);
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const document = stockDocumentSchema.parse(json(reply.text));
      expect(document.lines).toHaveLength(1);
      expect(new Set(document.lines.map((row) => row.warehouseId))).toEqual(new Set([wa]));
      safeKeys(json(reply.text));
    }
    for (const id of [transfer, reversal, incomingReversal]) {
      const reply = await call('owner', `documents/${id}`);
      expect(reply.status, reply.text).toBe(200);
      const document = stockDocumentSchema.parse(json(reply.text));
      expect(document.lines).toHaveLength(2);
      expect(new Set(document.lines.map((row) => row.warehouseId))).toEqual(new Set([wa, wb]));
    }
    for (const id of [bReceipt, hiddenTransfer, 'bad', uuidv7()])
      expect(codeOf(await call('mgrA', `documents/${id}`))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('ownerB', `documents/${transfer}`))).toBe('404 NOT_FOUND');
  });

  it('checks reader permission, then inventory plan, before malformed filters or ids', async () => {
    for (const path of [...routes.map((r) => `${r}?warehouseId=bad&limit=51`), 'documents/bad']) {
      for (const key of ['sale', 'tech', 'saleC'] as const)
        expect(codeOf(await call(key, path))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await call('ownerC', path))).toBe('403 INVENTORY_DISABLED');
    }
  });

  it('paginates seven balances, movements and documents as 3+3+1 without duplicates', async () => {
    const warehouseId = (await create('warehouses', { name: 'Paging', branchId: branchA })).id;
    for (let i = 0; i < 7; i++) await receipt(warehouseId, productId, { lotCode: `PAGE-${i}` });
    for (const route of routes) {
      let cursor: string | null = null;
      const keys: string[] = [];
      for (const count of [3, 3, 1]) {
        const result = await page(
          route,
          'owner',
          `?warehouseId=${warehouseId}&limit=3${cursor ? `&cursor=${cursor}` : ''}`,
        );
        expect(result.items).toHaveLength(count);
        keys.push(
          ...result.items.map((row) =>
            'id' in row ? row.id : `${row.warehouseId}/${row.productId}/${row.lotCode}`,
          ),
        );
        cursor = result.nextCursor;
        if (count === 3) expect(cursor).toBeTypeOf('string');
      }
      expect(cursor).toBeNull();
      expect(new Set(keys).size).toBe(7);
    }
  });

  it('continues a balance cursor after its last returned lot is emptied', async () => {
    const warehouseId = (await create('warehouses', { name: 'Cursor balance', branchId: branchA }))
      .id;
    for (let i = 0; i < 3; i++) await receipt(warehouseId, productId, { lotCode: `CURSOR-${i}` });
    const first = stockBalancePageSchema.parse(
      await page('balances', 'owner', `?warehouseId=${warehouseId}&limit=2`),
    );
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeTypeOf('string');
    const emptied = first.items.at(-1)!;
    expect(emptied.lotCode).toBe('CURSOR-1');
    await create('documents', {
      kind: 'disposal',
      warehouseId,
      lines: [
        {
          productId,
          enteredUnit: 'ea',
          enteredQuantity: '100',
          lotCode: emptied.lotCode,
        },
      ],
    });
    const second = stockBalancePageSchema.parse(
      await page(
        'balances',
        'owner',
        `?warehouseId=${warehouseId}&limit=2&cursor=${first.nextCursor}`,
      ),
    );
    expect(second.items.map((row) => row.lotCode)).toEqual(['CURSOR-2']);
    expect(second.nextCursor).toBeNull();
  });

  it('paginates filtered movements across warehouses without gaps or duplicates', async () => {
    const selectedProduct = await create('products', {
      code: 'READ-MERGE',
      name: 'Movement paging product',
      kind: 'consumable',
      baseUnit: 'ea',
    });
    const from = new Date(Date.now() - 60_000).toISOString();
    const documents: string[] = [];
    for (const warehouseId of [wa, wb, central]) {
      for (const [id, count] of [
        [selectedProduct.id, 3],
        [productId, 5],
      ] as const) {
        const document = await create('documents', {
          kind: 'receipt',
          warehouseId,
          lines: Array.from({ length: count }, (_, i) => ({
            productId: id,
            enteredUnit: 'ea',
            enteredQuantity: '1',
            lotCode: `MERGE-${i}`,
          })),
        });
        if (id === selectedProduct.id) documents.push(document.id);
      }
    }
    const query = new URLSearchParams({
      productId: selectedProduct.id,
      kind: 'receipt',
      from,
      to: new Date(Date.now() + 60_000).toISOString(),
      limit: '3',
    });
    const ids: string[] = [];
    const seenDocuments = new Set<string>();
    const seenWarehouses = new Set<string>();
    const timestamps: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 3; i++) {
      if (cursor) query.set('cursor', cursor);
      const result = stockMovementPageSchema.parse(await page('movements', 'owner', `?${query}`));
      expect(result.items).toHaveLength(3);
      for (const row of result.items) {
        expect(row).toMatchObject({ productId: selectedProduct.id, kind: 'receipt' });
        ids.push(row.id);
        seenDocuments.add(row.documentId);
        seenWarehouses.add(row.warehouseId);
        timestamps.push(row.createdAt);
      }
      cursor = result.nextCursor;
      if (i < 2) expect(cursor).toBeTypeOf('string');
    }
    expect(cursor).toBeNull();
    expect(new Set(ids).size).toBe(9);
    expect(seenDocuments).toEqual(new Set(documents));
    expect(seenWarehouses).toEqual(new Set([wa, wb, central]));
    expect(timestamps).toEqual([...timestamps].sort().reverse());
  });

  it('rejects malformed, noncanonical, foreign and uncovered cursors and invalid query bounds', async () => {
    for (const route of routes) {
      const first = await page(route, 'owner', '?limit=1');
      expect(first.nextCursor).toBeTypeOf('string');
      const foreignCursor =
        route === 'balances'
          ? Buffer.from(JSON.stringify([foreignWarehouse, productId, ''])).toString('base64url')
          : Buffer.from(uuidv7()).toString('base64url');
      for (const query of [
        'cursor=zzz',
        `cursor=${first.nextCursor}=`,
        `cursor=${foreignCursor}`,
        'limit=0',
        'limit=51',
        'limit=1.5',
        'warehouseId=',
        'warehouseId=bad',
      ])
        expect(codeOf(await call('owner', `${route}?${query}`)), `${route} ${query}`).toBe(
          '400 BAD_REQUEST',
        );
      const b = await page(route, 'owner', `?warehouseId=${wb}&limit=1`);
      expect(b.nextCursor).toBeTypeOf('string');
      const uncoveredCursor =
        route === 'documents' ? Buffer.from(bReceipt).toString('base64url') : b.nextCursor;
      expect(codeOf(await call('mgrA', `${route}?cursor=${uncoveredCursor}`))).toBe(
        '400 BAD_REQUEST',
      );
      expect(codeOf(await call('ownerB', `${route}?cursor=${first.nextCursor}`))).toBe(
        '400 BAD_REQUEST',
      );
    }
    for (const route of ['movements', 'documents'] as const)
      for (const query of [
        'kind=unknown',
        'from=2030-01-02T00:00:00Z&to=2030-01-01T00:00:00Z',
        'from=2026-12-03',
        'from=2026-12-03T00:00:00',
        'to=bad',
      ])
        expect(codeOf(await call('owner', `${route}?${query}`))).toBe('400 BAD_REQUEST');
    for (const value of [
      [wa, productId, 'x'.repeat(41)],
      [wa, productId, '\u0000'],
      [wa, 'bad', ''],
      [wa, productId],
      { warehouseId: wa },
    ])
      expect(
        codeOf(
          await call(
            'owner',
            `balances?cursor=${Buffer.from(JSON.stringify(value)).toString('base64url')}`,
          ),
        ),
      ).toBe('400 BAD_REQUEST');
  });

  it('filters transfer-in movements with inclusive from and exclusive to using offset datetimes', async () => {
    const all = stockMovementPageSchema.parse(
      await page('movements', 'owner', '?kind=transfer_in'),
    );
    expect(all.items.length).toBeGreaterThan(0);
    const stamp = all.items[0]!.createdAt;
    const day = `${stamp.slice(0, 10)}T00:00:00Z`;
    const end = new Date(new Date(day).getTime() + 86_400_000).toISOString();
    const result = stockMovementPageSchema.parse(
      await page('movements', 'owner', `?kind=transfer_in&from=${day}&to=${end}`),
    );
    expect(result.items.map((row) => row.id)).toEqual(all.items.map((row) => row.id));
    expect(
      result.items.every(
        (row) => row.kind === 'transfer_in' && row.createdAt >= day && row.createdAt < end,
      ),
    ).toBe(true);
    const included = stockMovementPageSchema.parse(
      await page('movements', 'owner', `?kind=transfer_in&from=${stamp}`),
    );
    expect(included.items.map((row) => row.id)).toContain(all.items[0]!.id);
    const excluded = stockMovementPageSchema.parse(
      await page('movements', 'owner', `?kind=transfer_in&to=${stamp}`),
    );
    expect(excluded.items.map((row) => row.id)).not.toContain(all.items[0]!.id);
    expect((await page('movements', 'owner', `?from=${end}&to=${end}`)).items).toEqual([]);
    const offset = encodeURIComponent(`${day.slice(0, 10)}T07:00:00+07:00`);
    expect(
      (await page('movements', 'owner', `?kind=transfer_in&from=${offset}&to=${end}`)).items,
    ).toEqual(result.items);
    expect(
      stockDocumentPageSchema
        .parse(await page('documents', 'owner', '?kind=transfer'))
        .items.every((row) => row.kind === 'transfer'),
    ).toBe(true);
  });

  it('filters balances by q on code or name case-insensitively and treats wildcards literally', async () => {
    const balancePage = async (key: Key, query = '') =>
      stockBalancePageSchema.parse(await page('balances', key, query));
    const seeded = await balancePage('owner', '?q=read');
    expect(seeded.items.length).toBeGreaterThan(0);
    expect(seeded.items.every((row) => /read/i.test(`${row.productCode} ${row.productName}`))).toBe(
      true,
    );
    const warehouseId = (await create('warehouses', { name: 'Q filter', branchId: branchA })).id;
    const viet = await create('products', {
      code: 'QVIET-01',
      name: 'Kem dưỡng ẩm ban đêm',
      kind: 'consumable',
      baseUnit: 'ea',
    });
    const other = await create('products', {
      code: 'QOTHER-02',
      name: 'Serum vitamin',
      kind: 'consumable',
      baseUnit: 'ea',
    });
    await create('documents', {
      kind: 'receipt',
      warehouseId,
      lines: [
        { productId: viet.id, enteredUnit: 'ea', enteredQuantity: '5', lotCode: 'QV' },
        { productId: other.id, enteredUnit: 'ea', enteredQuantity: '4', lotCode: 'QO' },
      ],
    });
    const codeHit = await balancePage('owner', `?warehouseId=${warehouseId}&q=qother-0`);
    expect(codeHit.items.map((row) => row.productId)).toEqual([other.id]);
    for (const row of codeHit.items) expect(row.productCode.toLowerCase()).toContain('qother-0');
    const nameHit = await balancePage(
      'owner',
      `?warehouseId=${warehouseId}&q=${encodeURIComponent('dưỡng ẩm')}`,
    );
    expect(nameHit.items.map((row) => row.productId)).toEqual([viet.id]);
    const upperNameHit = await balancePage(
      'owner',
      `?warehouseId=${warehouseId}&q=${encodeURIComponent('KEM DƯỠNG')}`,
    );
    expect(upperNameHit.items.map((row) => row.productId)).toEqual([viet.id]);
    const none = await balancePage('owner', `?warehouseId=${warehouseId}&q=zzzz-no-match`);
    expect(none.items).toEqual([]);
    expect(none.nextCursor).toBeNull();
    for (const literal of ['%', '_', 'a\\']) {
      const reply = await call(
        'owner',
        `balances?warehouseId=${warehouseId}&q=${encodeURIComponent(literal)}`,
      );
      expect(reply.status, `${literal}: ${reply.text}`).toBe(200);
      const result = stockBalancePageSchema.parse(json(reply.text));
      expect(result.items, literal).toEqual([]);
      expect(result.nextCursor, literal).toBeNull();
    }
    const unfiltered = await balancePage('owner');
    expect((await balancePage('owner', '?q=')).items).toEqual(unfiltered.items);
    expect((await balancePage('owner', '?q=%20%20')).items).toEqual(unfiltered.items);
    expect(codeOf(await call('owner', `balances?q=${'a'.repeat(81)}`))).toBe('400 BAD_REQUEST');
    expect((await balancePage('owner', `?q=${'a'.repeat(80)}`)).items).toEqual([]);
  });

  it('filters q with scope and positive quantity, and paginates filtered balances by cursor', async () => {
    const balancePage = async (key: Key, query = '') =>
      stockBalancePageSchema.parse(await page('balances', key, query));
    const qpage = await create('products', {
      code: 'QPAGE-55',
      name: 'Paginated search product',
      kind: 'consumable',
      baseUnit: 'ea',
    });
    for (const [warehouseId, lots] of [
      [wa, ['PG-0', 'PG-1', 'PG-2']],
      [wb, ['PG-3', 'PG-4']],
      [central, ['PG-5']],
    ] as const) {
      await create('documents', {
        kind: 'receipt',
        warehouseId,
        lines: lots.map((lotCode) => ({
          productId: qpage.id,
          enteredUnit: 'ea',
          enteredQuantity: '1',
          lotCode,
        })),
      });
    }
    const baseline = await balancePage('owner', `?productId=${qpage.id}&limit=50`);
    expect(baseline.items).toHaveLength(6);
    const keysOf = (rows: { warehouseId: string; productId: string; lotCode: string | null }[]) =>
      rows.map((row) => `${row.warehouseId}/${row.productId}/${row.lotCode ?? ''}`);
    const seen: string[] = [];
    let cursor: string | null = null;
    let firstCursor: string | null = null;
    for (let i = 0; i < 6; i++) {
      const query = new URLSearchParams({ q: 'qpage-55', limit: '1' });
      if (cursor) query.set('cursor', cursor);
      const result = await balancePage('owner', `?${query}`);
      expect(result.items).toHaveLength(1);
      if (firstCursor === null) {
        firstCursor = result.nextCursor;
        expect(firstCursor).toBeTypeOf('string');
        const decoded: unknown = JSON.parse(
          Buffer.from(firstCursor!, 'base64url').toString('utf8'),
        );
        if (!Array.isArray(decoded)) throw new Error('balance cursor must be an array');
        expect(decoded).toHaveLength(3);
        const [warehouseId, productId, lotCode] = decoded as [string, string, string];
        const first = result.items[0]!;
        expect([first.warehouseId, first.productId, first.lotCode ?? '']).toEqual([
          warehouseId,
          productId,
          lotCode,
        ]);
      }
      seen.push(...keysOf(result.items));
      cursor = result.nextCursor;
      if (i < 5) expect(cursor).toBeTypeOf('string');
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual(keysOf(baseline.items));
    expect(new Set(seen).size).toBe(6);

    const scoped = await create('products', {
      code: 'QSCOPE-44',
      name: 'Uncovered scope product',
      kind: 'consumable',
      baseUnit: 'ea',
    });
    await create('documents', {
      kind: 'receipt',
      warehouseId: wb,
      lines: [{ productId: scoped.id, enteredUnit: 'ea', enteredQuantity: '3', lotCode: 'QS' }],
    });
    expect((await balancePage('owner', '?q=qscope-44')).items).toHaveLength(1);
    expect((await balancePage('mgrA', '?q=qscope-44')).items).toEqual([]);
    for (const id of [wb, central, foreignWarehouse, uuidv7()])
      expect(codeOf(await call('mgrA', `balances?warehouseId=${id}&q=x`))).toBe('404 NOT_FOUND');

    const zero = await create('products', {
      code: 'QZERO-33',
      name: 'Zero quantity product',
      kind: 'consumable',
      baseUnit: 'ea',
    });
    await receipt(wa, zero.id, { lotCode: 'QZ' });
    await create('documents', {
      kind: 'disposal',
      warehouseId: wa,
      lines: [{ productId: zero.id, enteredUnit: 'ea', enteredQuantity: '100', lotCode: 'QZ' }],
    });
    const zeroResult = await balancePage('owner', '?q=qzero-33');
    expect(zeroResult.items).toEqual([]);
    expect(zeroResult.nextCursor).toBeNull();
  });

  it('re-reads revoked permissions for the same authenticated session', async () => {
    await withTenant(ta, (tx) =>
      tx.execute(sql`DELETE FROM user_branch_roles WHERE user_id = ${actors.mgrA.userId}::uuid`),
    );
    for (const path of [...routes, `documents/${transfer}`])
      expect(codeOf(await call('mgrA', path))).toBe('403 PERMISSION_DENIED');
  });
});
