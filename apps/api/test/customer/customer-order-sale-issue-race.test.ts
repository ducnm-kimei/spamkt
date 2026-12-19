// S25-03c: two orders racing for the last unit of a product. The per-(warehouse, product) advisory
// lock and the balance CHECK let exactly one win; the loser is refused (422 shortage, or 409 when
// the balance CHECK fired first); the balance never goes negative and equals the ledger sum.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { buildProfileWorld, type ProfileWorld, request } from './customer-profile-fixture.js';
import { balanceOf, seedProduct, seedStock, seedWarehouse } from './sale-stock-fixture.js';

let w: ProfileWorld;
let warehouseId: string;

const sellOne = (productId: string) =>
  request(w, 'owner', 'POST', `/customers/${w.k.kB}/orders`, {
    branchId: w.B,
    items: [{ kind: 'product', productId, quantity: 1, unitPriceVnd: 150_000 }],
  });
const saleMovements = (productId: string) =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ documents: number; movements: number }>(sql`
      SELECT count(DISTINCT m.document_id)::int AS documents, count(*)::int AS movements
      FROM stock_movements m WHERE m.product_id = ${productId}::uuid AND m.kind = 'sale_issue'`);
    return rows[0]!;
  });

beforeAll(async () => {
  w = await buildProfileWorld('sale-issue-race');
  const planId = await createTestPlan(3, 10, { features: ['inventory'] });
  await insertSubscription(w.ta, { planId, branchQuota: 3, userQuota: 10 });
  warehouseId = await seedWarehouse(w.ta, { branchId: w.B, name: 'Race default', isDefault: true });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('sale_issue concurrency', () => {
  it('the last unit goes to exactly one of two parallel orders, ten times over', async () => {
    for (let round = 0; round < 10; round++) {
      const productId = await seedProduct(w.ta, w.actors.owner.userId);
      await seedStock(w.ta, w.actors.owner.userId, {
        warehouseId,
        productId,
        lots: [{ lotCode: `R${round}`, quantity: '1', unitCostVnd: 5000 }],
      });
      const replies = await Promise.all([sellOne(productId), sellOne(productId)]);
      const statuses = replies.map((reply) => reply.status).sort();
      expect(statuses[0], replies.map((reply) => reply.text).join('\n')).toBe(201);
      expect([409, 422]).toContain(statuses[1]);
      expect(await balanceOf(w.ta, warehouseId, productId)).toBe(0);
      expect(await saleMovements(productId)).toEqual({ documents: 1, movements: 1 });
    }
    const mismatched = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{ count: string }>(sql`
        SELECT count(*)::text AS count FROM stock_balances b
        FULL JOIN (
          SELECT warehouse_id, product_id, lot_code, sum(quantity) s
          FROM stock_movements GROUP BY 1, 2, 3
        ) m USING (warehouse_id, product_id, lot_code)
        WHERE coalesce(b.quantity, 0) <> coalesce(m.s, 0) OR coalesce(b.quantity, 0) < 0`);
      return rows[0]?.count;
    });
    expect(mismatched).toBe('0');
  }, 120_000);
});
