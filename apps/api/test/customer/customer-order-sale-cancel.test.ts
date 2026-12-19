// S25-03e: cancelling an order that sold products posts a `reversal` of its `sale_issue` document in
// the cancel's transaction; an archived product or warehouse refuses the cancel (422) and the order
// stays active. Real HTTP, spa_app under RLS. Every test uses its own product (and, where the
// warehouse matters, its own warehouse) so the shared default warehouse never couples two cases.
import { customerOrderSchema, problemSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';
import { saleRowsOf, seedProduct, seedStock, seedWarehouse } from './sale-stock-fixture.js';

let w: ProfileWorld;
let ownerId: string;
let defaultB: string;
let defaultC: string;

const REASON = 'zz-cancel-reason-marker';

const sell = (
  key: Key,
  customerId: string,
  branchId: string,
  lines: { productId: string; quantity: number }[],
  warehouseId?: string,
) =>
  request(w, key, 'POST', `/customers/${customerId}/orders`, {
    branchId,
    items: lines.map((line) => ({ kind: 'product', ...line, unitPriceVnd: 150_000 })),
    ...(warehouseId === undefined ? {} : { warehouseId }),
  });
const orderOf = (reply: { status: number; text: string }) => {
  expect(reply.status, reply.text).toBe(201);
  return customerOrderSchema.parse(json(reply.text));
};
const cancel = (key: Key, customerId: string, orderId: string) =>
  request(w, key, 'POST', `/customers/${customerId}/orders/${orderId}/cancel`, { reason: REASON });
const cancelled = (reply: { status: number; text: string }) => {
  expect(reply.status, reply.text).toBe(200);
  return customerOrderSchema.parse(json(reply.text));
};
const newProduct = () => seedProduct(w.ta, ownerId);
const stock = (
  warehouseId: string,
  productId: string,
  lots: Parameters<typeof seedStock>[2]['lots'],
) => seedStock(w.ta, ownerId, { warehouseId, productId, lots });

type Balance = { warehouseId: string; lotCode: string; quantity: string };
const balancesOf = (productId: string) =>
  withTenant(
    w.ta,
    async (tx) =>
      (
        await tx.execute<Balance>(sql`SELECT warehouse_id::text AS "warehouseId",
        lot_code AS "lotCode", quantity::text AS quantity FROM stock_balances
        WHERE product_id = ${productId}::uuid ORDER BY warehouse_id, lot_code`)
      ).rows,
  );
/** Balances whose quantity differs from the sum of their movements (must be none). */
const driftOf = (productId: string) =>
  withTenant(
    w.ta,
    async (tx) =>
      (
        await tx.execute<{
          lotCode: string;
        }>(sql`SELECT b.lot_code AS "lotCode" FROM stock_balances b
        WHERE b.product_id = ${productId}::uuid AND b.quantity <> coalesce((
          SELECT sum(m.quantity) FROM stock_movements m WHERE m.warehouse_id = b.warehouse_id
            AND m.product_id = b.product_id AND m.lot_code = b.lot_code), 0)`)
      ).rows,
  );
type Doc = { id: string; kind: string; source: string; reversesDocumentId: string | null };
const reversalsOf = (saleDocumentId: string) =>
  withTenant(
    w.ta,
    async (tx) =>
      (
        await tx.execute<Doc>(sql`SELECT id::text AS id, kind, source,
        reverses_document_id::text AS "reversesDocumentId" FROM stock_documents
        WHERE reverses_document_id = ${saleDocumentId}::uuid`)
      ).rows,
  );
const movementsOfDocument = (documentId: string) =>
  withTenant(
    w.ta,
    async (tx) =>
      (
        await tx.execute<{ lotCode: string; quantity: number; warehouseId: string }>(sql`
        SELECT lot_code AS "lotCode", quantity::float8 AS quantity,
          warehouse_id::text AS "warehouseId" FROM stock_movements
        WHERE document_id = ${documentId}::uuid ORDER BY line_no`)
      ).rows,
  );
const orderStatus = (orderId: string) =>
  withTenant(
    w.ta,
    async (tx) =>
      (
        await tx.execute<{ status: string }>(
          sql`SELECT status FROM customer_orders WHERE id = ${orderId}::uuid`,
        )
      ).rows[0]!.status,
  );
const auditsOf = (orderId: string) =>
  withTenant(
    w.ta,
    async (tx) =>
      (
        await tx.execute<{ action: string; objectId: string; after: Record<string, unknown> }>(sql`
        SELECT action, object_id::text AS "objectId", after FROM audit_logs
        WHERE (action = 'customer.order_cancelled' AND object_id = ${orderId}::uuid)
          OR (action IN ('inventory.document_posted', 'inventory.document_reversed')
            AND after::text LIKE ${`%${orderId}%`})
          OR (action = 'inventory.document_reversed'
            AND after->>'documentId' IN (SELECT id::text FROM stock_documents
              WHERE customer_order_id = ${orderId}::uuid))
        ORDER BY created_at, id`)
      ).rows,
  );
const reversalAuditCount = () =>
  withTenant(
    w.ta,
    async (tx) =>
      (
        await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_logs
        WHERE action = 'inventory.document_reversed'`)
      ).rows[0]!.n,
  );

/** Sells `quantity` of a fresh product (lots L1:2 then L2:5, FEFO order) as the owner. */
async function soldOrder(quantity = 3, warehouseId = defaultB) {
  const productId = await newProduct();
  await stock(warehouseId, productId, [
    { lotCode: 'L1', quantity: '2', expiryDate: '2030-01-01', unitCostVnd: 10_000 },
    { lotCode: 'L2', quantity: '5', expiryDate: '2031-01-01', unitCostVnd: 12_000 },
  ]);
  const before = await balancesOf(productId);
  const order = orderOf(await sell('owner', w.k.kB, w.B, [{ productId, quantity }], warehouseId));
  const sale = (await saleRowsOf(w.ta, order.id)).documents[0]!;
  return { productId, before, order, sale };
}

beforeAll(async () => {
  w = await buildProfileWorld('sale-cancel');
  ownerId = w.actors.owner.userId;
  const planId = await createTestPlan(3, 10, { features: ['inventory'] });
  await insertSubscription(w.ta, { planId, branchQuota: 3, userQuota: 10 });
  await insertSubscription(w.tb, { planId, branchQuota: 3, userQuota: 10 });
  defaultB = await seedWarehouse(w.ta, { branchId: w.B, name: 'Default B', isDefault: true });
  defaultC = await seedWarehouse(w.ta, { branchId: w.C, name: 'Default C', isDefault: true });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('cancel reverses the sale_issue document', () => {
  it('owner sells 3 from lots L1(2) + L2(5), cancels: one reversal, balances back, movements negated', async () => {
    const { productId, before, order, sale } = await soldOrder();
    expect(await balancesOf(productId)).toEqual([
      { warehouseId: defaultB, lotCode: 'L1', quantity: '0.000' },
      { warehouseId: defaultB, lotCode: 'L2', quantity: '4.000' },
    ]);
    const done = cancelled(await cancel('owner', w.k.kB, order.id));
    expect(done.status).toBe('cancelled');
    const reversals = await reversalsOf(sale.id);
    expect(reversals).toHaveLength(1);
    expect(reversals[0]).toMatchObject({
      kind: 'reversal',
      source: 'manual',
      reversesDocumentId: sale.id,
    });
    expect(await balancesOf(productId)).toEqual(before);
    const original = await movementsOfDocument(sale.id);
    const reverse = await movementsOfDocument(reversals[0]!.id);
    expect(original.map((m) => m.quantity)).toEqual([-2, -1]);
    expect(reverse.map((m) => [m.lotCode, m.quantity, m.warehouseId])).toEqual(
      original.map((m) => [m.lotCode, -m.quantity, m.warehouseId]),
    );
    expect(await driftOf(productId)).toEqual([]);
  });

  it('sale → cancel → sale again: the second sale is 201 on restored stock and balances equal the movement sums', async () => {
    const { productId, order } = await soldOrder(7);
    cancelled(await cancel('owner', w.k.kB, order.id));
    const again = orderOf(await sell('owner', w.k.kB, w.B, [{ productId, quantity: 7 }]));
    expect((await saleRowsOf(w.ta, again.id)).documents).toHaveLength(1);
    expect(await driftOf(productId)).toEqual([]);
    expect((await balancesOf(productId)).map((b) => b.quantity)).toEqual(['0.000', '0.000']);
  });

  it('after the cancel the restored lots are sold again in FEFO order', async () => {
    const { productId, order } = await soldOrder(3);
    cancelled(await cancel('owner', w.k.kB, order.id));
    const again = orderOf(await sell('owner', w.k.kB, w.B, [{ productId, quantity: 3 }]));
    const rows = await saleRowsOf(w.ta, again.id);
    expect(rows.movements.map((m) => [m.lotCode, m.quantity])).toEqual([
      ['L1', -2],
      ['L2', -1],
    ]);
  });

  it('a second cancel answers 409 ORDER_NOT_EDITABLE; one reversal, balances unchanged', async () => {
    const { productId, order, sale } = await soldOrder();
    cancelled(await cancel('owner', w.k.kB, order.id));
    const after = await balancesOf(productId);
    expect(codeOf(await cancel('owner', w.k.kB, order.id))).toBe('409 ORDER_NOT_EDITABLE');
    expect(await reversalsOf(sale.id)).toHaveLength(1);
    expect(await balancesOf(productId)).toEqual(after);
  });

  it('a manual reversal of the sale document is 409 REVERSAL_NOT_ALLOWED, before and after the cancel', async () => {
    const { order, sale } = await soldOrder();
    const manual = () =>
      request(w, 'owner', 'POST', `/inventory/documents/${sale.id}/reversal`, {});
    expect(codeOf(await manual())).toBe('409 REVERSAL_NOT_ALLOWED');
    cancelled(await cancel('owner', w.k.kB, order.id));
    expect(codeOf(await manual())).toBe('409 REVERSAL_NOT_ALLOWED');
    expect(await reversalsOf(sale.id)).toHaveLength(1);
  });
});

describe('archived product or warehouse', () => {
  it('an archived product refuses the cancel with 422 PRODUCT_ARCHIVED; the order stays active, nothing changes', async () => {
    const { productId, before, order, sale } = await soldOrder();
    const afterSale = await balancesOf(productId);
    expect(afterSale).not.toEqual(before);
    const auditsBefore = await reversalAuditCount();
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE products SET status = 'archived', archived_at = now()
        WHERE id = ${productId}::uuid`),
    );
    expect(codeOf(await cancel('owner', w.k.kB, order.id))).toBe('422 PRODUCT_ARCHIVED');
    expect(await orderStatus(order.id)).toBe('active');
    expect(await reversalsOf(sale.id)).toEqual([]);
    expect(await balancesOf(productId)).toEqual(afterSale);
    expect(await reversalAuditCount()).toBe(auditsBefore);
    expect((await auditsOf(order.id)).map((a) => a.action)).toEqual(['inventory.document_posted']);
  });

  it('an archived warehouse refuses the cancel with 422 WAREHOUSE_ARCHIVED; the order stays active, nothing changes', async () => {
    const own = await seedWarehouse(w.ta, { branchId: w.B, name: 'Own B' });
    const { productId, order, sale } = await soldOrder(3, own);
    const afterSale = await balancesOf(productId);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE warehouses SET status = 'archived', archived_at = now(),
        is_default = false WHERE id = ${own}::uuid`),
    );
    expect(codeOf(await cancel('owner', w.k.kB, order.id))).toBe('422 WAREHOUSE_ARCHIVED');
    expect(await orderStatus(order.id)).toBe('active');
    expect(await reversalsOf(sale.id)).toEqual([]);
    expect(await balancesOf(productId)).toEqual(afterSale);
    const problem = problemSchema.parse(json((await cancel('owner', w.k.kB, order.id)).text));
    expect(problem.code).toBe('WAREHOUSE_ARCHIVED');
    expect((await auditsOf(order.id)).map((a) => a.action)).toEqual(['inventory.document_posted']);
  });
});

describe('audits', () => {
  it('writes order_cancelled with reversalDocumentId, document_posted (reversal) and document_reversed, no cost, reason or product name', async () => {
    const { productId, order, sale } = await soldOrder();
    cancelled(await cancel('owner', w.k.kB, order.id));
    const reversal = (await reversalsOf(sale.id))[0]!;
    const audits = await auditsOf(order.id);
    const byAction = (action: string, predicate?: (a: Record<string, unknown>) => boolean) =>
      audits.filter((a) => a.action === action && (predicate ? predicate(a.after) : true));
    const cancelAudit = byAction('customer.order_cancelled');
    expect(cancelAudit).toHaveLength(1);
    expect(cancelAudit[0]!.after).toMatchObject({
      status: 'cancelled',
      reversalDocumentId: reversal.id,
    });
    const posted = byAction('inventory.document_posted', (a) => a.kind === 'reversal');
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ objectId: reversal.id });
    expect(posted[0]!.after).toMatchObject({
      documentId: reversal.id,
      kind: 'reversal',
      source: 'manual',
      lineCount: 2,
      warehouseIds: [defaultB],
      customerOrderId: order.id,
    });
    const reversed = byAction('inventory.document_reversed');
    expect(reversed).toHaveLength(1);
    expect(reversed[0]).toMatchObject({
      objectId: sale.id,
      after: { documentId: sale.id, reversalId: reversal.id },
    });
    const name = await withTenant(
      w.ta,
      async (tx) =>
        (
          await tx.execute<{ name: string }>(
            sql`SELECT name FROM products WHERE id = ${productId}::uuid`,
          )
        ).rows[0]!.name,
    );
    for (const audit of [...cancelAudit, ...posted, ...reversed]) {
      const text = JSON.stringify(audit.after);
      expect(text).not.toMatch(/cost|reason/i);
      expect(text).not.toContain(name);
    }
  });

  it('a service-only cancel keeps the original audit shape (no reversalDocumentId, no stock audits)', async () => {
    const serviceId = uuidv7();
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
        VALUES (${serviceId}, ${w.ta}, 'Treatment', 30, 0)`),
    );
    const order = orderOf(
      await request(w, 'owner', 'POST', `/customers/${w.k.kB}/orders`, {
        branchId: w.B,
        items: [{ kind: 'service', serviceId, unitPriceVnd: 100_000 }],
      }),
    );
    cancelled(await cancel('owner', w.k.kB, order.id));
    const audits = await auditsOf(order.id);
    expect(audits.map((a) => a.action)).toEqual(['customer.order_cancelled']);
    expect(audits[0]!.after).not.toHaveProperty('reversalDocumentId');
    expect((await saleRowsOf(w.ta, order.id)).documents).toEqual([]);
  });
});

