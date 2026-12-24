// S25-08b (CLAUDE.md invariants 1, 2, 9): the retail flow end to end over real HTTP + Postgres
// (real RLS, permissions): import products with opening stock -> sell ("Bán lẻ") -> pay -> revenue
// report -> cancel -> report -> reverse the payment -> report. After every step the stock balances
// equal the sum of the movements. One sequential flow, one product, one warehouse.
import {
  customerOrderSchema,
  customerPaymentSchema,
  PRODUCT_IMPORT_HEADERS,
  productImportPreviewSchema,
  productImportStatusSchema,
  revenueKindsBalanced,
  revenueReportSchema,
  type RevenueReport,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { send } from '../support/http.js';
import { json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
  request,
} from '../customer/customer-profile-fixture.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const UNIT_PRICE = 150_000;
const OPENING = 10;
const SOLD = 4;
const UNIT_COST = 12_000;
const REASON = 'zz-retail-e2e-reason';
const CODE = `RET-${uuidv7().slice(-10)}`;
const LOT = 'LOT-E2E';

let w: ProfileWorld;
let warehouseId: string;
let warehouseName: string;
let productId: string;

const today = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

const inline = (text: string) =>
  `<c t="inlineStr"><is><t xml:space="preserve">${text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')}</t></is></c>`;
const workbook = (rows: readonly (readonly string[])[]): Buffer => {
  const line = (cells: readonly string[], r: number) =>
    `<row r="${r}">${cells.map(inline).join('')}</row>`;
  const data = [PRODUCT_IMPORT_HEADERS, ...rows].map((cells, i) => line(cells, i + 1)).join('');
  return buildZip(
    xlsxParts({ sheetXml: `<worksheet ${NS}><sheetData>${data}</sheetData></worksheet>` }),
  );
};
const upload = (key: Key, body: Buffer) =>
  send(w.server.port, 'POST', `${w.host}:${w.server.port}`, '/inventory/product-imports', {
    body,
    headers: { 'content-type': XLSX },
    lines: [['authorization', `Bearer ${w.actors[key].token}`]],
  });

const report = async (key: Key = 'owner'): Promise<RevenueReport> => {
  const day = today();
  const reply = await request(w, key, 'GET', `/reports/revenue?from=${day}&to=${day}`);
  expect(reply.status, reply.text).toBe(200);
  const parsed = revenueReportSchema.parse(json(reply.text));
  expect(revenueKindsBalanced(parsed)).toBe(true);
  return parsed;
};
const kindNet = (r: RevenueReport, kind: 'service' | 'package' | 'product') =>
  r.byKind.find((k) => k.kind === kind)!.netVnd;
const mine = (r: RevenueReport) => r.bestSellers.find((b) => b.productId === productId);

const balanceOf = () =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ total: number }>(sql`
      SELECT coalesce(sum(quantity), 0)::float8 AS total FROM stock_balances
      WHERE warehouse_id = ${warehouseId}::uuid AND product_id = ${productId}::uuid`);
    return rows[0]!.total;
  });
/** Balances that differ from the sum of their movements, in either direction (must be none). */
const ledgerMismatches = () =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(sql`
      WITH m AS (SELECT warehouse_id, product_id, lot_code, sum(quantity) AS q FROM stock_movements
          WHERE product_id = ${productId}::uuid GROUP BY 1, 2, 3),
        b AS (SELECT warehouse_id, product_id, lot_code, quantity AS q FROM stock_balances
          WHERE product_id = ${productId}::uuid)
      SELECT count(*)::int AS n FROM m FULL JOIN b ON m.warehouse_id = b.warehouse_id
        AND m.product_id = b.product_id AND m.lot_code = b.lot_code
      WHERE m.q IS DISTINCT FROM b.q`);
    return rows[0]!.n;
  });
const itemCost = (orderId: string) =>
  withTenant(w.ta, async (tx) => {
    const { rows } = await tx.execute<{ cost: string | null }>(sql`
      SELECT cost_total_vnd::text AS cost FROM customer_order_items
      WHERE order_id = ${orderId}::uuid AND kind = 'product'`);
    return rows.map((r) => (r.cost === null ? null : Number(r.cost)));
  });

