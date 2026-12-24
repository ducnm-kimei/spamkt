// S33-03b: postSaleReturn puts returned products back into the lots their order sold them from, on a
// `sale_return` stock document. Orders are sold through the real HTTP route; the function runs as
// spa_app under RLS, with the order row locked first as its contract asks. Every test has its own
// product (and its own warehouse where that matters).
import { customerOrderSchema } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  postSaleReturn,
  type SaleReturnDocument,
} from '../../src/modules/customer/billing/sale-return.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { json } from '../support/session-http.js';
import { buildProfileWorld, type ProfileWorld, request } from './customer-profile-fixture.js';
import { type SeedLot, seedProduct, seedStock, seedWarehouse } from './sale-stock-fixture.js';

const ROUNDS = 10;
const EXCEEDED = 'sale return exceeds the sold lots';
const LOTS: SeedLot[] = [
  { lotCode: 'L1', quantity: '2', expiryDate: '2030-01-01', unitCostVnd: 10_000 },
  { lotCode: 'L2', quantity: '5', expiryDate: '2031-01-01', unitCostVnd: 12_000 },
];

let w: ProfileWorld;
let ownerId: string;
let defaultB: string;

type Line = { productId: string; quantity: number };

const rows = <T extends Record<string, unknown>>(q: SQL) =>
  withTenant(w.ta, async (tx) => (await tx.execute<T>(q)).rows);

async function sell(lines: Line[], warehouseId = defaultB): Promise<string> {
  const reply = await request(w, 'owner', 'POST', `/customers/${w.k.kB}/orders`, {
    branchId: w.B,
    items: lines.map((line) => ({ kind: 'product', ...line, unitPriceVnd: 150_000 })),
    warehouseId,
  });
  expect(reply.status, reply.text).toBe(201);
  return customerOrderSchema.parse(json(reply.text)).id;
}

/** Sells `quantity` of a fresh product: L1 (2) first, then L2 (5). */
async function soldOrder(quantity = 3, warehouseId = defaultB, lots = LOTS) {
  const productId = await seedProduct(w.ta, ownerId);
  await seedStock(w.ta, ownerId, { warehouseId, productId, lots });
  const before = await balancesOf(productId);
  const orderId = await sell([{ productId, quantity }], warehouseId);
  return { productId, orderId, before };
}

/** What the caller does: lock the order row, then post the return. */
async function giveBackIn(tx: Tx, orderId: string, lines: Line[]): Promise<SaleReturnDocument> {
  await tx.execute(sql`SELECT id FROM customer_orders WHERE id = ${orderId}::uuid FOR UPDATE`);
  return postSaleReturn(tx, { orderId, actorUserId: ownerId, lines });
}
const giveBack = (orderId: string, lines: Line[], tenantId = w.ta) =>
  withTenant(tenantId, (tx) => giveBackIn(tx, orderId, lines));

/** `{ lot: quantity }` of a product, over all its warehouses. */
async function balancesOf(productId: string): Promise<Record<string, string>> {
  const found = await rows<{ lotCode: string; quantity: string }>(
    sql`SELECT lot_code AS "lotCode", quantity::text AS quantity FROM stock_balances
      WHERE product_id = ${productId}::uuid`,
  );
  return Object.fromEntries(found.map((row) => [row.lotCode, row.quantity]));
}
/** Balances whose quantity differs from the sum of their movements (must be none). */
const driftOf = (productId: string) =>
  rows(sql`SELECT b.lot_code AS "lotCode" FROM stock_balances b
    WHERE b.product_id = ${productId}::uuid AND b.quantity <> coalesce((
      SELECT sum(m.quantity) FROM stock_movements m WHERE m.warehouse_id = b.warehouse_id
        AND m.product_id = b.product_id AND m.lot_code = b.lot_code), 0)`);
const returnDocumentsOf = (orderId: string) =>
  rows<{ id: string }>(sql`SELECT id::text AS id, code, kind, source, reason_code AS "reasonCode",
      note, warehouse_id::text AS "warehouseId", dest_warehouse_id AS "destWarehouseId",
      created_by::text AS "createdBy"
    FROM stock_documents WHERE customer_order_id = ${orderId}::uuid AND kind = 'sale_return'
    ORDER BY id`);
