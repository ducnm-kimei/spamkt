// S25-01b: per-lot receipt cost, lot merge/split, transfers and redacted cost reads.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  PLAN_FEATURE_INVENTORY,
  lotDatePart,
  purchaseOrderReceiptSchema,
  purchaseOrderSchema,
  stockBalancePageSchema,
  stockDocumentSchema,
  stockMovementPageSchema,
  type Permission,
  type PermissionScope,
} from '@spamkt/shared';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send, type Reply } from '../support/http.js';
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

type Key = 'owner' | 'mgrA' | 'noCost' | 'costMgr' | 'viewOnly' | 'scopedCost' | 'ownerB';
let server: Server;
let ta: string;
let tb: string;
let branchA: string;
let branchB: string;
let warehouseA: string;
let warehouseB: string;
let supplierId: string;
let serviceId: string;
let appointmentId: string;
const actors = {} as Record<Key, SignedIn>;
const rolesByKey = {} as Record<
  'noCost' | 'costMgr' | 'viewOnly',
  { revoke: (p: Permission) => Promise<void> }
>;
const hosts: Record<string, string> = {};
const HOST = {
  a: `lot-cost-${uuidv7()}.spa.localhost`,
  b: `lot-cost-b-${uuidv7()}.spa.localhost`,
};
const hostOf = (key: Key) => (key === 'ownerB' ? HOST.b : HOST.a);
const api = (key: Key, method: string, path: string, payload?: unknown, idem?: string) =>
  send(server.port, method, `${hostOf(key)}:${server.port}`, path, {
    lines: [
      ['authorization', `Bearer ${actors[key].token}`],
      ...(idem === undefined ? [] : [['Idempotency-Key', idem] as const]),
    ],
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
const postReceipt = (key: Key, payload: unknown, idem = uuidv7()) =>
  api(key, 'POST', '/inventory/documents', payload, idem);
const docFrom = (reply: Reply) => {
  expect(reply.status, reply.text).toBe(201);
  return stockDocumentSchema.parse(json(reply.text));
};
const expectNoCost = (text: string) => {
  expect(text).not.toContain('"unitCostVnd"');
};
const sqlRows = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(ta, (tx) => tx.execute<T>(query))).rows;
async function addProduct() {
  const id = uuidv7();
  await withTenant(ta, (tx) =>
    tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
      VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid,
        ${`LC-${id.slice(-8)}`}, 'Lot cost product', 'consumable', 'ea', ${actors.owner.userId}::uuid)`),
  );
  return id;
}
async function dbCounts() {
  return (
    await sqlRows<{
      documents: number;
      movements: number;
      lots: number;
      balances: number;
    }>(sql`SELECT
      (SELECT count(*)::int FROM stock_documents) AS documents,
      (SELECT count(*)::int FROM stock_movements) AS movements,
      (SELECT count(*)::int FROM stock_lots) AS lots,
      (SELECT count(*)::int FROM stock_balances) AS balances`)
  )[0]!;
}
async function createOrder(productId: string, warehouseId = warehouseA) {
  const created = await api('owner', 'POST', '/inventory/purchase-orders', {
    warehouseId,
    supplierId,
    lines: [{ productId, enteredUnit: 'ea', enteredQuantity: '10' }],
  });
  expect(created.status, created.text).toBe(201);
  const order = purchaseOrderSchema.parse(json(created.text));
  const approved = await api('owner', 'POST', `/inventory/purchase-orders/${order.id}/approve`, {
    expectedVersion: order.version,
  });
  expect(approved.status, approved.text).toBe(200);
  return purchaseOrderSchema.parse(json(approved.text));
}
const receiptBody = (productId: string, quantity: string, extra: Record<string, unknown> = {}) => ({
  kind: 'receipt',
  warehouseId: warehouseA,
  lines: [{ productId, enteredUnit: 'ea', enteredQuantity: quantity, ...extra }],
});

async function assignCustomRole(
  key: 'noCost' | 'costMgr' | 'viewOnly' | 'scopedCost',
  grants: readonly { permission: Permission; scope: PermissionScope }[],
  branchId: string | null,
) {
  const roleId = uuidv7();
  const actor = actors[key];
  await withTenant(ta, async (tx) => {
    await lockRbacRevision(tx);
    await tx.insert(roles).values({
      id: roleId,
      tenantId: ta,
      name: `Cost fixture ${key} ${roleId}`,
      createdBy: actors.owner.userId,
    });
    if (grants.length)
      await tx.insert(rolePermissions).values(
        grants.map(({ permission, scope }) => ({
          tenantId: ta,
          roleId,
          permissionKey: permission,
          scope,
        })),
      );
    await tx.insert(userBranchRoles).values({
      tenantId: ta,
      userId: actor.userId,
      branchId,
      roleId,
      createdBy: actors.owner.userId,
    });
  });
  await server.app.get(PermissionCache).invalidate(ta, [actor.userId]);
  return {
    revoke: async (permission: Permission) => {
      await withTenant(ta, async (tx) => {
        await lockRbacRevision(tx);
        await tx
          .delete(rolePermissions)
          .where(
            and(eq(rolePermissions.roleId, roleId), eq(rolePermissions.permissionKey, permission)),
          );
      });
      await server.app.get(PermissionCache).invalidate(ta, [actor.userId]);
    },
  };
}

beforeAll(async () => {
  [ta, tb] = await Promise.all([createTestTenant(), createTestTenant()]);
  Object.assign(hosts, { [HOST.a]: ta, [HOST.b]: tb });
  const plan = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  for (const tenantId of [ta, tb]) {
    await insertSubscription(tenantId, { planId: plan, branchQuota: 3, userQuota: 10 });
    const a = uuidv7();
    const b = uuidv7();
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values([
        { id: a, tenantId, name: 'Branch A' },
        { id: b, tenantId, name: 'Branch B' },
      ]),
    );
    if (tenantId === ta) [branchA, branchB] = [a, b];
  }
  const taRoles = await withTenant(ta, (tx) => seedSystemRoles(tx, ta));
  actors.owner = await signedIn(ta, 'Lot cost owner');
  actors.mgrA = await signedIn(ta, 'Lot cost manager');
  actors.noCost = await signedIn(ta, 'Lot cost manager without cost view');
  actors.costMgr = await signedIn(ta, 'Lot cost branch manager with cost view');
  actors.viewOnly = await signedIn(ta, 'Lot cost viewer without manage');
  actors.scopedCost = await signedIn(ta, 'Lot cost all-view branch-cost manager');
  actors.ownerB = await signedIn(tb, 'Lot cost foreign owner');
  await withTenant(ta, (tx) =>
    tx.insert(userBranchRoles).values([
      { tenantId: ta, userId: actors.owner.userId, roleId: taRoles.owner, branchId: null },
      { tenantId: ta, userId: actors.mgrA.userId, roleId: taRoles.manager, branchId: branchA },
    ]),
  );
  const tbRoles = await withTenant(tb, (tx) => seedSystemRoles(tx, tb));
  await withTenant(tb, (tx) =>
    tx.insert(userBranchRoles).values({
      tenantId: tb,
      userId: actors.ownerB.userId,
      roleId: tbRoles.owner,
      branchId: null,
    }),
  );
  warehouseA = uuidv7();
  warehouseB = uuidv7();
  supplierId = uuidv7();
  serviceId = uuidv7();
  const customerId = uuidv7();
  appointmentId = uuidv7();
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES
      (${warehouseA}::uuid, current_setting('app.tenant_id')::uuid, ${branchA}::uuid, 'Cost A'),
      (${warehouseB}::uuid, current_setting('app.tenant_id')::uuid, ${branchB}::uuid, 'Cost B')`);
    await tx.execute(sql`INSERT INTO suppliers (id, tenant_id, name)
      VALUES (${supplierId}::uuid, current_setting('app.tenant_id')::uuid, 'Cost supplier')`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}::uuid, current_setting('app.tenant_id')::uuid, 'Cost test service', 30, 0)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (current_setting('app.tenant_id')::uuid, ${branchA}::uuid, ${serviceId}::uuid)`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${customerId}::uuid, current_setting('app.tenant_id')::uuid, 'manual', 'Cost customer')`);
    await tx.execute(
      sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES (current_setting('app.tenant_id')::uuid, ${branchA}::uuid, ${actors.owner.userId}::uuid)`,
    );
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by,
      contact_name, contact_phone_e164)
      VALUES (${appointmentId}::uuid, current_setting('app.tenant_id')::uuid, ${customerId}::uuid,
        ${branchA}::uuid, ${serviceId}::uuid, ${actors.owner.userId}::uuid,
        '2027-01-01T01:00:00Z', '2027-01-01T01:30:00Z', '2027-01-01T01:30:00Z',
        'in_progress', 'staff', ${actors.owner.userId}::uuid, 'Cost customer', '+84901234567')`);
  });
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: {
      resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? ta,
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  rolesByKey.noCost = await assignCustomRole(
    'noCost',
    [
      { permission: 'inventory.view', scope: 'all' },
      { permission: 'inventory.manage', scope: 'all' },
    ],
    null,
  );
  rolesByKey.costMgr = await assignCustomRole(
    'costMgr',
    [
      { permission: 'inventory.view', scope: 'branch' },
      { permission: 'inventory.manage', scope: 'branch' },
      { permission: 'inventory.cost_view', scope: 'branch' },
    ],
    branchA,
  );
  rolesByKey.viewOnly = await assignCustomRole(
    'viewOnly',
    [
      { permission: 'inventory.view', scope: 'branch' },
      { permission: 'inventory.cost_view', scope: 'branch' },
    ],
    branchA,
  );
  await assignCustomRole(
    'scopedCost',
    [
      { permission: 'inventory.view', scope: 'all' },
      { permission: 'inventory.manage', scope: 'all' },
      { permission: 'inventory.cost_view', scope: 'branch' },
    ],
    branchA,
  );
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('receipt lot costs over HTTP', () => {
  it('shows receipt cost and supplier lot code on balances, movements and documents', async () => {
    const productId = await addProduct();
    const document = docFrom(
      await postReceipt('owner', receiptBody(productId, '5', { lotCode: 'A1', unitCostVnd: 1000 })),
    );
    expect(document.lines).toHaveLength(1);
    expect(document.lines[0]).toMatchObject({
      lotCode: 'A1',
      supplierLotCode: 'A1',
      unitCostVnd: 1000,
      quantity: '5.000',
    });
    const fetched = stockDocumentSchema.parse(
      json((await api('owner', 'GET', `/inventory/documents/${document.id}`)).text),
    );
    expect(fetched.lines[0]).toMatchObject({ unitCostVnd: 1000, supplierLotCode: 'A1' });
    const balances = stockBalancePageSchema.parse(
      json(
        (
          await api(
            'owner',
            'GET',
            `/inventory/balances?warehouseId=${warehouseA}&productId=${productId}`,
          )
        ).text,
      ),
    );
    expect(balances.items).toHaveLength(1);
    expect(balances.items[0]).toMatchObject({
      lotCode: 'A1',
      supplierLotCode: 'A1',
      unitCostVnd: 1000,
      quantity: '5.000',
    });
    const movements = stockMovementPageSchema.parse(
      json(
        (
          await api(
            'owner',
            'GET',
            `/inventory/movements?warehouseId=${warehouseA}&productId=${productId}`,
          )
        ).text,
      ),
    );
    expect(movements.items).toHaveLength(1);
    expect(movements.items[0]).toMatchObject({
      documentId: document.id,
      kind: 'receipt',
      lotCode: 'A1',
      supplierLotCode: 'A1',
      unitCostVnd: 1000,
    });
  });

  it('applies q on balances without changing cost visibility', async () => {
    const productId = await addProduct();
    docFrom(
      await postReceipt(
        'owner',
        receiptBody(productId, '2', { lotCode: 'QFILTER', unitCostVnd: 1250 }),
      ),
    );
    for (const [key, canSeeCost] of [
      ['noCost', false],
      ['viewOnly', true],
    ] as const) {
      const reply = await api(
        key,
        'GET',
        `/inventory/balances?warehouseId=${warehouseA}&q=${encodeURIComponent('lot cost product')}`,
      );
      expect(reply.status, reply.text).toBe(200);
      if (!canSeeCost) expectNoCost(reply.text);
      const balances = stockBalancePageSchema.parse(json(reply.text));
      const row = balances.items.find(
        (item) => item.productId === productId && item.lotCode === 'QFILTER',
      );
      expect(row, key).toBeDefined();
      if (canSeeCost) expect(row).toMatchObject({ unitCostVnd: 1250 });
      else expect(Object.hasOwn(row!, 'unitCostVnd')).toBe(false);
    }
  });

  it('merges a repeated receipt of the same lot, expiry and cost into one lot row', async () => {
    const productId = await addProduct();
    docFrom(
      await postReceipt('owner', receiptBody(productId, '3', { lotCode: 'A1', unitCostVnd: 1000 })),
    );
    const second = docFrom(
      await postReceipt('owner', receiptBody(productId, '4', { lotCode: 'A1', unitCostVnd: 1000 })),
    );
    expect(second.lines[0]).toMatchObject({
      lotCode: 'A1',
      supplierLotCode: 'A1',
      unitCostVnd: 1000,
    });
    expect(
      await sqlRows(sql`SELECT lot_code AS "lotCode", unit_cost_vnd::int AS cost,
        supplier_lot_code AS supplier FROM stock_lots
        WHERE product_id=${productId}::uuid ORDER BY lot_code`),
    ).toEqual([{ lotCode: 'A1', cost: 1000, supplier: 'A1' }]);
    expect(
      await sqlRows(sql`SELECT quantity::text AS quantity FROM stock_balances
        WHERE warehouse_id=${warehouseA}::uuid AND product_id=${productId}::uuid AND lot_code='A1'`),
    ).toEqual([{ quantity: '7.000' }]);
  });

  it('splits different cost or expiry into child lots, merges matching child values and splits unknown cost', async () => {
    const productId = await addProduct();
    const receive = async (
      unitCostVnd: number | null | undefined,
      expiryDate?: string,
    ): Promise<ReturnType<typeof stockDocumentSchema.parse>> => {
      const extra: Record<string, unknown> = { lotCode: 'A1' };
      if (expiryDate !== undefined) extra.expiryDate = expiryDate;
      if (unitCostVnd !== undefined) extra.unitCostVnd = unitCostVnd;
      return docFrom(await postReceipt('owner', receiptBody(productId, '1', extra)));
    };
    expect((await receive(1000, '2028-01-01')).lines[0]).toMatchObject({
      lotCode: 'A1',
      supplierLotCode: 'A1',
      unitCostVnd: 1000,
    });
    expect((await receive(1200, '2028-01-01')).lines[0]).toMatchObject({
      lotCode: 'A1#2',
      supplierLotCode: 'A1',
      unitCostVnd: 1200,
    });
    expect((await receive(1000, '2028-02-01')).lines[0]).toMatchObject({
      lotCode: 'A1#3',
      supplierLotCode: 'A1',
      unitCostVnd: 1000,
    });
    expect((await receive(1200, '2028-01-01')).lines[0]).toMatchObject({
      lotCode: 'A1#2',
      supplierLotCode: 'A1',
      unitCostVnd: 1200,
    });
    expect((await receive(undefined, '2028-01-01')).lines[0]).toMatchObject({
      lotCode: 'A1#4',
      supplierLotCode: 'A1',
      unitCostVnd: null,
    });
    expect(
      await sqlRows(sql`SELECT lot_code AS "lotCode", unit_cost_vnd::int AS cost,
        supplier_lot_code AS supplier FROM stock_lots
        WHERE product_id=${productId}::uuid ORDER BY lot_code`),
    ).toEqual([
      { lotCode: 'A1', cost: 1000, supplier: 'A1' },
      { lotCode: 'A1#2', cost: 1200, supplier: 'A1' },
      { lotCode: 'A1#3', cost: 1000, supplier: 'A1' },
      { lotCode: 'A1#4', cost: null, supplier: 'A1' },
    ]);
  });

  it('generates NB codes per empty-code line, splits same-code lines with other cost, and rejects duplicate lines', async () => {
    const today = lotDatePart(new Date());
    const autoProduct = await addProduct();
    // Two lines with the same product and no code get consecutive NB sequences in one document.
    const twoLines = docFrom(
      await postReceipt('owner', {
        kind: 'receipt',
        warehouseId: warehouseA,
        lines: [
          { productId: autoProduct, enteredUnit: 'ea', enteredQuantity: '1' },
          { productId: autoProduct, enteredUnit: 'ea', enteredQuantity: '2' },
        ],
      }),
    );
    expect(twoLines.lines.map((line) => line.lotCode)).toEqual([
      `NB-${today}-001`,
      `NB-${today}-002`,
    ]);
    const splitProduct = await addProduct();
    const split = docFrom(
      await postReceipt('owner', {
        kind: 'receipt',
        warehouseId: warehouseA,
        lines: [
          {
            productId: splitProduct,
            enteredUnit: 'ea',
            enteredQuantity: '1',
            lotCode: 'A1',
            unitCostVnd: 1000,
          },
          {
            productId: splitProduct,
            enteredUnit: 'ea',
            enteredQuantity: '1',
            lotCode: 'A1',
            unitCostVnd: 1200,
          },
        ],
      }),
    );
    expect(
      split.lines.map((line) => ({
        lotCode: line.lotCode,
        supplierLotCode: line.supplierLotCode,
        unitCostVnd: line.unitCostVnd,
      })),
    ).toEqual([
      { lotCode: 'A1', supplierLotCode: 'A1', unitCostVnd: 1000 },
      { lotCode: 'A1#2', supplierLotCode: 'A1', unitCostVnd: 1200 },
    ]);
    const duplicateProduct = await addProduct();
    const before = await dbCounts();
    const duplicate = await postReceipt('owner', {
      kind: 'receipt',
      warehouseId: warehouseA,
      lines: [
        {
          productId: duplicateProduct,
          enteredUnit: 'ea',
          enteredQuantity: '1',
          lotCode: 'DUP',
          unitCostVnd: 1000,
        },
        {
          productId: duplicateProduct,
          enteredUnit: 'ea',
          enteredQuantity: '1',
          lotCode: 'DUP',
          unitCostVnd: 1000,
        },
      ],
    });
    expect(codeOf(duplicate)).toBe('400 BAD_REQUEST');
    expect(await dbCounts()).toEqual(before);
  });

  it('keeps lot cost on transfer lines without writing cost or another lot row on transfer_in', async () => {
    const productId = await addProduct();
    docFrom(
      await postReceipt('owner', receiptBody(productId, '1', { lotCode: 'A1', unitCostVnd: 1000 })),
    );
    docFrom(
      await postReceipt('owner', receiptBody(productId, '2', { lotCode: 'A1', unitCostVnd: 1200 })),
    );
    const transfer = await api(
      'owner',
      'POST',
      '/inventory/documents',
      {
        kind: 'transfer',
        warehouseId: warehouseA,
        destWarehouseId: warehouseB,
        lines: [
          {
            productId,
            enteredUnit: 'ea',
            enteredQuantity: '1',
            lotCode: 'A1#2',
          },
        ],
      },
      uuidv7(),
    );
    const document = docFrom(transfer);
    expect(document.lines).toHaveLength(2);
    for (const line of document.lines)
      expect(line).toMatchObject({
        lotCode: 'A1#2',
        supplierLotCode: 'A1',
        unitCostVnd: 1200,
      });
    expect(
      await sqlRows(sql`SELECT kind, unit_cost_vnd::int AS "unitCost",
        supplier_lot_code AS supplier FROM stock_movements
        WHERE document_id=${document.id}::uuid ORDER BY kind`),
    ).toEqual([
      { kind: 'transfer_in', unitCost: null, supplier: null },
      { kind: 'transfer_out', unitCost: null, supplier: null },
    ]);
    expect(
      await sqlRows(sql`SELECT lot_code AS "lotCode", unit_cost_vnd::int AS cost
        FROM stock_lots WHERE product_id=${productId}::uuid ORDER BY lot_code`),
    ).toEqual([
      { lotCode: 'A1', cost: 1000 },
      { lotCode: 'A1#2', cost: 1200 },
    ]);
    const destination = stockBalancePageSchema.parse(
      json(
        (
          await api(
            'owner',
            'GET',
            `/inventory/balances?warehouseId=${warehouseB}&productId=${productId}`,
          )
        ).text,
      ),
    );
    expect(destination.items).toHaveLength(1);
    expect(destination.items[0]).toMatchObject({
      lotCode: 'A1#2',
      supplierLotCode: 'A1',
      unitCostVnd: 1200,
      quantity: '1.000',
    });
  });

  it('omits cost from every read and write for a manager without inventory.cost_view and rejects cost input even null', async () => {
    const productId = await addProduct();
    const payload = receiptBody(productId, '3', { lotCode: 'NC' });
    const key = uuidv7();
    const created = await postReceipt('noCost', payload, key);
    expect(created.status, created.text).toBe(201);
    expectNoCost(created.text);
    const document = stockDocumentSchema.parse(json(created.text));
    expect(document.lines[0]).toMatchObject({ lotCode: 'NC', supplierLotCode: 'NC' });
    expect(document.lines[0]!.unitCostVnd).toBeUndefined();
    const replay = await postReceipt('noCost', payload, key);
    expect(replay.status, replay.text).toBe(200);
    expectNoCost(replay.text);
    expect(stockDocumentSchema.parse(json(replay.text)).id).toBe(document.id);
    for (const path of [
      `/inventory/documents/${document.id}`,
      `/inventory/balances?warehouseId=${warehouseA}&productId=${productId}`,
      `/inventory/movements?warehouseId=${warehouseA}&productId=${productId}`,
    ]) {
      const reply = await api('noCost', 'GET', path);
      expect(reply.status, reply.text).toBe(200);
      expectNoCost(reply.text);
    }
    for (const unitCostVnd of [null, 1000]) {
      const before = await dbCounts();
      const denied = await postReceipt('noCost', {
        kind: 'receipt',
        warehouseId: warehouseA,
        lines: [
          {
            productId,
            enteredUnit: 'ea',
            enteredQuantity: '1',
            lotCode: `BAD-${String(unitCostVnd)}`,
            unitCostVnd,
          },
        ],
      });
      expect(codeOf(denied), denied.text).toBe('403 PERMISSION_DENIED');
      expect(await dbCounts()).toEqual(before);
    }
    const reversible = docFrom(
      await postReceipt('noCost', receiptBody(productId, '2', { lotCode: 'NCREV' })),
    );
    const reversal = await api(
      'noCost',
      'POST',
      `/inventory/documents/${reversible.id}/reversal`,
      {},
    );
    expect(reversal.status, reversal.text).toBe(201);
    expectNoCost(reversal.text);

    const poProduct = await addProduct();
    const order = await createOrder(poProduct);
    const poPayload = {
      lines: [{ lineId: order.lines[0]!.id, enteredUnit: 'ea', enteredQuantity: '1' }],
    };
    const poKey = uuidv7();
    const received = await api(
      'noCost',
      'POST',
      `/inventory/purchase-orders/${order.id}/receipts`,
      poPayload,
      poKey,
    );
    expect(received.status, received.text).toBe(201);
    expectNoCost(received.text);
    const poReplay = await api(
      'noCost',
      'POST',
      `/inventory/purchase-orders/${order.id}/receipts`,
      poPayload,
      poKey,
    );
    expect(poReplay.status, poReplay.text).toBe(200);
    expectNoCost(poReplay.text);
    const beforePoDenied = await dbCounts();
    for (const unitCostVnd of [null, 1000]) {
      const deniedPo = await api(
        'noCost',
        'POST',
        `/inventory/purchase-orders/${order.id}/receipts`,
        { lines: [{ ...poPayload.lines[0], unitCostVnd }] },
        uuidv7(),
      );
      expect(codeOf(deniedPo), deniedPo.text).toBe('403 PERMISSION_DENIED');
    }
    expect(await dbCounts()).toEqual(beforePoDenied);
    const storedOrder = purchaseOrderSchema.parse(
      json((await api('owner', 'GET', `/inventory/purchase-orders/${order.id}`)).text),
    );
    expect(storedOrder.lines[0]!.receivedQuantity).toBe('1.000');
  });

  it('scopes branch and tenant cost reads, forbids cost writes without manage, and stops showing cost after revoke', async () => {
    const productId = await addProduct();
    const docA = docFrom(
      await postReceipt('owner', receiptBody(productId, '2', { lotCode: 'A1', unitCostVnd: 1500 })),
    );
    const docB = docFrom(
      await postReceipt('owner', {
        kind: 'receipt',
        warehouseId: warehouseB,
        lines: [
          {
            productId,
            enteredUnit: 'ea',
            enteredQuantity: '1',
            lotCode: 'B1',
            unitCostVnd: 1700,
          },
        ],
      }),
    );
    const managerDoc = await api('mgrA', 'GET', `/inventory/documents/${docA.id}`);
    expect(managerDoc.status, managerDoc.text).toBe(200);
    expect(stockDocumentSchema.parse(json(managerDoc.text)).lines[0]).toMatchObject({
      unitCostVnd: 1500,
      supplierLotCode: 'A1',
    });
    const managerBalances = await api(
      'mgrA',
      'GET',
      `/inventory/balances?warehouseId=${warehouseA}&productId=${productId}`,
    );
    expect(managerBalances.status, managerBalances.text).toBe(200);
    expect(stockBalancePageSchema.parse(json(managerBalances.text)).items[0]).toMatchObject({
      lotCode: 'A1',
      unitCostVnd: 1500,
      supplierLotCode: 'A1',
    });
    expect(codeOf(await api('mgrA', 'GET', `/inventory/balances?warehouseId=${warehouseB}`))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await api('mgrA', 'GET', `/inventory/documents/${docB.id}`))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await api('ownerB', 'GET', `/inventory/documents/${docA.id}`))).toBe(
      '404 NOT_FOUND',
    );

    const viewDoc = await api('viewOnly', 'GET', `/inventory/documents/${docA.id}`);
    expect(viewDoc.status, viewDoc.text).toBe(200);
    expect(stockDocumentSchema.parse(json(viewDoc.text)).lines[0]).toMatchObject({
      unitCostVnd: 1500,
    });
    const before = await dbCounts();
    const denied = await postReceipt(
      'viewOnly',
      receiptBody(productId, '1', { lotCode: 'VO', unitCostVnd: 1000 }),
    );
    expect(codeOf(denied), denied.text).toBe('403 PERMISSION_DENIED');
    expect(await dbCounts()).toEqual(before);

    const costDoc = await api('costMgr', 'GET', `/inventory/documents/${docA.id}`);
    expect(costDoc.status, costDoc.text).toBe(200);
    expect(stockDocumentSchema.parse(json(costDoc.text)).lines[0]).toMatchObject({
      unitCostVnd: 1500,
    });
    expect(codeOf(await api('costMgr', 'GET', `/inventory/documents/${docB.id}`))).toBe(
      '404 NOT_FOUND',
    );
    await rolesByKey.costMgr.revoke('inventory.cost_view');
    const afterDoc = await api('costMgr', 'GET', `/inventory/documents/${docA.id}`);
    expect(afterDoc.status, afterDoc.text).toBe(200);
    expectNoCost(afterDoc.text);
    const afterBalances = await api(
      'costMgr',
      'GET',
      `/inventory/balances?warehouseId=${warehouseA}&productId=${productId}`,
    );
    expect(afterBalances.status, afterBalances.text).toBe(200);
    expectNoCost(afterBalances.text);
  });

  it('scopes cost visibility and writes per warehouse branch for a combined role', async () => {
    const productId = await addProduct();
    const keyA = uuidv7();
    const payloadA = receiptBody(productId, '2', { lotCode: 'A1', unitCostVnd: 1100 });
    const createdA = await postReceipt('scopedCost', payloadA, keyA);
    expect(createdA.status, createdA.text).toBe(201);
    expect(createdA.text).not.toContain('__costAllowed');
    const docA = stockDocumentSchema.parse(json(createdA.text));
    expect(docA.lines[0]).toMatchObject({
      lotCode: 'A1',
      supplierLotCode: 'A1',
      unitCostVnd: 1100,
    });
    const replayA = await postReceipt('scopedCost', payloadA, keyA);
    expect(replayA.status, replayA.text).toBe(200);
    expect(replayA.text).not.toContain('__costAllowed');
    expect(stockDocumentSchema.parse(json(replayA.text)).lines[0]).toMatchObject({
      unitCostVnd: 1100,
    });

    const keyB = uuidv7();
    const payloadB = {
      kind: 'receipt',
      warehouseId: warehouseB,
      lines: [{ productId, enteredUnit: 'ea', enteredQuantity: '1', lotCode: 'B1' }],
    };
    const createdB = await postReceipt('scopedCost', payloadB, keyB);
    expect(createdB.status, createdB.text).toBe(201);
    expectNoCost(createdB.text);
    const docB = stockDocumentSchema.parse(json(createdB.text));
    const replayB = await postReceipt('scopedCost', payloadB, keyB);
    expect(replayB.status, replayB.text).toBe(200);
    expectNoCost(replayB.text);
    const docBPriced = docFrom(
      await postReceipt('owner', {
        kind: 'receipt',
        warehouseId: warehouseB,
        lines: [
          {
            productId,
            enteredUnit: 'ea',
            enteredQuantity: '1',
            lotCode: 'B-PRICED',
            unitCostVnd: 1300,
          },
        ],
      }),
    );

    const balancesReply = await api(
      'scopedCost',
      'GET',
      `/inventory/balances?productId=${productId}`,
    );
    expect(balancesReply.status, balancesReply.text).toBe(200);
    expect(balancesReply.text).not.toContain('__costAllowed');
    const balanceItems = (json(balancesReply.text) as { items: Record<string, unknown>[] }).items;
    const rowA = balanceItems.find((row) => row.warehouseId === warehouseA && row.lotCode === 'A1');
    const rowB = balanceItems.find(
      (row) => row.warehouseId === warehouseB && row.lotCode === 'B-PRICED',
    );
    const rowB1 = balanceItems.find(
      (row) => row.warehouseId === warehouseB && row.lotCode === 'B1',
    );
    expect(rowA).toMatchObject({ supplierLotCode: 'A1', unitCostVnd: 1100 });
    expect(rowB).toMatchObject({ supplierLotCode: 'B-PRICED' });
    expect(Object.hasOwn(rowB!, 'unitCostVnd')).toBe(false);
    expect(rowB1).toBeDefined();
    expect(Object.hasOwn(rowB1!, 'unitCostVnd')).toBe(false);

    const movementsReply = await api(
      'scopedCost',
      'GET',
      `/inventory/movements?productId=${productId}`,
    );
    expect(movementsReply.status, movementsReply.text).toBe(200);
    expect(movementsReply.text).not.toContain('__costAllowed');
    const movementItems = (json(movementsReply.text) as { items: Record<string, unknown>[] }).items;
    const movementA = movementItems.find((row) => row.documentId === docA.id);
    const movementB = movementItems.find((row) => row.documentId === docB.id);
    const movementBPriced = movementItems.find((row) => row.documentId === docBPriced.id);
    expect(movementA).toMatchObject({
      warehouseId: warehouseA,
      lotCode: 'A1',
      unitCostVnd: 1100,
    });
    expect(movementBPriced).toMatchObject({ warehouseId: warehouseB, lotCode: 'B-PRICED' });
    expect(Object.hasOwn(movementBPriced!, 'unitCostVnd')).toBe(false);
    expect(movementB).toBeDefined();
    expect(Object.hasOwn(movementB!, 'unitCostVnd')).toBe(false);

    const detailA = await api('scopedCost', 'GET', `/inventory/documents/${docA.id}`);
    expect(detailA.status, detailA.text).toBe(200);
    expect(detailA.text).not.toContain('__costAllowed');
    expect((json(detailA.text) as { lines: Record<string, unknown>[] }).lines[0]).toMatchObject({
      supplierLotCode: 'A1',
      unitCostVnd: 1100,
    });
    const detailB = await api('scopedCost', 'GET', `/inventory/documents/${docBPriced.id}`);
    expect(detailB.status, detailB.text).toBe(200);
    expect(detailB.text).not.toContain('__costAllowed');
    const detailBLine = (json(detailB.text) as { lines: Record<string, unknown>[] }).lines[0]!;
    expect(detailBLine).toMatchObject({ lotCode: 'B-PRICED', supplierLotCode: 'B-PRICED' });
    expect(Object.hasOwn(detailBLine, 'unitCostVnd')).toBe(false);

    const beforeDenied = await dbCounts();
    const deniedDoc = await postReceipt('scopedCost', {
      kind: 'receipt',
      warehouseId: warehouseB,
      lines: [
        {
          productId,
          enteredUnit: 'ea',
          enteredQuantity: '1',
          lotCode: 'B-DENIED',
          unitCostVnd: 1400,
        },
      ],
    });
    expect(codeOf(deniedDoc), deniedDoc.text).toBe('403 PERMISSION_DENIED');
    expect(await dbCounts()).toEqual(beforeDenied);

    const orderBProduct = await addProduct();
    const orderB = await createOrder(orderBProduct, warehouseB);
    const beforeDeniedPo = await dbCounts();
    const deniedPo = await api(
      'scopedCost',
      'POST',
      `/inventory/purchase-orders/${orderB.id}/receipts`,
      {
        lines: [
          {
            lineId: orderB.lines[0]!.id,
            enteredUnit: 'ea',
            enteredQuantity: '1',
            lotCode: 'PO-B',
            unitCostVnd: 1500,
          },
        ],
      },
      uuidv7(),
    );
    expect(codeOf(deniedPo), deniedPo.text).toBe('403 PERMISSION_DENIED');
    expect(await dbCounts()).toEqual(beforeDeniedPo);
    const storedOrderB = purchaseOrderSchema.parse(
      json((await api('owner', 'GET', `/inventory/purchase-orders/${orderB.id}`)).text),
    );
    expect(storedOrderB.lines[0]!.receivedQuantity).toBe('0.000');

    const orderAProduct = await addProduct();
    const orderA = await createOrder(orderAProduct, warehouseA);
    const allowedPo = await api(
      'scopedCost',
      'POST',
      `/inventory/purchase-orders/${orderA.id}/receipts`,
      {
        lines: [
          {
            lineId: orderA.lines[0]!.id,
            enteredUnit: 'ea',
            enteredQuantity: '1',
            lotCode: 'PO-A',
            unitCostVnd: 1600,
          },
        ],
      },
      uuidv7(),
    );
    expect(allowedPo.status, allowedPo.text).toBe(201);
    expect(purchaseOrderReceiptSchema.parse(json(allowedPo.text)).document.lines[0]).toMatchObject({
      lotCode: 'PO-A',
      supplierLotCode: 'PO-A',
      unitCostVnd: 1600,
    });
  });

  it('rejects idempotency key reuse when only the receipt cost changes', async () => {
    const productId = await addProduct();
    const key = uuidv7();
    const payload = receiptBody(productId, '1', { lotCode: 'A1', unitCostVnd: 1000 });
    expect((await postReceipt('owner', payload, key)).status).toBe(201);
    const before = await dbCounts();
    const reused = await postReceipt(
      'owner',
      receiptBody(productId, '1', { lotCode: 'A1', unitCostVnd: 1200 }),
      key,
    );
    expect(codeOf(reused), reused.text).toBe('409 IDEMPOTENCY_KEY_REUSED');
    expect(await dbCounts()).toEqual(before);
  });

  it('rejects reserved receipt lot codes with 422 LOT_CODE_RESERVED', async () => {
    const productId = await addProduct();
    const before = await dbCounts();
    for (const lotCode of ['NB-1', 'nb-1', 'A#1']) {
      const reply = await postReceipt('owner', receiptBody(productId, '1', { lotCode }));
      expect(codeOf(reply), `${lotCode}: ${reply.text}`).toBe('422 LOT_CODE_RESERVED');
    }
    expect(await dbCounts()).toEqual(before);
    const forty = 'A'.repeat(40);
    const accepted = await postReceipt('owner', receiptBody(productId, '1', { lotCode: forty }));
    expect(accepted.status, accepted.text).toBe(201);
    expect(stockDocumentSchema.parse(json(accepted.text)).lines[0]).toMatchObject({
      lotCode: forty,
    });
    const afterAccepted = await dbCounts();
    const tooLong = await postReceipt(
      'owner',
      receiptBody(productId, '1', { lotCode: 'A'.repeat(41) }),
    );
    expect(codeOf(tooLong), tooLong.text).toBe('422 LOT_CODE_TOO_LONG');
    expect(await dbCounts()).toEqual(afterAccepted);
  });

  it('serializes concurrent receipts for one lot code into one lot or a deterministic split', async () => {
    const sameProduct = await addProduct();
    const sameReplies = await Promise.all([
      postReceipt('owner', receiptBody(sameProduct, '1', { lotCode: 'A1', unitCostVnd: 1000 })),
      postReceipt('owner', receiptBody(sameProduct, '1', { lotCode: 'A1', unitCostVnd: 1000 })),
    ]);
    expect(sameReplies.map((reply) => reply.status)).toEqual([201, 201]);
    for (const reply of sameReplies)
      expect(stockDocumentSchema.parse(json(reply.text)).lines[0]).toMatchObject({
        lotCode: 'A1',
        unitCostVnd: 1000,
      });
    expect(
      await sqlRows(sql`SELECT lot_code AS "lotCode" FROM stock_lots
        WHERE product_id=${sameProduct}::uuid ORDER BY lot_code`),
    ).toEqual([{ lotCode: 'A1' }]);
    expect(
      await sqlRows(sql`SELECT quantity::text AS quantity FROM stock_balances
        WHERE warehouse_id=${warehouseA}::uuid AND product_id=${sameProduct}::uuid AND lot_code='A1'`),
    ).toEqual([{ quantity: '2.000' }]);

    const splitProduct = await addProduct();
    const otherReplies = await Promise.all([
      postReceipt('owner', receiptBody(splitProduct, '1', { lotCode: 'A1', unitCostVnd: 1000 })),
      postReceipt('owner', receiptBody(splitProduct, '1', { lotCode: 'A1', unitCostVnd: 1200 })),
    ]);
    expect(otherReplies.map((reply) => reply.status)).toEqual([201, 201]);
    expect(
      otherReplies
        .map((reply) => stockDocumentSchema.parse(json(reply.text)).lines[0]!.lotCode)
        .sort(),
    ).toEqual(['A1', 'A1#2']);
    const lots = await sqlRows<{ lotCode: string; cost: number | null; supplier: string | null }>(
      sql`SELECT lot_code AS "lotCode", unit_cost_vnd::int AS cost,
        supplier_lot_code AS supplier FROM stock_lots
        WHERE product_id=${splitProduct}::uuid ORDER BY lot_code`,
    );
    expect(lots.map((lot) => lot.lotCode)).toEqual(['A1', 'A1#2']);
    expect(lots.map((lot) => lot.cost).sort((a, b) => Number(a) - Number(b))).toEqual([1000, 1200]);
    expect(lots.every((lot) => lot.supplier === 'A1')).toBe(true);
  });

  it('accepts receipt cost on purchase-order receipts, enforces cost_view, and splits a second partial receipt with another cost', async () => {
    const productId = await addProduct();
    const order = await createOrder(productId);
    const lineId = order.lines[0]!.id;
    const first = await api(
      'owner',
      'POST',
      `/inventory/purchase-orders/${order.id}/receipts`,
      {
        lines: [
          {
            lineId,
            enteredUnit: 'ea',
            enteredQuantity: '4',
            lotCode: 'PO1',
            unitCostVnd: 2000,
          },
        ],
      },
      uuidv7(),
    );
    expect(first.status, first.text).toBe(201);
    const firstResult = purchaseOrderReceiptSchema.parse(json(first.text));
    expect(firstResult.document.lines[0]).toMatchObject({
      lotCode: 'PO1',
      supplierLotCode: 'PO1',
      unitCostVnd: 2000,
    });
    expect(firstResult.order.lines[0]!.receivedQuantity).toBe('4.000');
    const beforeDenied = await dbCounts();
    for (const unitCostVnd of [1000, null]) {
      const denied = await api(
        'noCost',
        'POST',
        `/inventory/purchase-orders/${order.id}/receipts`,
        {
          lines: [
            {
              lineId,
              enteredUnit: 'ea',
              enteredQuantity: '1',
              lotCode: 'PO1',
              unitCostVnd,
            },
          ],
        },
        uuidv7(),
      );
      expect(codeOf(denied), denied.text).toBe('403 PERMISSION_DENIED');
    }
    expect(await dbCounts()).toEqual(beforeDenied);
    const second = await api(
      'owner',
      'POST',
      `/inventory/purchase-orders/${order.id}/receipts`,
      {
        lines: [
          {
            lineId,
            enteredUnit: 'ea',
            enteredQuantity: '2',
            lotCode: 'PO1',
            unitCostVnd: 3000,
          },
        ],
      },
      uuidv7(),
    );
    expect(second.status, second.text).toBe(201);
    const secondResult = purchaseOrderReceiptSchema.parse(json(second.text));
    expect(secondResult.document.lines[0]).toMatchObject({
      lotCode: 'PO1#2',
      supplierLotCode: 'PO1',
      unitCostVnd: 3000,
    });
    expect(secondResult.order.lines[0]!.receivedQuantity).toBe('6.000');
    expect(secondResult.order.status).toBe('partially_received');
    expect(
      await sqlRows(sql`SELECT lot_code AS "lotCode", unit_cost_vnd::int AS cost
        FROM stock_lots WHERE product_id=${productId}::uuid ORDER BY lot_code`),
    ).toEqual([
      { lotCode: 'PO1', cost: 2000 },
      { lotCode: 'PO1#2', cost: 3000 },
    ]);
  });

  it('keeps stocktake lots cost-free, splits a priced receipt, and omits cost from alerts, consumption options and audit', async () => {
    const productId = await addProduct();
    const stocktake = docFrom(
      await postReceipt('owner', {
        kind: 'stocktake',
        warehouseId: warehouseA,
        lines: [{ productId, countedQuantity: '5', lotCode: 'STK' }],
      }),
    );
    expect(stocktake.lines[0]).toMatchObject({ lotCode: 'STK', unitCostVnd: null });
    const fetched = await api('owner', 'GET', `/inventory/documents/${stocktake.id}`);
    expect(fetched.status, fetched.text).toBe(200);
    expect(stockDocumentSchema.parse(json(fetched.text)).lines[0]).toMatchObject({
      lotCode: 'STK',
      unitCostVnd: null,
    });
    const priced = docFrom(
      await postReceipt(
        'owner',
        receiptBody(productId, '2', { lotCode: 'STK', unitCostVnd: 1000 }),
      ),
    );
    expect(priced.lines[0]).toMatchObject({
      lotCode: 'STK#2',
      supplierLotCode: 'STK',
      unitCostVnd: 1000,
    });
    const balances = stockBalancePageSchema.parse(
      json(
        (
          await api(
            'owner',
            'GET',
            `/inventory/balances?warehouseId=${warehouseA}&productId=${productId}`,
          )
        ).text,
      ),
    );
    expect(balances.items).toHaveLength(2);
    expect(balances.items.find((item) => item.lotCode === 'STK')).toMatchObject({
      unitCostVnd: null,
      supplierLotCode: null,
    });
    expect(balances.items.find((item) => item.lotCode === 'STK#2')).toMatchObject({
      unitCostVnd: 1000,
      supplierLotCode: 'STK',
    });
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO stock_min_levels
        (tenant_id, warehouse_id, product_id, min_quantity, updated_by)
        VALUES (current_setting('app.tenant_id')::uuid, ${warehouseA}::uuid,
          ${productId}::uuid, 999, ${actors.owner.userId}::uuid)`),
    );
    const alerts = await api('owner', 'GET', '/inventory/alerts?kind=low_stock');
    expect(alerts.status, alerts.text).toBe(200);
    expect(alerts.text).not.toContain('"unitCostVnd"');
    expect(alerts.text).not.toContain('"supplierLotCode"');
    expect(alerts.text).toContain(productId);
    const norms = await api('owner', 'PUT', `/inventory/services/${serviceId}/norms`, {
      expectedVersion: 0,
      lines: [{ productId, quantity: '1' }],
    });
    expect(norms.status, norms.text).toBe(200);
    const options = await api(
      'owner',
      'GET',
      `/inventory/appointments/${appointmentId}/consumption-options`,
    );
    expect(options.status, options.text).toBe(200);
    expect(options.text).not.toContain('"unitCostVnd"');
    expect(options.text).not.toContain('"supplierLotCode"');
    const optionsBody = json(options.text) as {
      lots: {
        warehouseId: string;
        productId: string;
        lotCode: string;
        expiryDate: string | null;
      }[];
    };
    expect(optionsBody.lots.map((lot) => lot.lotCode)).toEqual(
      expect.arrayContaining(['STK', 'STK#2']),
    );
    for (const lot of optionsBody.lots)
      expect(Object.keys(lot).sort()).toEqual([
        'expiryDate',
        'lotCode',
        'productId',
        'warehouseId',
      ]);
    const audits = await sqlRows<{ after: unknown }>(
      sql`SELECT after FROM audit_logs
        WHERE action='inventory.document_posted'
          AND object_id IN (${stocktake.id}::uuid, ${priced.id}::uuid)`,
    );
    expect(audits).toHaveLength(2);
    for (const audit of audits) {
      expect(JSON.stringify(audit.after)).not.toContain('unitCostVnd');
      expect(JSON.stringify(audit.after)).not.toContain('supplierLotCode');
    }
  });
});
