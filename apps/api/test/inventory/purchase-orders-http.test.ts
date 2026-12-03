// S8-11a/11a2: purchase-order reads, draft writes, warehouse coverage and tenant isolation.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  PLAN_FEATURE_INVENTORY,
  purchaseOrderPageSchema,
  purchaseOrderSchema,
} from '@spamkt/shared';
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

type Key = 'owner' | 'mgrA' | 'doctor' | 'sale' | 'tech' | 'ownerB' | 'ownerC';
let server: Server;
let ta: string;
let tb: string;
let tc: string;
let branchA: string;
let branchB: string;
let warehouseA: string;
let warehouseB: string;
let central: string;
let supplier: string;
let foreignSupplier: string;
let foreignWarehouse: string;
let foreignProduct: string;
let product: string;
let secondProduct: string;
const actors = {} as Record<Key, SignedIn>;
const hosts: Record<string, string> = {};
const HOST = {
  a: `po-${uuidv7()}.spa.localhost`,
  b: `po-b-${uuidv7()}.spa.localhost`,
  c: `po-c-${uuidv7()}.spa.localhost`,
};
const ROOT = '/inventory/purchase-orders';
const call = (key: Key, path = '', method = 'GET', body?: unknown) =>
  send(
    server.port,
    method,
    `${key === 'ownerB' ? HOST.b : key === 'ownerC' ? HOST.c : HOST.a}:${server.port}`,
    `${ROOT}${path}`,
    {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
const write = (key: Key, body: unknown, id?: string) =>
  call(key, id === undefined ? '' : `/${id}`, id === undefined ? 'POST' : 'PATCH', body);
const draft = () => ({
  warehouseId: warehouseA,
  supplierId: supplier,
  lines: [{ productId: product, enteredUnit: 'box', enteredQuantity: '2' }],
});
async function addProduct(tenantId = ta) {
  const id = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by, status, archived_at)
      VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${`P-${id.slice(-8)}`}, 'PO product', 'consumable', 'ea', ${actors[tenantId === tb ? 'ownerB' : 'owner'].userId}::uuid, 'active', NULL)`);
    await tx.execute(sql`INSERT INTO product_units (id, tenant_id, product_id, name, factor)
      VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${id}::uuid, 'box', 10)`);
  });
  return id;
}
async function seedOrder(
  options: {
    warehouseId?: string;
    supplierId?: string;
    approved?: boolean;
    at?: string;
    note?: string;
  } = {},
) {
  const id = uuidv7();
  const warehouseId = options.warehouseId ?? warehouseA;
  const supplierId = options.supplierId ?? supplier;
  const at = options.at ?? '2026-12-02T03:04:05.000Z';
  const approved = options.approved ?? false;
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO purchase_orders
      (id, tenant_id, code, supplier_id, warehouse_id, status, note, created_by,
       approved_by, approved_at, created_at, updated_at)
      VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${`FIX-${id.slice(-12)}`},
        ${supplierId}::uuid, ${warehouseId}::uuid, ${approved ? 'approved' : 'draft'},
        ${options.note ?? null}, ${actors.owner.userId}::uuid,
        ${approved ? actors.owner.userId : null}::uuid, ${approved ? at : null}::timestamptz,
        ${at}::timestamptz, ${at}::timestamptz)`);
    // Insert out of sequence to prove the read path uses line_no, not insertion order or UUID.
    for (const [lineNo, productId, unit, factor, entered, quantity] of [
      [2, secondProduct, 'ea', '1', '3', '3'],
      [1, product, 'box', '10', '2', '20'],
    ] as const)
      await tx.execute(sql`INSERT INTO purchase_order_lines
        (id, tenant_id, purchase_order_id, warehouse_id, line_no, product_id,
         ordered_unit, ordered_unit_factor, ordered_entered_quantity, ordered_quantity)
        VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${id}::uuid,
          ${warehouseId}::uuid, ${lineNo}, ${productId}::uuid, ${unit},
          ${factor}::numeric, ${entered}::numeric, ${quantity}::numeric)`);
  });
  return id;
}
const snapshot = () =>
  withTenant(
    ta,
    async (tx) =>
      (
        await tx.execute(sql`SELECT
       (SELECT count(*)::int FROM audit_logs) AS audits,
       (SELECT count(*)::int FROM outbox_events) AS outbox,
       (SELECT count(*)::int FROM purchase_orders) AS orders,
       (SELECT count(*)::int FROM purchase_order_lines) AS lines`)
      ).rows,
  );

