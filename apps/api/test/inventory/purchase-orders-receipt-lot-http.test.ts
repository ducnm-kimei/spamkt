// S8-16c: receipt-lot lookup contract over real HTTP, permissions and spa_app RLS.
import {
  PLAN_FEATURE_INVENTORY,
  productSchema,
  purchaseOrderSchema,
  supplierSchema,
  warehouseSchema,
  type PurchaseOrder,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import {
  bindHost,
  codeOf,
  json,
  type Server,
  type SignedIn,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Actor = 'owner' | 'manager' | 'doctor' | 'sale' | 'otherOwner' | 'disabledOwner';
let server: Server;
let tenantA: string;
let product: string;
let otherProduct: string;
let foreignProduct: string;
let supplier: string;
let foreignSupplier: string;
let branchWarehouse: string;
let foreignWarehouse: string;
let branchOrder: PurchaseOrder;
let centralOrder: PurchaseOrder;
const actors = {} as Record<Actor, SignedIn>;
const HOST = {
  a: `receipt-lot-${uuidv7()}.spa.localhost`,
  b: `receipt-lot-b-${uuidv7()}.spa.localhost`,
  c: `receipt-lot-c-${uuidv7()}.spa.localhost`,
};
const ROOT = '/inventory/purchase-orders';
const call = (
  path: string,
  actor: Actor = 'owner',
  method = 'GET',
  body?: unknown,
  idempotencyKey?: string,
) =>
  send(
    server.port,
    method,
    `${actor === 'otherOwner' ? HOST.b : actor === 'disabledOwner' ? HOST.c : HOST.a}:${server.port}`,
    path,
    {
      lines: [
        ['authorization', `Bearer ${actors[actor].token}`],
        ...(idempotencyKey === undefined ? [] : [['Idempotency-Key', idempotencyKey] as const]),
      ],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
async function created(path: string, body: unknown, actor: Actor = 'owner') {
  const reply = await call(path, actor, 'POST', body);
  expect(reply.status, reply.text).toBe(201);
  return json(reply.text);
}
const lookupPath = (
  order: Pick<PurchaseOrder, 'id'>,
  productId = product,
  lotCode = 'Unknown-Lot',
) => `${ROOT}/${order.id}/receipt-lot?${new URLSearchParams({ productId, lotCode })}`;

async function createOrder(
  actor: Actor = 'owner',
  productId = product,
  approved = true,
): Promise<PurchaseOrder> {
  const isForeign = actor === 'otherOwner';
  const order = purchaseOrderSchema.parse(
    await created(
      ROOT,
      {
        supplierId: isForeign ? foreignSupplier : supplier,
        warehouseId: isForeign ? foreignWarehouse : branchWarehouse,
        lines: [{ productId, enteredUnit: 'ea', enteredQuantity: '10' }],
      },
      actor,
    ),
  );
  if (!approved) return order;
  const reply = await call(`${ROOT}/${order.id}/approve`, actor, 'POST', {
    expectedVersion: order.version,
  });
  expect(reply.status, reply.text).toBe(200);
  return purchaseOrderSchema.parse(json(reply.text));
}

async function receiveLot(
  order: PurchaseOrder,
  lotCode: string,
  expiryDate?: string,
  actor: Actor = 'owner',
) {
  const reply = await call(
    `${ROOT}/${order.id}/receipts`,
    actor,
    'POST',
    {
      lines: [
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'ea',
          enteredQuantity: '1',
          lotCode,
          ...(expiryDate === undefined ? {} : { expiryDate }),
        },
      ],
    },
    uuidv7(),
  );
  expect(reply.status, reply.text).toBe(201);
}

const snapshot = (orderId: string) =>
  withTenant(
    tenantA,
    async (tx) =>
      (
        await tx.execute(sql`SELECT
        (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.id), '[]'::jsonb)
          FROM purchase_orders o WHERE o.id = ${orderId}::uuid) AS orders,
        (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id), '[]'::jsonb)
          FROM purchase_order_lines l WHERE l.purchase_order_id = ${orderId}::uuid) AS lines,
        (SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]'::jsonb) FROM stock_documents d) AS documents,
        (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.id), '[]'::jsonb) FROM stock_movements m) AS movements,
        (SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.warehouse_id, b.product_id, b.lot_code), '[]'::jsonb)
          FROM stock_balances b) AS balances,
        (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.id), '[]'::jsonb) FROM audit_logs a) AS audits,
        (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.id), '[]'::jsonb) FROM outbox_events e) AS outbox`)
      ).rows,
  );

beforeAll(async () => {
  const [tenant, tenantB, tenantC] = await Promise.all([
    createTestTenant(),
    createTestTenant(),
    createTestTenant(),
  ]);
  tenantA = tenant;
  const plan = await createTestPlan(1, 5, { features: [PLAN_FEATURE_INVENTORY] });
  const disabledPlan = await createTestPlan(1, 5, { features: [] });
  let branchA = '';
  for (const tenantId of [tenantA, tenantB, tenantC]) {
    await insertSubscription(tenantId, {
      planId: tenantId === tenantC ? disabledPlan : plan,
      branchQuota: 1,
      userQuota: 5,
    });
    const branchId = uuidv7();
    if (tenantId === tenantA) branchA = branchId;
    await withTenant(tenantId, (tx) =>
      tx.insert(branches).values({ id: branchId, tenantId, name: 'Receipt lot branch' }),
    );
    const roles = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
    const people =
      tenantId === tenantA
        ? ([
            ['owner', 'owner'],
            ['manager', 'manager'],
            ['doctor', 'doctor'],
            ['sale', 'sale'],
          ] as const)
        : tenantId === tenantB
          ? ([['otherOwner', 'owner']] as const)
          : ([['disabledOwner', 'owner']] as const);
    for (const [actor, role] of people) {
      actors[actor] = await signedIn(tenantId, `Receipt lot ${actor}`);
      await withTenant(tenantId, (tx) =>
        tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[actor].userId,
          roleId: roles[role],
          branchId: role === 'owner' ? null : branchId,
        }),
      );
    }
  }
  bindHost(HOST.a, tenantA);
  bindHost(HOST.b, tenantB);
  bindHost(HOST.c, tenantC);
  server = await startServer();
  supplier = supplierSchema.parse(
    await created('/inventory/suppliers', { name: 'Receipt lot supplier' }),
  ).id;
  product = productSchema.parse(
    await created('/inventory/products', {
      code: 'RECEIPT-LOT',
      name: 'Receipt lot product',
      kind: 'consumable',
      baseUnit: 'ea',
    }),
  ).id;
  otherProduct = productSchema.parse(
    await created('/inventory/products', {
      code: 'RECEIPT-LOT-OTHER',
      name: 'Receipt lot other product',
      kind: 'consumable',
      baseUnit: 'ea',
    }),
  ).id;
  const orders: PurchaseOrder[] = [];
  for (const branchId of [branchA, null]) {
    const warehouse = warehouseSchema.parse(
      await created('/inventory/warehouses', {
        name: branchId === null ? 'Receipt lot central' : 'Receipt lot branch',
        branchId,
      }),
    );
    if (branchId !== null) branchWarehouse = warehouse.id;
    const draft = purchaseOrderSchema.parse(
      await created(ROOT, {
        supplierId: supplier,
        warehouseId: warehouse.id,
        lines: [{ productId: product, enteredUnit: 'ea', enteredQuantity: '1' }],
      }),
    );
    const reply = await call(`${ROOT}/${draft.id}/approve`, 'owner', 'POST', {
      expectedVersion: draft.version,
    });
    expect(reply.status, reply.text).toBe(200);
    const approved = purchaseOrderSchema.parse(json(reply.text));
    expect(approved.status).toBe('approved');
    expect(approved.lines[0]?.productId).toBe(product);
    orders.push(approved);
  }
  [branchOrder, centralOrder] = [orders[0]!, orders[1]!];
  foreignSupplier = supplierSchema.parse(
    await created('/inventory/suppliers', { name: 'Receipt lot foreign supplier' }, 'otherOwner'),
  ).id;
  foreignProduct = productSchema.parse(
    await created(
      '/inventory/products',
      {
        code: 'RECEIPT-LOT-FOREIGN',
        name: 'Receipt lot foreign product',
        kind: 'consumable',
        baseUnit: 'ea',
      },
      'otherOwner',
    ),
  ).id;
  foreignWarehouse = warehouseSchema.parse(
    await created(
      '/inventory/warehouses',
      { name: 'Receipt lot foreign warehouse', branchId: null },
      'otherOwner',
    ),
  ).id;
}, 60_000);

afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('purchase order receipt-lot HTTP', () => {
  it.each(['owner', 'manager'] as const)(
    'returns exactly an absent lot and no-store for a covered approved order (%s)',
    async (actor) => {
      const reply = await call(lookupPath(branchOrder), actor);
      expect(reply.status, reply.text).toBe(200);
      expect(json(reply.text)).toEqual({ exists: false, expiryDate: null });
      expect(reply.headers['cache-control']).toBe('no-store');
    },
  );

  it.each(['doctor', 'sale'] as const)('denies %s without inventory.manage', async (actor) => {
    expect(codeOf(await call(lookupPath(branchOrder), actor))).toBe('403 PERMISSION_DENIED');
  });

  it('hides a central order from a branch manager', async () => {
    expect(codeOf(await call(lookupPath(centralOrder), 'manager'))).toBe('404 NOT_FOUND');
  });

  it('hides an order from another tenant even with inventory.manage', async () => {
    expect(codeOf(await call(lookupPath(branchOrder), 'otherOwner'))).toBe('404 NOT_FOUND');
  });

  it('returns real receipt lots with exact case-sensitive codes and nullable expiry', async () => {
    const order = await createOrder();
    await receiveLot(order, 'Case-Sensitive-Lot', '2027-02-28');
    await receiveLot(order, 'No-Expiry-Lot');

    const withExpiry = await call(lookupPath(order, product, 'Case-Sensitive-Lot'));
    expect(withExpiry.status, withExpiry.text).toBe(200);
    expect(json(withExpiry.text)).toEqual({ exists: true, expiryDate: '2027-02-28' });

    const withoutExpiry = await call(lookupPath(order, product, 'No-Expiry-Lot'));
    expect(withoutExpiry.status, withoutExpiry.text).toBe(200);
    expect(json(withoutExpiry.text)).toEqual({ exists: true, expiryDate: null });

    const differentCase = await call(lookupPath(order, product, 'case-sensitive-lot'));
    expect(differentCase.status, differentCase.text).toBe(200);
    expect(json(differentCase.text)).toEqual({ exists: false, expiryDate: null });

    const unknown = await call(lookupPath(order, product, 'No-Such-Lot'));
    expect(unknown.status, unknown.text).toBe(200);
    expect(json(unknown.text)).toEqual({ exists: false, expiryDate: null });
  });

  it('does not disclose a same-code lot owned by another product or tenant', async () => {
    const localOrder = await createOrder();
    const otherProductOrder = await createOrder('owner', otherProduct);
    const foreignOrder = await createOrder('otherOwner', foreignProduct);
    const sharedCode = `Collision-${uuidv7().slice(-8)}`;
    await receiveLot(otherProductOrder, sharedCode);
    await receiveLot(foreignOrder, sharedCode, undefined, 'otherOwner');

    const reply = await call(lookupPath(localOrder, product, sharedCode));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({ exists: false, expiryDate: null });
  });

  it('checks order-product binding before rejecting a non-receivable order', async () => {
    const approved = await createOrder();
    expect(codeOf(await call(lookupPath(approved, otherProduct, 'Any-Lot')))).toBe('404 NOT_FOUND');

    const draft = await createOrder('owner', product, false);
    expect(codeOf(await call(lookupPath(draft, product, 'Any-Lot')))).toBe(
      '409 INVALID_TRANSITION',
    );
    expect(codeOf(await call(lookupPath(draft, otherProduct, 'Any-Lot')))).toBe('404 NOT_FOUND');
  });

  it('checks the inventory plan before malformed order or query validation', async () => {
    const malformedOrder = await call(
      `${ROOT}/not-a-uuid/receipt-lot?productId=${product}&lotCode=Valid-Lot`,
      'disabledOwner',
    );
    expect(codeOf(malformedOrder)).toBe('403 INVENTORY_DISABLED');

    const malformedQuery = await call(
      `${ROOT}/${uuidv7()}/receipt-lot?productId=bad&lotCode=`,
      'disabledOwner',
    );
    expect(codeOf(malformedQuery)).toBe('403 INVENTORY_DISABLED');
  });

  it.each(['product', 'warehouse'] as const)(
    'rejects an archived receiving %s and restores the fixture',
    async (reference) => {
      const order = await createOrder();
      const table = reference === 'product' ? 'products' : 'warehouses';
      const id = reference === 'product' ? product : branchWarehouse;
      const error = reference === 'product' ? 'PRODUCT_ARCHIVED' : 'WAREHOUSE_ARCHIVED';
      try {
        await withTenant(tenantA, (tx) =>
          tx.execute(sql`UPDATE ${sql.identifier(table)}
            SET status = 'archived', archived_at = now() WHERE id = ${id}::uuid`),
        );
        expect(codeOf(await call(lookupPath(order)))).toBe(`422 ${error}`);
      } finally {
        await withTenant(tenantA, (tx) =>
          tx.execute(sql`UPDATE ${sql.identifier(table)}
            SET status = 'active', archived_at = NULL WHERE id = ${id}::uuid`),
        );
      }
    },
  );

  it('leaves order, stock ledger, balance, audit and outbox state unchanged on lookup', async () => {
    const order = await createOrder();
    const lotCode = `Read-Only-${uuidv7().slice(-8)}`;
    await receiveLot(order, lotCode, '2027-06-30');
    const before = await snapshot(order.id);

    const reply = await call(lookupPath(order, product, lotCode));

    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).toEqual({ exists: true, expiryDate: '2027-06-30' });
    expect(await snapshot(order.id)).toEqual(before);
  });

  const badQueries: [string, (id: string) => string][] = [
    ['missing query', () => ''],
    ['missing productId', () => 'lotCode=Unknown-Lot'],
    ['missing lotCode', (id) => `productId=${id}`],
    ['malformed product UUID', () => 'productId=bad&lotCode=Unknown-Lot'],
    ['empty lotCode', (id) => `productId=${id}&lotCode=`],
    ['41-character lotCode', (id) => `productId=${id}&lotCode=${'L'.repeat(41)}`],
    ['repeated productId', (id) => `productId=${id}&productId=${id}&lotCode=Unknown-Lot`],
    ['repeated lotCode', (id) => `productId=${id}&lotCode=A&lotCode=B`],
    ['unknown warehouse input', (id) => `productId=${id}&lotCode=A&warehouseId=${uuidv7()}`],
    ['NUL lotCode', (id) => `productId=${id}&lotCode=bad%00lot`],
  ];
  it.each(badQueries)('rejects a bad query: %s', async (_name, query) => {
    const reply = await call(`${ROOT}/${branchOrder.id}/receipt-lot?${query(product)}`);
    expect(codeOf(reply)).toBe('400 BAD_REQUEST');
  });
});