const movementsOf = (documentId: string) =>
  rows(sql`SELECT line_no AS "lineNo", kind, lot_code AS "lotCode", quantity::text AS quantity,
      entered_unit AS "enteredUnit", expiry_date::text AS "expiryDate",
      unit_cost_vnd AS "unitCostVnd", warehouse_id::text AS "warehouseId"
    FROM stock_movements WHERE document_id = ${documentId}::uuid ORDER BY line_no`);

const errorOf = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );
async function expect422(run: Promise<unknown>, code: string) {
  const error = await errorOf(run);
  expect(error).toBeInstanceOf(AppException);
  expect([(error as AppException).getStatus(), (error as AppException).code]).toEqual([422, code]);
}

beforeAll(async () => {
  w = await buildProfileWorld('sale-return');
  ownerId = w.actors.owner.userId;
  const planId = await createTestPlan(3, 10, { features: ['inventory'] });
  await insertSubscription(w.ta, { planId, branchQuota: 3, userQuota: 10 });
  await insertSubscription(w.tb, { planId, branchQuota: 3, userQuota: 10 });
  defaultB = await seedWarehouse(w.ta, { branchId: w.B, name: 'Default B', isDefault: true });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('postSaleReturn: back to the sold lots', () => {
  it('fills the lots in sale order until the stock is what it was before the sale', async () => {
    const { productId, orderId, before } = await soldOrder(3);
    expect(await balancesOf(productId)).toEqual({ L1: '0.000', L2: '4.000' });

    expect(await giveBack(orderId, [{ productId, quantity: 1 }])).toMatchObject({
      warehouseId: defaultB,
      lineCount: 1,
    });
    expect(await balancesOf(productId)).toEqual({ L1: '1.000', L2: '4.000' });
    expect(await driftOf(productId)).toEqual([]);

    expect(await giveBack(orderId, [{ productId, quantity: 2 }])).toMatchObject({ lineCount: 2 });
    expect(await balancesOf(productId)).toEqual({ L1: '2.000', L2: '5.000' });
    expect(await balancesOf(productId)).toEqual(before);
    expect(await driftOf(productId)).toEqual([]);
    expect(await returnDocumentsOf(orderId)).toHaveLength(2);
  });

  it('writes one document linked to the order, with the lot expiry and no cost or note', async () => {
    const own = await seedWarehouse(w.ta, { branchId: w.B, name: 'Own document' });
    const { productId, orderId } = await soldOrder(3, own);
    const posted = await giveBack(orderId.toUpperCase(), [
      { productId: productId.toUpperCase(), quantity: 3 },
    ]);
    expect(posted).toMatchObject({ warehouseId: own, lineCount: 2 });
    expect(await returnDocumentsOf(orderId)).toEqual([
      {
        id: posted.documentId,
        code: expect.stringMatching(/^TH-/),
        kind: 'sale_return',
        source: 'manual',
        reasonCode: 'customer_return',
        note: null,
        warehouseId: own,
        destWarehouseId: null,
        createdBy: ownerId,
      },
    ]);
    const common = {
      kind: 'sale_return',
      enteredUnit: 'cai',
      unitCostVnd: null,
      warehouseId: own,
    };
    expect(await movementsOf(posted.documentId)).toEqual([
      { ...common, lineNo: 1, lotCode: 'L1', quantity: '2.000', expiryDate: '2030-01-01' },
      { ...common, lineNo: 2, lotCode: 'L2', quantity: '1.000', expiryDate: '2031-01-01' },
    ]);
  });

  it('leaves the lot costs alone, so two returns are worth what the sale cost', async () => {
    const { productId, orderId } = await soldOrder(3);
    const costs = () =>
      rows(sql`SELECT lot_code AS "lotCode", unit_cost_vnd::int AS cost FROM stock_lots
        WHERE product_id = ${productId}::uuid ORDER BY lot_code`);
    const costsBefore = await costs();
    expect(costsBefore).toEqual([
      { lotCode: 'L1', cost: 10_000 },
      { lotCode: 'L2', cost: 12_000 },
    ]);
    await giveBack(orderId, [{ productId, quantity: 1 }]);
    await giveBack(orderId, [{ productId, quantity: 2 }]);
    expect(await costs()).toEqual(costsBefore);
    const [worth] = await rows(sql`SELECT
        (SELECT sum(m.quantity * l.unit_cost_vnd)::int FROM stock_movements m
          JOIN stock_documents d ON d.tenant_id = m.tenant_id AND d.id = m.document_id
          JOIN stock_lots l ON l.tenant_id = m.tenant_id AND l.product_id = m.product_id
            AND l.lot_code = m.lot_code
          WHERE d.customer_order_id = ${orderId}::uuid AND d.kind = 'sale_return') AS returned,
        (SELECT cost_total_vnd::int FROM customer_order_items
          WHERE order_id = ${orderId}::uuid) AS sold`);
    expect(worth).toEqual({ returned: 32_000, sold: 32_000 });
  });

  it('gives a product without lots back to the lot without a code', async () => {
    const { productId, orderId } = await soldOrder(2, defaultB, [{ lotCode: '', quantity: '4' }]);
    expect(await balancesOf(productId)).toEqual({ '': '2.000' });
    await giveBack(orderId, [{ productId, quantity: 2 }]);
    expect(await balancesOf(productId)).toEqual({ '': '4.000' });
    expect(await driftOf(productId)).toEqual([]);
  });

  it('adds up two lines of one product: one ledger line per lot', async () => {
    const { productId, orderId } = await soldOrder(3);
    const posted = await giveBack(orderId, [
      { productId, quantity: 1 },
      { productId: productId.toUpperCase(), quantity: 2 },
    ]);
    expect(posted.lineCount).toBe(2);
    expect(await movementsOf(posted.documentId)).toMatchObject([
      { lotCode: 'L1', quantity: '2.000' },
      { lotCode: 'L2', quantity: '1.000' },
    ]);
  });

  it('puts two products of one order on one document, each into its own lots', async () => {
    const first = await seedProduct(w.ta, ownerId);
    const second = await seedProduct(w.ta, ownerId);
    for (const productId of [first, second])
      await seedStock(w.ta, ownerId, { warehouseId: defaultB, productId, lots: LOTS });
    const orderId = await sell([
      { productId: first, quantity: 3 },
      { productId: second, quantity: 1 },
    ]);
    const posted = await giveBack(orderId, [
      { productId: second, quantity: 1 },
      { productId: first, quantity: 3 },
    ]);
    expect(posted.lineCount).toBe(3);
    for (const productId of [first, second]) {
      expect(await balancesOf(productId)).toEqual({ L1: '2.000', L2: '5.000' });
      expect(await driftOf(productId)).toEqual([]);
    }
  });

  it('refills lots that were sold out', async () => {
    const { productId, orderId } = await soldOrder(7);
    expect(await balancesOf(productId)).toEqual({ L1: '0.000', L2: '0.000' });
    await giveBack(orderId, [{ productId, quantity: 4 }]);
    expect(await balancesOf(productId)).toEqual({ L1: '2.000', L2: '2.000' });
    expect(await driftOf(productId)).toEqual([]);
  });
});

describe('postSaleReturn: refusals write nothing', () => {
  async function expectUntouched(orderId: string, productId: string, afterSale: object) {
    expect(await returnDocumentsOf(orderId)).toEqual([]);
    expect(await balancesOf(productId)).toEqual(afterSale);
    expect(await driftOf(productId)).toEqual([]);
  }

  it('throws RangeError for no lines or a bad quantity', async () => {
    const { productId, orderId } = await soldOrder(3);
    const afterSale = await balancesOf(productId);
    await expect(giveBack(orderId, [])).rejects.toThrow(RangeError);
    for (const quantity of [0, -1, 1.5, Number.NaN])
      await expect(giveBack(orderId, [{ productId, quantity }])).rejects.toThrow(RangeError);
    await expectUntouched(orderId, productId, afterSale);
  });

  it('throws for more than was sold, in one line or two', async () => {
    const { productId, orderId } = await soldOrder(3);
    const afterSale = await balancesOf(productId);
    await expect(giveBack(orderId, [{ productId, quantity: 4 }])).rejects.toThrow(EXCEEDED);
    await expect(
      giveBack(orderId, [
        { productId, quantity: 2 },
        { productId, quantity: 2 },
      ]),
    ).rejects.toThrow(EXCEEDED);
    await expectUntouched(orderId, productId, afterSale);
  });

  it('throws for a product the order did not sell', async () => {
    const { productId, orderId } = await soldOrder(3);
    const afterSale = await balancesOf(productId);
    const other = await soldOrder(1);
    await expect(
      giveBack(orderId, [
        { productId, quantity: 1 },
        { productId: other.productId, quantity: 1 },
      ]),
    ).rejects.toThrow(EXCEEDED);
    await expectUntouched(orderId, productId, afterSale);
  });

  it('throws for an order without a sale document', async () => {
    const productId = await seedProduct(w.ta, ownerId);
    const orderId = uuidv7();
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
        VALUES (${orderId}, ${w.ta}, ${w.k.kB}, ${w.B}, ${ownerId})`),
    );
    await expect(giveBack(orderId, [{ productId, quantity: 1 }])).rejects.toThrow(
      'sale document missing',
    );
    expect(await returnDocumentsOf(orderId)).toEqual([]);
  });

  it('passes 422 PRODUCT_ARCHIVED through', async () => {
    const { productId, orderId } = await soldOrder(3);
    const afterSale = await balancesOf(productId);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE products SET status = 'archived', archived_at = now()
        WHERE id = ${productId}::uuid`),
    );
    await expect422(giveBack(orderId, [{ productId, quantity: 1 }]), 'PRODUCT_ARCHIVED');
    await expectUntouched(orderId, productId, afterSale);
  });

  it('passes 422 WAREHOUSE_ARCHIVED through', async () => {
    const own = await seedWarehouse(w.ta, { branchId: w.B, name: 'Own archived' });
    const { productId, orderId } = await soldOrder(3, own);
    const afterSale = await balancesOf(productId);
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE warehouses SET status = 'archived', archived_at = now()
        WHERE id = ${own}::uuid`),
    );
    await expect422(giveBack(orderId, [{ productId, quantity: 1 }]), 'WAREHOUSE_ARCHIVED');
    await expectUntouched(orderId, productId, afterSale);
  });

  it('is stopped by the database on a cancelled order', async () => {
    const { productId, orderId } = await soldOrder(3);
    const afterSale = await balancesOf(productId);
    // A raw write: cancelOrder would also have reversed the sale document.
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`UPDATE customer_orders SET status = 'cancelled', cancel_reason = 'raw',
        version = version + 1, updated_at = now() WHERE id = ${orderId}::uuid`),
    );
    const error = await errorOf(giveBack(orderId, [{ productId, quantity: 1 }]));
    expect((error as { cause?: unknown }).cause).toMatchObject({
      code: '23514',
      constraint: 'stock_movements_sale_return_order_active',
    });
    await expectUntouched(orderId, productId, afterSale);
  });

  it('sees nothing from another tenant', async () => {
    const { productId, orderId } = await soldOrder(3);
    const afterSale = await balancesOf(productId);
    await expect(giveBack(orderId, [{ productId, quantity: 1 }], w.tb)).rejects.toThrow(
      'sale document missing',
    );
    await expectUntouched(orderId, productId, afterSale);
  });
});

describe('postSaleReturn: overlapping transactions', () => {
  it('lets one of two returns of 2 out of 3 through', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const { productId, orderId } = await soldOrder(3);
      // Both transactions are open before either one asks for the order row.
      let open = 0;
      let go!: () => void;
      const bothOpen = new Promise<void>((resolve) => (go = resolve));
      const run = () =>
        withTenant(w.ta, async (tx) => {
          await tx.execute(sql`SELECT 1`);
          open += 1;
          if (open === 2) go();
          await bothOpen;
          return giveBackIn(tx, orderId, [{ productId, quantity: 2 }]);
        });
      const outcomes = await Promise.allSettled([run(), run()]);
      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      // The loser is refused by the count it read after the lock, not by a deadlock (40P01).
      const refused = outcomes.find((outcome) => outcome.status === 'rejected');
      expect((refused?.reason as Error).message).toBe(EXCEEDED);
      expect(await returnDocumentsOf(orderId)).toHaveLength(1);
      expect(await balancesOf(productId)).toEqual({ L1: '2.000', L2: '4.000' });
      expect(await driftOf(productId)).toEqual([]);
    }
  });
});