beforeAll(async () => {
  [ta, tb, tc] = await Promise.all([createTestTenant(), createTestTenant(), createTestTenant()]);
  Object.assign(hosts, { [HOST.a]: ta, [HOST.b]: tb, [HOST.c]: tc });
  const plan = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  const empty = await createTestPlan(3, 10, { features: [] });
  for (const tenantId of [ta, tb, tc]) {
    await insertSubscription(tenantId, {
      planId: tenantId === tc ? empty : plan,
      branchQuota: 3,
      userQuota: 10,
    });
    const a = uuidv7();
    const b = uuidv7();
    if (tenantId === ta) [branchA, branchB] = [a, b];
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values([
        { id: a, tenantId, name: 'Branch A' },
        { id: b, tenantId, name: 'Branch B' },
      ]),
    );
    const roles = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
    const people =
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
          : ([['ownerC', 'owner']] as const);
    for (const [key, role] of people) {
      actors[key] = await signedIn(tenantId, `PO ${key}`);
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
  [warehouseA, warehouseB, central, supplier, foreignSupplier] = [
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
  ];
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES
      (${warehouseA}::uuid, current_setting('app.tenant_id')::uuid, ${branchA}::uuid, 'PO A'),
      (${warehouseB}::uuid, current_setting('app.tenant_id')::uuid, ${branchB}::uuid, 'PO B'),
      (${central}::uuid, current_setting('app.tenant_id')::uuid, NULL, 'PO Central')`);
    await tx.execute(
      sql`INSERT INTO suppliers (id, tenant_id, name) VALUES (${supplier}::uuid, current_setting('app.tenant_id')::uuid, 'PO supplier')`,
    );
  });
  foreignWarehouse = uuidv7();
  await withTenant(tb, async (tx) => {
    await tx.execute(sql`INSERT INTO suppliers (id, tenant_id, name) VALUES
      (${foreignSupplier}::uuid, current_setting('app.tenant_id')::uuid, 'Foreign supplier')`);
    await tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES
      (${foreignWarehouse}::uuid, current_setting('app.tenant_id')::uuid, NULL, 'Foreign warehouse')`);
  });
  product = await addProduct();
  secondProduct = await addProduct();
  foreignProduct = await addProduct(tb);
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