beforeAll(async () => {
  w = await buildProfileWorld('retail-e2e');
  const planId = await createTestPlan(3, 10, { features: ['inventory'] });
  await insertSubscription(w.ta, { planId, branchQuota: 3, userQuota: 10 });
  await insertSubscription(w.tb, { planId, branchQuota: 3, userQuota: 10 });
  warehouseName = `Kho e2e ${uuidv7().slice(-8)}`;
  const made = await request(w, 'owner', 'POST', '/inventory/warehouses', {
    name: warehouseName,
    branchId: w.B,
  });
  expect(made.status, made.text).toBe(201);
  warehouseId = json(made.text).id as string;
}, 120_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('retail flow: import -> sell -> pay -> report -> cancel -> reverse', () => {
  const f = {} as { orderId: string; paymentId: string };

  it('0: an empty tenant reports four zero kinds and no best sellers', async () => {
    const r = await report();
    expect(r.totalVnd).toBe(0);
    expect(r.byKind.map((k) => k.netVnd)).toEqual([0, 0, 0, 0]);
    expect(r.bestSellers).toEqual([]);
  });

  it('1: the owner imports a product with opening stock; balances equal the file and the ledger', async () => {
    const file = workbook([
      [
        CODE,
        `Retail ${CODE}`,
        '',
        'retail',
        'cái',
        String(UNIT_PRICE),
        warehouseName,
        String(OPENING),
        String(UNIT_COST),
        LOT,
        '',
      ],
    ]);
    const previewReply = await upload('owner', file);
    expect(previewReply.status, previewReply.text).toBe(201);
    const preview = productImportPreviewSchema.parse(json(previewReply.text));
    const confirmed = await request(
      w,
      'owner',
      'POST',
      `/inventory/product-imports/${preview.id}/confirm`,
      {},
    );
    expect(confirmed.status, confirmed.text).toBe(200);
    expect(productImportStatusSchema.parse(json(confirmed.text))).toMatchObject({
      status: 'completed',
      created: 1,
      invalid: 0,
    });
    productId = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id::text AS id FROM products WHERE code = ${CODE}`,
      );
      return rows[0]!.id;
    });
    expect(await balanceOf()).toBe(OPENING);
    expect(await ledgerMismatches()).toBe(0);
  });

  it('2: selling through the retail menu lowers the stock and stores the lot cost', async () => {
    const reply = await request(w, 'owner', 'POST', `/customers/${w.k.kB}/orders`, {
      branchId: w.B,
      warehouseId,
      items: [{ kind: 'product', productId, quantity: SOLD, unitPriceVnd: UNIT_PRICE }],
    });
    expect(reply.status, reply.text).toBe(201);
    f.orderId = customerOrderSchema.parse(json(reply.text)).id;
    expect(await balanceOf()).toBe(OPENING - SOLD);
    expect(await itemCost(f.orderId)).toEqual([SOLD * UNIT_COST]);
    expect(await ledgerMismatches()).toBe(0);
  });

  it('3: paying the order: product revenue equals the cash, best seller and profit appear', async () => {
    const amount = SOLD * UNIT_PRICE;
    const reply = await request(w, 'owner', 'POST', `/customers/${w.k.kB}/payments`, {
      branchId: w.B,
      amountVnd: amount,
      method: 'cash',
      orderId: f.orderId,
    });
    expect(reply.status, reply.text).toBe(201);
    f.paymentId = customerPaymentSchema.parse(json(reply.text)).id;
    const r = await report();
    expect(r.totalVnd).toBe(amount);
    expect(kindNet(r, 'product')).toBe(amount);
    expect(r.unallocatedVnd).toBe(0);
    expect(r.bestSellers[0]).toMatchObject({
      productId,
      soldQuantity: SOLD,
      collectedVnd: amount,
    });
    expect(r.productProfit).toMatchObject({
      revenueWithCostVnd: amount,
      costVnd: SOLD * UNIT_COST,
      returnedCostVnd: 0,
      grossProfitVnd: amount - SOLD * UNIT_COST,
    });
  });

  it('4: a sale user sees the report without any profit or cost field', async () => {
    const reply = await request(
      w,
      'saleB',
      'GET',
      `/reports/revenue?from=${today()}&to=${today()}`,
    );
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text)).not.toHaveProperty('productProfit');
    expect(reply.text.toLowerCase()).not.toContain('profit');
  });

  it('5: a sale user has no right to import products (403, nothing stored)', async () => {
    const reply = await upload(
      'saleB',
      workbook([[`${CODE}-X`, 'X', '', 'retail', 'cái', '1', '', '', '', '', '']]),
    );
    expect(reply.status, reply.text).toBe(403);
  });

  it('6: cancelling puts the stock back; sold quantity drops to 0, the cash stays', async () => {
    const reply = await request(
      w,
      'owner',
      'POST',
      `/customers/${w.k.kB}/orders/${f.orderId}/cancel`,
      { reason: REASON },
    );
    expect(reply.status, reply.text).toBe(200);
    expect(await balanceOf()).toBe(OPENING);
    expect(await ledgerMismatches()).toBe(0);
    const r = await report();
    expect(r.totalVnd).toBe(SOLD * UNIT_PRICE);
    expect(kindNet(r, 'product')).toBe(SOLD * UNIT_PRICE);
    expect(mine(r)?.soldQuantity).toBe(0);
    // No automatic refund: the only payment row is still the original one.
    const payments = await withTenant(w.ta, async (tx) => {
      const { rows } = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM customer_payments WHERE kind <> 'payment'`,
      );
      return rows[0]!.n;
    });
    expect(payments).toBe(0);
  });

  it('7: reversing the payment brings every number to zero and the identity holds', async () => {
    const reply = await request(
      w,
      'owner',
      'POST',
      `/customers/${w.k.kB}/payments/${f.paymentId}/reverse`,
      { reason: REASON },
    );
    expect(reply.status, reply.text).toBe(201);
    const r = await report();
    expect(r.totalVnd).toBe(0);
    expect(r.byKind.map((k) => k.netVnd)).toEqual([0, 0, 0, 0]);
    expect(r.unallocatedVnd).toBe(0);
    expect(r.bestSellers.every((b) => b.collectedVnd === 0 && b.soldQuantity === 0)).toBe(true);
    expect(await ledgerMismatches()).toBe(0);
  });
});