describe('permissions', () => {
  it('owner 200; mgrB at B 200', async () => {
    const mine = await soldOrder();
    cancelled(await cancel('owner', w.k.kB, mine.order.id));
    const theirs = await soldOrder();
    cancelled(await cancel('mgrB', w.k.kB, theirs.order.id));
    expect(await reversalsOf(theirs.sale.id)).toHaveLength(1);
  });

  it('saleB (customer.order, no inventory reader) cancelling a product order is 403 PERMISSION_DENIED and the order stays active', async () => {
    const productId = await newProduct();
    await stock(defaultB, productId, [{ lotCode: 'P-1', quantity: '10' }]);
    const order = orderOf(await sell('owner', w.k.kSale, w.B, [{ productId, quantity: 2 }]));
    const afterSale = await balancesOf(productId);
    expect(codeOf(await cancel('saleB', w.k.kSale, order.id))).toBe('403 PERMISSION_DENIED');
    expect(await orderStatus(order.id)).toBe('active');
    expect(await balancesOf(productId)).toEqual(afterSale);
    const sale = (await saleRowsOf(w.ta, order.id)).documents[0]!;
    expect(await reversalsOf(sale.id)).toEqual([]);
  });

  it('mgrB for an order of branch C is 404; a tenant B actor gets the same 404 body as an unknown id', async () => {
    const productId = await newProduct();
    await stock(defaultC, productId, [{ lotCode: 'C-1', quantity: '10' }]);
    const order = orderOf(await sell('owner', w.k.kC, w.C, [{ productId, quantity: 1 }], defaultC));
    expect(codeOf(await cancel('mgrB', w.k.kC, order.id))).toBe('404 NOT_FOUND');
    const foreign = await cancel('ownerT2', w.k.kC, order.id);
    const unknown = await cancel('ownerT2', w.k.kC, uuidv7());
    expect(codeOf(foreign)).toBe('404 NOT_FOUND');
    expect(problemOf(foreign.text)).toEqual(problemOf(unknown.text));
    expect(await orderStatus(order.id)).toBe('active');
  });
});

describe('regression: orders without a sale document', () => {
  it('cancelling a service-only order writes no stock document and needs no inventory permission (saleB 200)', async () => {
    const serviceId = uuidv7();
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
        VALUES (${serviceId}, ${w.ta}, 'Treatment service-only', 30, 0)`),
    );
    const order = orderOf(
      await request(w, 'saleB', 'POST', `/customers/${w.k.kSale}/orders`, {
        branchId: w.B,
        items: [{ kind: 'service', serviceId, unitPriceVnd: 100_000 }],
      }),
    );
    const documentsBefore = await withTenant(
      w.ta,
      async (tx) =>
        (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM stock_documents`))
          .rows[0]!.n,
    );
    expect(cancelled(await cancel('saleB', w.k.kSale, order.id)).status).toBe('cancelled');
    const documentsAfter = await withTenant(
      w.ta,
      async (tx) =>
        (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM stock_documents`))
          .rows[0]!.n,
    );
    expect(documentsAfter).toBe(documentsBefore);
  });
});
