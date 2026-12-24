// S25-08b (CLAUDE.md invariants 1, 2): tenant B cannot see, change or create tenant A's retail data
// (products, stock, orders, imports, report numbers), under RLS as spa_app and over HTTP; branch
// staff of branch B cannot sell for, or list the stock of, branch C.
import { PRODUCT_IMPORT_HEADERS, productImportPreviewSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { onFreshConnection, sqlState } from '../support/db.js';
import { send } from '../support/http.js';
import { json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
  request,
} from '../customer/customer-profile-fixture.js';
import {
  saleRowsOf,
  seedProduct,
  seedStock,
  seedWarehouse,
} from '../customer/sale-stock-fixture.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const PRICE = 150_000;

let w: ProfileWorld;
const a = {} as {
  productId: string;
  warehouseId: string;
  warehouseC: string;
  productC: string;
  orderId: string;
  importId: string;
};

const inline = (text: string) =>
  `<c t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
const workbook = (cells: readonly string[]): Buffer => {
  const rows = [PRODUCT_IMPORT_HEADERS, cells]
    .map((r, i) => `<row r="${i + 1}">${r.map(inline).join('')}</row>`)
    .join('');
  return buildZip(
    xlsxParts({ sheetXml: `<worksheet ${NS}><sheetData>${rows}</sheetData></worksheet>` }),
  );
};
const today = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
const asApp = (tenantId: string, statement: ReturnType<typeof sql>) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const as = (key: Key, method: string, path: string, body?: unknown) =>
  request(w, key, method, path, body);

beforeAll(async () => {
  w = await buildProfileWorld('retail-iso');
  const planId = await createTestPlan(3, 10, { features: ['inventory'] });
  await insertSubscription(w.ta, { planId, branchQuota: 3, userQuota: 10 });
  await insertSubscription(w.tb, { planId, branchQuota: 3, userQuota: 10 });
  const owner = w.actors.owner.userId;
  a.warehouseId = await seedWarehouse(w.ta, { branchId: w.B, name: 'Kho A', isDefault: true });
  a.warehouseC = await seedWarehouse(w.ta, { branchId: w.C, name: 'Kho C', isDefault: true });
  a.productId = await seedProduct(w.ta, owner);
  a.productC = await seedProduct(w.ta, owner);
  await seedStock(w.ta, owner, {
    warehouseId: a.warehouseId,
    productId: a.productId,
    lots: [{ lotCode: 'L1', quantity: '10', unitCostVnd: 10_000 }],
  });
  await seedStock(w.ta, owner, {
    warehouseId: a.warehouseC,
    productId: a.productC,
    lots: [{ lotCode: 'L1', quantity: '5', unitCostVnd: 10_000 }],
  });
  const sold = await as('owner', 'POST', `/customers/${w.k.kB}/orders`, {
    branchId: w.B,
    warehouseId: a.warehouseId,
    items: [{ kind: 'product', productId: a.productId, quantity: 2, unitPriceVnd: PRICE }],
  });
  expect(sold.status, sold.text).toBe(201);
  a.orderId = json(sold.text).id as string;
  expect((await saleRowsOf(w.ta, a.orderId)).documents).toHaveLength(1);
  const paid = await as('owner', 'POST', `/customers/${w.k.kB}/payments`, {
    branchId: w.B,
    amountVnd: 2 * PRICE,
    method: 'cash',
    orderId: a.orderId,
  });
  expect(paid.status, paid.text).toBe(201);
  const preview = await send(
    w.server.port,
    'POST',
    `${w.host}:${w.server.port}`,
    '/inventory/product-imports',
    {
      body: workbook([
        `ISO-${a.productId.slice(-8)}`,
        'Iso item',
        '',
        'retail',
        'cái',
        '1000',
        '',
        '',
        '',
        '',
        '',
      ]),
      headers: { 'content-type': XLSX },
      lines: [['authorization', `Bearer ${w.actors.owner.token}`]],
    },
  );
  expect(preview.status, preview.text).toBe(201);
  a.importId = productImportPreviewSchema.parse(json(preview.text)).id;
}, 120_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

const TABLES = [
  'products',
  'stock_balances',
  'stock_movements',
  'customer_orders',
  'customer_order_items',
  'product_imports',
] as const;

describe('database: tenant B under RLS', () => {
  it.each(TABLES)('SELECT on %s returns none of tenant A rows', async (table) => {
    const own = await asApp(w.ta, sql.raw(`SELECT count(*)::int AS n FROM ${table}`));
    expect((own.rows[0] as { n: number }).n).toBeGreaterThan(0);
    const other = await asApp(
      w.tb,
      sql.raw(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = '${w.ta}'`),
    );
    expect((other.rows[0] as { n: number }).n).toBe(0);
  });

  it('UPDATE of A rows from B affects nothing', async () => {
    for (const statement of [
      sql`UPDATE products SET name = 'hijack' WHERE id = ${a.productId}::uuid`,
      sql`UPDATE customer_orders SET status = 'cancelled' WHERE id = ${a.orderId}::uuid`,
    ]) {
      const done = await asApp(w.tb, statement);
      expect(done.rowCount).toBe(0);
    }
    // Invariant 9: spa_app has no UPDATE privilege on stock_balances at all (only the movement
    // trigger changes balances), so the statement is rejected before RLS applies.
    expect(
      await sqlState(
        asApp(
          w.tb,
          sql`UPDATE stock_balances SET quantity = 0 WHERE product_id = ${a.productId}::uuid`,
        ),
      ),
    ).toBe('42501');
    const kept = await asApp(
      w.ta,
      sql`SELECT status FROM customer_orders WHERE id = ${a.orderId}::uuid`,
    );
    expect((kept.rows[0] as { status: string }).status).not.toBe('cancelled');
  });

  it('INSERT with A tenant_id from B fails under RLS', async () => {
    await expect(
      asApp(
        w.tb,
        sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, status, created_by)
          VALUES (gen_random_uuid(), ${w.ta}::uuid, 'X-ISO', 'X', 'retail', 'cai', 'active',
            ${w.actors.ownerT2.userId}::uuid)`,
      ),
    ).rejects.toThrow();
  });

  it.each(TABLES)('a read of %s without app.tenant_id errors (42704), not empty', async (table) => {
    expect(await sqlState(onFreshConnection((q) => q(`SELECT count(*) FROM ${table}`)))).toBe(
      '42704',
    );
  });
});

describe('HTTP: tenant B token against tenant A ids', () => {
  it.each([
    ['product', () => `/inventory/products/${a.productId}`],
    ['warehouse', () => `/inventory/warehouses/${a.warehouseId}`],
    ['order', () => `/customers/${w.k.kB}/orders/${a.orderId}`],
    ['import job', () => `/inventory/product-imports/${a.importId}`],
  ])('GET %s -> 404', async (_name, path) => {
    const reply = await as('ownerT2', 'GET', path());
    expect(reply.status, reply.text).toBe(404);
  });

  it('cancel and sell with A ids -> 404, A order untouched', async () => {
    const cancel = await as('ownerT2', 'POST', `/customers/${w.k.kB}/orders/${a.orderId}/cancel`, {
      reason: 'zz-iso',
    });
    expect(cancel.status, cancel.text).toBe(404);
    const sell = await as('ownerT2', 'POST', `/customers/${w.k.kB}/orders`, {
      branchId: w.B,
      items: [{ kind: 'product', productId: a.productId, quantity: 1, unitPriceVnd: PRICE }],
    });
    expect(sell.status, sell.text).toBe(404);
    expect((await saleRowsOf(w.ta, a.orderId)).documents).toHaveLength(1);
  });

  it('B stock list does not hold A products; B revenue report holds none of A numbers', async () => {
    const stock = await as('ownerT2', 'GET', '/inventory/balances');
    expect(stock.status, stock.text).toBe(200);
    expect(stock.text).not.toContain(a.productId);
    const day = today();
    const reply = await as('ownerT2', 'GET', `/reports/revenue?from=${day}&to=${day}`);
    expect(reply.status, reply.text).toBe(200);
    const body = json(reply.text) as {
      totalVnd: number;
      bestSellers: unknown[];
      unallocatedVnd: number;
    };
    expect(body.totalVnd).toBe(0);
    expect(body.unallocatedVnd).toBe(0);
    expect(body.bestSellers).toEqual([]);
    expect(reply.text).not.toContain(a.productId);
    const own = await as('owner', 'GET', `/reports/revenue?from=${day}&to=${day}`);
    expect((json(own.text) as { totalVnd: number }).totalVnd).toBe(2 * PRICE);
  });
});

describe('branch staff of B against branch C', () => {
  it('a manager of B cannot sell with branch C: refused, nothing written', async () => {
    const before = await asApp(w.ta, sql`SELECT count(*)::int AS n FROM customer_orders`);
    const reply = await as('mgrB', 'POST', `/customers/${w.k.kB}/orders`, {
      branchId: w.C,
      warehouseId: a.warehouseC,
      items: [{ kind: 'product', productId: a.productC, quantity: 1, unitPriceVnd: PRICE }],
    });
    // Pinned from the scope rules (branch outside the role: no access): 403 or 404, never 201.
    expect([403, 404]).toContain(reply.status);
    const after = await asApp(w.ta, sql`SELECT count(*)::int AS n FROM customer_orders`);
    expect((after.rows[0] as { n: number }).n).toBe((before.rows[0] as { n: number }).n);
  });

  it('a manager of B listing the stock of C warehouse gets 404 or no row of C', async () => {
    const reply = await as('mgrB', 'GET', `/inventory/balances?warehouseId=${a.warehouseC}`);
    if (reply.status === 200) expect(reply.text).not.toContain(a.productC);
    else expect([403, 404]).toContain(reply.status);
  });
});
