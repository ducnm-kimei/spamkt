// S8-05 runtime checks for purchase orders, purchase-order lines and their ledger link.
import { readFile } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

async function fixtures(tenantId: string) {
  const userId = uuid();
  const supplierId = uuid();
  const warehouseId = uuid();
  const productIds = [uuid(), uuid()] as const;
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO users (id,tenant_id,full_name,email)
      VALUES (${userId},${tenantId},'Purchase Owner',${`purchase-${userId}@example.test`})`);
    await tx.execute(sql`INSERT INTO suppliers (id,tenant_id,name)
      VALUES (${supplierId},${tenantId},'Purchase supplier')`);
    await tx.execute(sql`INSERT INTO warehouses (id,tenant_id,name)
      VALUES (${warehouseId},${tenantId},'Purchase warehouse')`);
    await tx.execute(sql`INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
      VALUES (${productIds[0]},${tenantId},${`P${productIds[0]!.replaceAll('-', '').slice(-12)}`},'Product one','consumable','ea',${userId}),
             (${productIds[1]},${tenantId},${`P${productIds[1]!.replaceAll('-', '').slice(-12)}`},'Product two','consumable','ea',${userId})`);
  });
  return { userId, supplierId, warehouseId, productIds };
}

async function orderAndLines(tenantId: string, f: Awaited<ReturnType<typeof fixtures>>) {
  const orderId = uuid();
  const lineIds = [uuid(), uuid()] as const;
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO purchase_orders
      (id,tenant_id,code,supplier_id,warehouse_id,created_by)
      VALUES (${orderId},${tenantId},${`PO-${orderId.slice(0, 8)}`},${f.supplierId},${f.warehouseId},${f.userId})`);
    await tx.execute(sql`INSERT INTO purchase_order_lines
      (id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity)
      VALUES (${lineIds[0]},${tenantId},${orderId},${f.warehouseId},1,${f.productIds[0]},'ea',1,2,2),
             (${lineIds[1]},${tenantId},${orderId},${f.warehouseId},2,${f.productIds[1]},'ea',1,3,3)`);
  });
  return { orderId, lineIds };
}

it('isolates purchase orders and lines by tenant', async () => {
  const a = await createTestTenant('Purchase orders A');
  const b = await createTestTenant('Purchase orders B');
  const f = await fixtures(a);
  const { orderId, lineIds } = await orderAndLines(a, f);

  await withTenant(b, async (tx) => {
    expect(
      (await tx.execute(sql`SELECT id FROM purchase_orders WHERE id=${orderId}`)).rows,
    ).toHaveLength(0);
    expect(
      (
        await tx.execute(
          sql`SELECT id FROM purchase_order_lines WHERE id=${lineIds[0]} OR id=${lineIds[1]}`,
        )
      ).rows,
    ).toHaveLength(0);
    expect(
      (
        await tx.execute(
          sql`UPDATE purchase_orders SET note='hidden' WHERE id=${orderId} RETURNING id`,
        )
      ).rows,
    ).toHaveLength(0);
    expect(
      (await tx.execute(sql`DELETE FROM purchase_order_lines WHERE id=${lineIds[0]} RETURNING id`))
        .rows,
    ).toHaveLength(0);
    expect(
      (await tx.execute(sql`SELECT id FROM purchase_order_lines WHERE id=${lineIds[0]}`)).rows,
    ).toHaveLength(0);
  });
  expect(
    await sqlState(
      withTenant(b, (tx) =>
        tx.execute(sql`INSERT INTO purchase_orders
          (id,tenant_id,code,supplier_id,warehouse_id,created_by)
          VALUES (${uuid()},${b},'FOREIGN',${f.supplierId},${f.warehouseId},${f.userId})`),
      ),
    ),
  ).toBe('23503');
  expect(
    await withTenant(a, (tx) =>
      tx.execute(sql`SELECT count(*)::int AS n FROM purchase_order_lines WHERE id=${lineIds[0]}`),
    ).then((r) => r.rows[0]!.n),
  ).toBe(1);
  expect(
    await withTenant(a, (tx) =>
      tx.execute(sql`SELECT note FROM purchase_orders WHERE id=${orderId}`),
    ).then((r) => r.rows[0]!.note),
  ).toBeNull();
});