describe('purchase order HTTP reads (S8-11a cut line)', () => {
  it('lists and gets an order with lineCount 0 after SQL deletes its lines', async () => {
    const id = await seedOrder();
    await withTenant(ta, (tx) =>
      tx.execute(sql`DELETE FROM purchase_order_lines WHERE purchase_order_id = ${id}::uuid`),
    );
    const detail = await call('owner', `/${id}`);
    expect(detail.status, detail.text).toBe(200);
    expect(purchaseOrderSchema.parse(json(detail.text))).toMatchObject({
      id,
      lineCount: 0,
      lines: [],
    });
    const reply = await call('owner', `?warehouseId=${warehouseA}`);
    expect(reply.status, reply.text).toBe(200);
    expect(
      purchaseOrderPageSchema.parse(json(reply.text)).items.find((o) => o.id === id),
    ).toMatchObject({ lineCount: 0 });
  });
  it('returns every order field, nullable metadata, exact unit snapshots and lines in order', async () => {
    const id = await seedOrder({ note: 'Private note' });
    const before = await snapshot();
    const reply = await call('owner', `/${id}`);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const order = purchaseOrderSchema.parse(json(reply.text));
    expect(order).toMatchObject({
      id,
      tenantId: ta,
      code: `FIX-${id.slice(-12)}`,
      status: 'draft',
      version: 1,
      lineCount: 2,
      supplierId: supplier,
      warehouseId: warehouseA,
      note: 'Private note',
      createdBy: actors.owner.userId,
      approvedBy: null,
      approvedAt: null,
      cancelledBy: null,
      cancelledAt: null,
      cancelReason: null,
      closedShort: false,
      closeReason: null,
      completedAt: null,
      createdAt: '2026-12-02T03:04:05.000Z',
      updatedAt: '2026-12-02T03:04:05.000Z',
    });
    expect(order.lines.map((l) => [l.lineNo, l.orderedQuantity, l.receivedQuantity])).toEqual([
      [1, '20.000', '0.000'],
      [2, '3.000', '0.000'],
    ]);
    expect(order.lines[0]).toMatchObject({
      productId: product,
      orderedUnit: 'box',
      orderedUnitFactor: '10.000000',
      orderedEnteredQuantity: '2.000',
    });
    expect(await snapshot()).toEqual(before);
  });

  it('allows branch managers to read their branch and restricts central warehouses to all coverage', async () => {
    const own = await seedOrder();
    const other = await seedOrder({ warehouseId: warehouseB });
    const centre = await seedOrder({ warehouseId: central });
    expect((await call('mgrA', `/${own}`)).status).toBe(200);
    expect((await call('mgrA', `/${own.toUpperCase()}`)).status).toBe(200);
    expect((await call('owner', `/${centre}`)).status).toBe(200);
    for (const id of [other, centre])
      expect(codeOf(await call('mgrA', `/${id}`))).toBe('404 NOT_FOUND');
    for (const warehouseId of [warehouseB, central])
      expect(codeOf(await call('mgrA', `?warehouseId=${warehouseId}`))).toBe('404 NOT_FOUND');
    const reply = await call('mgrA');
    expect(reply.status, reply.text).toBe(200);
    const page = purchaseOrderPageSchema.parse(json(reply.text));
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((o) => o.warehouseId === warehouseA)).toBe(true);
    const centralReply = await call('owner', `?warehouseId=${central}`);
    expect(centralReply.status, centralReply.text).toBe(200);
    expect(purchaseOrderPageSchema.parse(json(centralReply.text)).items.map((o) => o.id)).toEqual([
      centre,
    ]);
  });

  it.each(['sale', 'tech'] as const)('denies both reads to %s before parsing', async (key) => {
    expect(codeOf(await call(key, '?limit=0'))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await call(key, '/bad'))).toBe('403 PERMISSION_DENIED');
  });

  it('lets a doctor (inventory.view, branch) read and validates after the permission check', async () => {
    expect(codeOf(await call('doctor', '?limit=0'))).toBe('400 BAD_REQUEST');
    expect(codeOf(await call('doctor', '/bad'))).toBe('404 NOT_FOUND');
  });

  it('isolates tenants, handles malformed ids as not found and gates plans before parsing', async () => {
    const id = await seedOrder();
    expect(codeOf(await call('ownerB', `/${id}`))).toBe('404 NOT_FOUND');
    const foreignList = await call('ownerB');
    expect(foreignList.status, foreignList.text).toBe(200);
    expect(purchaseOrderPageSchema.parse(json(foreignList.text)).items).toEqual([]);
    expect(codeOf(await call('ownerB', `?warehouseId=${warehouseA}`))).toBe('404 NOT_FOUND');
    expect(codeOf(await call('ownerC', '?limit=0'))).toBe('403 INVENTORY_DISABLED');
    expect(codeOf(await call('ownerC', '/bad'))).toBe('403 INVENTORY_DISABLED');
    for (const missing of ['bad', uuidv7()])
      expect(codeOf(await call('owner', `/${missing}`))).toBe('404 NOT_FOUND');
    const reply = await call('owner', `?supplierId=${foreignSupplier}`);
    expect(reply.status, reply.text).toBe(200);
    expect(purchaseOrderPageSchema.parse(json(reply.text)).items).toEqual([]);
  });

  it('filters status, supplier and warehouse with newest-first pagination and UUID tie-breaks', async () => {
    const ownSupplier = uuidv7();
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO suppliers (id, tenant_id, name) VALUES
        (${ownSupplier}::uuid, current_setting('app.tenant_id')::uuid, 'Paging')`),
    );
    const orders: { id: string; at: string }[] = [];
    for (let i = 0; i < 5; i++) {
      const at = `2026-12-02T03:04:0${i % 3}.000Z`;
      orders.push({ id: await seedOrder({ supplierId: ownSupplier, at }), at });
    }
    await seedOrder({ supplierId: ownSupplier, warehouseId: warehouseB });
    const approved = await seedOrder({ supplierId: ownSupplier, approved: true });
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let pageNo = 0; pageNo < 3; pageNo++) {
      const reply = await call(
        'owner',
        `?supplierId=${ownSupplier}&warehouseId=${warehouseA}&status=draft&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      );
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const page = purchaseOrderPageSchema.parse(json(reply.text));
      expect(page.items.length).toBeLessThanOrEqual(2);
      for (const order of page.items) {
        expect(order).toMatchObject({
          supplierId: ownSupplier,
          warehouseId: warehouseA,
          status: 'draft',
          lineCount: 2,
        });
        expect(order).not.toHaveProperty('lines');
      }
      seen.push(...page.items.map((o) => o.id));
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual(
      orders.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id)).map((o) => o.id),
    );
    expect(new Set(seen).size).toBe(5);
    expect(cursor).toBeNull();
    const reply = await call('owner', `?supplierId=${ownSupplier}&status=approved`);
    expect(reply.status, reply.text).toBe(200);
    const page = purchaseOrderPageSchema.parse(json(reply.text));
    expect(page.items.map((o) => o.id)).toEqual([approved]);
    expect(page.items[0]).toMatchObject({
      approvedBy: actors.owner.userId,
      approvedAt: '2026-12-02T03:04:05.000Z',
    });
  });

  it('rejects invalid filters, page sizes and malformed, missing, foreign or uncovered cursors', async () => {
    const uncovered = await seedOrder({ warehouseId: warehouseB });
    for (const query of [
      'limit=0',
      'limit=51',
      'limit=1.5',
      'status=bad',
      'supplierId=bad',
      'warehouseId=bad',
      'cursor=bad',
      `cursor=${Buffer.from(uuidv7()).toString('base64url')}`,
      `cursor=${Buffer.from(uncovered).toString('base64url')}`,
    ])
      expect(codeOf(await call('mgrA', `?${query}`))).toBe('400 BAD_REQUEST');
    const id = await seedOrder();
    expect(codeOf(await call('ownerB', `?cursor=${Buffer.from(id).toString('base64url')}`))).toBe(
      '400 BAD_REQUEST',
    );
  });
});