it('grants only the documented columns to spa_app', async () => {
  const tenantId = await createTestTenant('Purchase grants');
  const f = await fixtures(tenantId);
  const { orderId, lineIds } = await orderAndLines(tenantId, f);
  const foreignValue = uuid();

  for (const column of ['warehouse_id', 'supplier_id', 'code', 'created_by']) {
    const value = column === 'code' ? 'changed-code' : foreignValue;
    expect(
      await sqlState(
        withTenant(tenantId, (tx) =>
          tx.execute(
            sql`UPDATE purchase_orders SET ${sql.identifier(column)}=${value} WHERE id=${orderId}`,
          ),
        ),
      ),
    ).toBe('42501');
  }
  expect(
    await sqlState(
      withTenant(tenantId, (tx) =>
        tx.execute(sql`DELETE FROM purchase_orders WHERE id=${orderId}`),
      ),
    ),
  ).toBe('42501');
  expect(
    await sqlState(withTenant(tenantId, (tx) => tx.execute(sql`TRUNCATE purchase_orders`))),
  ).toBe('42501');
  expect(
    await sqlState(withTenant(tenantId, (tx) => tx.execute(sql`TRUNCATE purchase_order_lines`))),
  ).toBe('42501');

  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`UPDATE purchase_orders SET status='approved',approved_by=${f.userId},approved_at=now(),note='approved',version=2,updated_at=now()
      WHERE id=${orderId}`);
  });
  for (const column of ['product_id', 'purchase_order_id', 'line_no']) {
    const value = column === 'line_no' ? 7 : foreignValue;
    expect(
      await sqlState(
        withTenant(tenantId, (tx) =>
          tx.execute(
            sql`UPDATE purchase_order_lines SET ${sql.identifier(column)}=${value} WHERE id=${lineIds[0]}`,
          ),
        ),
      ),
    ).toBe('42501');
  }
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`UPDATE purchase_order_lines SET received_quantity=2 WHERE id=${lineIds[0]}`),
  );
  expect(
    await sqlState(
      withTenant(tenantId, (tx) =>
        tx.execute(sql`UPDATE purchase_order_lines SET received_quantity=3 WHERE id=${lineIds[0]}`),
      ),
    ),
  ).toBe('23514');
});

it('restricts line deletion once a receipt movement links it', async () => {
  const tenantId = await createTestTenant('Purchase receipt deletion');
  const f = await fixtures(tenantId);
  const { lineIds } = await orderAndLines(tenantId, f);
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`DELETE FROM purchase_order_lines WHERE id=${lineIds[0]}`),
  );

  const docId = uuid();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO stock_documents
      (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
      VALUES (${docId},${tenantId},'RECEIPT-LINK','receipt','purchase_receipt',${f.warehouseId},'user',${f.userId})`);
    await tx.execute(sql`INSERT INTO stock_movements
      (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by)
      VALUES (${uuid()},${tenantId},${docId},1,${f.warehouseId},${f.productIds[1]},'receipt','purchase_receipt',1,'ea',1,1,${lineIds[1]},${f.userId})`);
  });
  expect(
    await sqlState(
      withTenant(tenantId, (tx) =>
        tx.execute(sql`DELETE FROM purchase_order_lines WHERE id=${lineIds[1]}`),
      ),
    ),
  ).toBe('23503');
});

it('keeps stock_movements append-only with the new link column', async () => {
  const tenantId = await createTestTenant('Purchase ledger append only');
  const f = await fixtures(tenantId);
  const { lineIds } = await orderAndLines(tenantId, f);
  const documentId = uuid();
  const purchaseDocumentId = uuid();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO stock_documents
    (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
    VALUES (${documentId},${tenantId},'MANUAL-APPEND','receipt','manual',${f.warehouseId},'user',${f.userId}),
           (${purchaseDocumentId},${tenantId},'PURCHASE-APPEND','receipt','purchase_receipt',${f.warehouseId},'user',${f.userId})`),
  );

  expect(
    await sqlState(
      withTenant(tenantId, (tx) =>
        tx.execute(
          sql`UPDATE stock_movements SET purchase_order_line_id=${lineIds[0]} WHERE false`,
        ),
      ),
    ),
  ).toBe('42501');
  expect(
    await sqlState(
      withTenant(tenantId, (tx) =>
        tx.execute(sql`INSERT INTO stock_movements
      (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by,created_at)
      VALUES (${uuid()},${tenantId},${documentId},1,${f.warehouseId},${f.productIds[0]},'receipt','manual',1,'ea',1,1,${f.userId},now())`),
      ),
    ),
  ).toBe('42501');
  expect(
    await sqlState(
      withTenant(tenantId, (tx) =>
        tx.execute(sql`INSERT INTO stock_movements
      (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by)
      VALUES (${uuid()},${tenantId},${purchaseDocumentId},2,${f.warehouseId},${f.productIds[1]},'receipt','purchase_receipt',1,'ea',1,1,${lineIds[0]},${f.userId})`),
      ),
    ),
  ).toBe('23503');
  expect(
    await sqlState(
      withTenant(tenantId, (tx) =>
        tx.execute(sql`INSERT INTO stock_movements
      (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by)
      VALUES (${uuid()},${tenantId},${documentId},3,${f.warehouseId},${f.productIds[0]},'consumption','manual',-1,'ea',1,1,${lineIds[0]},${f.userId})`),
      ),
    ),
  ).toBe('23514');
});

it('migration 0084 rewrites no ledger rows', async () => {
  const migration = await readFile(
    new URL('../../db/migrations/0084_s8_purchase_orders.sql', import.meta.url),
    'utf8',
  );
  expect(migration).not.toMatch(/UPDATE\s+"?stock_movements/i);
  for (const forbidden of [
    /NOT\s+VALID/i,
    /DISABLE\s+TRIGGER/i,
    /CONCURRENTLY/i,
    /ADD\s+VALUE/i,
    /\bTRUNCATE\s+(?!ON\b)(?:TABLE\s+)?[A-Za-z_"]/i,
  ]) {
    expect(migration).not.toMatch(forbidden);
  }
  expect(migration.match(/ADD COLUMN "purchase_order_line_id" uuid;/g)).toHaveLength(1);
  expect(migration).toMatch(
    /ADD COLUMN "purchase_order_line_id" uuid;(?![^;]*(?:DEFAULT|NOT NULL))/,
  );
});