describe('purchase order draft HTTP writes (S8-11a2)', () => {
  it('creates a version 1 draft with a DH code, ordered unit snapshots and sequential lines', async () => {
    const reply = await write('owner', {
      ...draft(),
      lines: [
        ...draft().lines,
        { productId: secondProduct, enteredUnit: 'ea', enteredQuantity: '3' },
      ],
    });
    expect(reply.status, reply.text).toBe(201);
    expect(reply.headers['cache-control']).toBe('no-store');
    const order = purchaseOrderSchema.parse(json(reply.text));
    expect(order).toMatchObject({
      status: 'draft',
      version: 1,
      lineCount: 2,
      createdBy: actors.owner.userId,
    });
    expect(order.code).toMatch(/^DH-\d{6}-[A-Z2-7]{4}$/);
    expect(order.lines.map((l) => [l.lineNo, l.orderedQuantity, l.receivedQuantity])).toEqual([
      [1, '20.000', '0.000'],
      [2, '3.000', '0.000'],
    ]);
    expect(order.lines[0]).toMatchObject({
      orderedUnit: 'box',
      orderedUnitFactor: '10.000000',
      orderedEnteredQuantity: '2.000',
    });
    expect(order.lines[1]).toMatchObject({ orderedUnitFactor: '1.000000' });
  });

  it('restricts branch-manager writes to warehouse A and permits owners on central warehouses', async () => {
    const reply = await write('mgrA', draft());
    expect(reply.status, reply.text).toBe(201);
    const order = purchaseOrderSchema.parse(json(reply.text));
    expect(
      (await write('mgrA', { expectedVersion: 1, note: 'Branch draft' }, order.id)).status,
    ).toBe(200);
    for (const warehouseId of [warehouseB, central]) {
      expect(codeOf(await write('mgrA', { ...draft(), warehouseId }))).toBe('404 NOT_FOUND');
      const id = await seedOrder({ warehouseId });
      expect(codeOf(await write('mgrA', { expectedVersion: 1, note: 'x' }, id))).toBe(
        '404 NOT_FOUND',
      );
    }
    const centre = await write('owner', { ...draft(), warehouseId: central });
    expect(centre.status, centre.text).toBe(201);
    const centralId = purchaseOrderSchema.parse(json(centre.text)).id;
    expect((await write('owner', { expectedVersion: 1, note: null }, centralId)).status).toBe(200);
  });

  it.each(['sale', 'doctor', 'tech'] as const)(
    'denies create and patch to %s before parsing',
    async (key) => {
      expect(codeOf(await write(key, {}))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await write(key, {}, 'bad'))).toBe('403 PERMISSION_DENIED');
    },
  );

  it('isolates order, warehouse, supplier and product references and checks plans before parsing', async () => {
    const id = await seedOrder();
    expect(codeOf(await write('ownerB', { expectedVersion: 1, note: 'x' }, id))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await write('ownerB', draft()))).toBe('404 NOT_FOUND');
    expect(codeOf(await write('ownerB', { ...draft(), warehouseId: foreignWarehouse }))).toBe(
      '404 NOT_FOUND',
    );
    expect(
      codeOf(
        await write('ownerB', {
          ...draft(),
          warehouseId: foreignWarehouse,
          supplierId: foreignSupplier,
        }),
      ),
    ).toBe('404 NOT_FOUND');
    for (const patch of [
      { warehouseId: foreignWarehouse },
      { supplierId: foreignSupplier },
      { lines: [{ productId: foreignProduct, enteredUnit: 'ea', enteredQuantity: '1' }] },
      { supplierId: uuidv7() },
      { lines: [{ productId: uuidv7(), enteredUnit: 'ea', enteredQuantity: '1' }] },
    ])
      expect(codeOf(await write('owner', { ...draft(), ...patch }))).toBe('404 NOT_FOUND');
    expect(codeOf(await write('ownerC', {}))).toBe('403 INVENTORY_DISABLED');
    expect(codeOf(await write('ownerC', {}, 'bad'))).toBe('403 INVENTORY_DISABLED');
    for (const missing of ['bad', uuidv7()])
      expect(codeOf(await write('owner', { expectedVersion: 1, note: 'x' }, missing))).toBe(
        '404 NOT_FOUND',
      );
  });

  it('rejects malformed bodies and attempts to change immutable fields', async () => {
    const id = await seedOrder();
    for (const patch of [
      { lines: [] },
      { note: '' },
      { supplierId: 'bad' },
      { lines: [draft().lines[0], draft().lines[0]] },
      { extra: true },
    ])
      expect(codeOf(await write('owner', { ...draft(), ...patch }))).toBe('400 BAD_REQUEST');
    for (const body of [
      { expectedVersion: 1 },
      { expectedVersion: 0, note: 'x' },
      { expectedVersion: 1, warehouseId: warehouseB, note: 'x' },
      { expectedVersion: 1, supplierId: supplier, note: 'x' },
    ])
      expect(codeOf(await write('owner', body, id))).toBe('400 BAD_REQUEST');
  });

  it.each(['supplier', 'warehouse'] as const)(
    'edits a draft after its %s is archived while still rejecting archived replacement products',
    async (reference) => {
      const supplierId = uuidv7();
      const warehouseId = uuidv7();
      await withTenant(ta, async (tx) => {
        await tx.execute(sql`INSERT INTO suppliers (id, tenant_id, name) VALUES
          (${supplierId}::uuid, current_setting('app.tenant_id')::uuid, 'Editable draft supplier')`);
        await tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES
          (${warehouseId}::uuid, current_setting('app.tenant_id')::uuid, ${branchA}::uuid, ${`Editable draft warehouse ${warehouseId}`})`);
      });
      const created = await write('owner', { ...draft(), supplierId, warehouseId });
      expect(created.status, created.text).toBe(201);
      const order = purchaseOrderSchema.parse(json(created.text));
      const archivedProduct = await addProduct();
      await withTenant(ta, async (tx) => {
        const table = reference === 'supplier' ? 'suppliers' : 'warehouses';
        const referenceId = reference === 'supplier' ? supplierId : warehouseId;
        await tx.execute(sql`UPDATE ${sql.identifier(table)}
          SET status = 'archived', archived_at = now() WHERE id = ${referenceId}::uuid`);
        await tx.execute(sql`UPDATE products SET status = 'archived', archived_at = now()
          WHERE id = ${archivedProduct}::uuid`);
      });
      const reply = await write('owner', { expectedVersion: 1, note: 'x' }, order.id);
      expect(reply.status, reply.text).toBe(200);
      expect(purchaseOrderSchema.parse(json(reply.text))).toMatchObject({
        id: order.id,
        version: 2,
        note: 'x',
        supplierId,
        warehouseId,
        lines: order.lines,
      });
      expect(
        codeOf(
          await write(
            'owner',
            {
              expectedVersion: 2,
              lines: [{ productId: archivedProduct, enteredUnit: 'ea', enteredQuantity: '1' }],
            },
            order.id,
          ),
        ),
      ).toBe('422 PRODUCT_ARCHIVED');
    },
  );

  it('rejects archived references, unknown units, inexact conversion and excess quantity precision', async () => {
    const archivedSupplier = uuidv7();
    const archivedWarehouse = uuidv7();
    const archivedProduct = await addProduct();
    await withTenant(ta, async (tx) => {
      await tx.execute(sql`INSERT INTO suppliers (id, tenant_id, name, status, archived_at) VALUES
        (${archivedSupplier}::uuid, current_setting('app.tenant_id')::uuid, 'Archived', 'archived', now())`);
      await tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name, status, archived_at) VALUES
        (${archivedWarehouse}::uuid, current_setting('app.tenant_id')::uuid, ${branchA}::uuid, 'Archived', 'archived', now())`);
      await tx.execute(
        sql`UPDATE products SET status = 'archived', archived_at = now() WHERE id = ${archivedProduct}::uuid`,
      );
      await tx.execute(sql`INSERT INTO product_units (id, tenant_id, product_id, name, factor) VALUES
        (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${product}::uuid, 'tiny', 0.0005)`);
    });
    for (const [patch, code] of [
      [{ supplierId: archivedSupplier }, 'SUPPLIER_ARCHIVED'],
      [{ warehouseId: archivedWarehouse }, 'WAREHOUSE_ARCHIVED'],
      [
        { lines: [{ productId: archivedProduct, enteredUnit: 'ea', enteredQuantity: '1' }] },
        'PRODUCT_ARCHIVED',
      ],
      [
        { lines: [{ productId: product, enteredUnit: 'unknown', enteredQuantity: '1' }] },
        'QUANTITY_INVALID',
      ],
      [
        { lines: [{ productId: product, enteredUnit: 'tiny', enteredQuantity: '1' }] },
        'QUANTITY_INVALID',
      ],
      [
        { lines: [{ productId: product, enteredUnit: 'ea', enteredQuantity: '0.0005' }] },
        'QUANTITY_INVALID',
      ],
    ] as const)
      expect(codeOf(await write('owner', { ...draft(), ...patch }))).toBe(`422 ${code}`);
    const id = await seedOrder();
    for (const [productId, enteredQuantity, code] of [
      [archivedProduct, '1', 'PRODUCT_ARCHIVED'],
      [product, '0.0005', 'QUANTITY_INVALID'],
    ])
      expect(
        codeOf(
          await write(
            'owner',
            {
              expectedVersion: 1,
              lines: [{ productId, enteredUnit: 'ea', enteredQuantity }],
            },
            id,
          ),
        ),
      ).toBe(`422 ${code}`);
  });

  it('replaces lines, restarts numbering, preserves omitted notes and always increments the version', async () => {
    const id = await seedOrder({ note: 'Original note' });
    const original = purchaseOrderSchema.parse(json((await call('owner', `/${id}`)).text));
    const reply = await write(
      'owner',
      {
        expectedVersion: 1,
        note: 'Updated note',
        lines: [
          { productId: secondProduct.toUpperCase(), enteredUnit: 'box', enteredQuantity: '4' },
        ],
      },
      id,
    );
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const updated = purchaseOrderSchema.parse(json(reply.text));
    expect(updated).toMatchObject({ id, version: 2, note: 'Updated note', lineCount: 1 });
    expect(updated.lines).toHaveLength(1);
    expect(updated.lines[0]).toMatchObject({
      lineNo: 1,
      productId: secondProduct,
      orderedQuantity: '40.000',
      receivedQuantity: '0.000',
    });
    expect(original.lines.map((l) => l.id)).not.toContain(updated.lines[0]!.id);
    const stale = { expectedVersion: 1, note: 'Stale' };
    expect(codeOf(await write('owner', stale, id))).toBe('409 VERSION_CONFLICT');
    const linesOnly = await write('owner', { expectedVersion: 2, lines: draft().lines }, id);
    expect(linesOnly.status, linesOnly.text).toBe(200);
    expect(purchaseOrderSchema.parse(json(linesOnly.text))).toMatchObject({
      version: 3,
      note: 'Updated note',
    });
    const sameNote = await write('owner', { expectedVersion: 3, note: 'Updated note' }, id);
    expect(sameNote.status, sameNote.text).toBe(200);
    expect(purchaseOrderSchema.parse(json(sameNote.text))).toMatchObject({ version: 4 });
    const cleared = await write('owner', { expectedVersion: 4, note: null }, id);
    expect(cleared.status, cleared.text).toBe(200);
    expect(purchaseOrderSchema.parse(json(cleared.text))).toMatchObject({ version: 5, note: null });
    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE purchase_orders
        SET status = 'approved', approved_by = ${actors.owner.userId}::uuid, approved_at = now()
        WHERE id = ${id}::uuid`),
    );
    expect(codeOf(await write('owner', stale, id))).toBe('409 VERSION_CONFLICT');
    expect(
      codeOf(await write('owner', { expectedVersion: 5, lines: draft().lines, note: 'x' }, id)),
    ).toBe('409 PURCHASE_ORDER_NOT_EDITABLE');
  });

  it('serializes simultaneous updates so one stale writer cannot overwrite the other', async () => {
    const id = await seedOrder();
    const replies = await Promise.all(
      ['First', 'Second'].map((note) => write('owner', { expectedVersion: 1, note }, id)),
    );
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(codeOf(replies.find((reply) => reply.status === 409)!)).toBe('409 VERSION_CONFLICT');
    const winner = purchaseOrderSchema.parse(
      json(replies.find((reply) => reply.status === 200)!.text),
    );
    const final = await call('owner', `/${id}`);
    expect(final.status, final.text).toBe(200);
    expect(purchaseOrderSchema.parse(json(final.text))).toMatchObject({
      version: 2,
      note: winner.note,
    });
  });

  it('audits each write once with action only, excluding note and supplier data from audit and outbox', async () => {
    const note = `private-${uuidv7()}`;
    const reply = await write('owner', { ...draft(), note });
    expect(reply.status, reply.text).toBe(201);
    const order = purchaseOrderSchema.parse(json(reply.text));
    expect(
      (await write('owner', { expectedVersion: 1, note: `${note}-updated` }, order.id)).status,
    ).toBe(200);
    const rows = await withTenant(
      ta,
      async (tx) =>
        (
          await tx.execute<{
            after: Record<string, unknown>;
            actor_kind: string;
            actor_id: string;
            payload: Record<string, unknown>;
          }>(sql`SELECT a.after, a.actor_kind, a.actor_id, o.payload FROM audit_logs a
        JOIN outbox_events o ON o.tenant_id = a.tenant_id AND o.id = a.outbox_event_id
        WHERE a.action = 'inventory.purchase_order_changed' AND a.object_id = ${order.id}::uuid`)
        ).rows,
    );
    expect(rows).toHaveLength(2);
    expect(
      rows.map((row) => row.after).sort((a, b) => String(a.action).localeCompare(String(b.action))),
    ).toEqual([{ action: 'create' }, { action: 'update' }]);
    for (const row of rows) {
      expect(row).toMatchObject({ actor_kind: 'user', actor_id: actors.owner.userId });
      expect(row.payload.after).toEqual(row.after);
    }
    const stored = JSON.stringify(rows);
    for (const value of [note, supplier, 'PO supplier']) expect(stored).not.toContain(value);
  });

  it('rolls back orders, line replacements, versions and audits when the audit writer fails', async () => {
    const id = await seedOrder({ note: 'Retained' });
    const original = json((await call('owner', `/${id}`)).text);
    const before = await snapshot();
    const spy = vi.spyOn(server.app.get(AuditWriter), 'record');
    try {
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      expect((await write('owner', { ...draft(), note: 'Private failed create' })).status).toBe(
        500,
      );
      expect(await snapshot()).toEqual(before);
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      expect(
        (
          await write(
            'owner',
            {
              expectedVersion: 1,
              lines: draft().lines,
              note: 'Private failed update',
            },
            id,
          )
        ).status,
      ).toBe(500);
      expect(await snapshot()).toEqual(before);
      const reply = await call('owner', `/${id}`);
      expect(reply.status, reply.text).toBe(200);
      expect(json(reply.text)).toEqual(original);
    } finally {
      spy.mockRestore();
    }
  });
});
