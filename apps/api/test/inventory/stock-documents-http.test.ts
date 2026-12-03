// S8-08a: stock document posting, ledger triggers, scope, idempotency and transactional audit.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { PLAN_FEATURE_INVENTORY, stockDocumentSchema } from '@spamkt/shared';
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

type Key = 'owner' | 'mgrA' | 'doctor' | 'sale' | 'tech' | 'ownerB' | 'ownerC' | 'saleC';
let server: Server;
let ta: string;
let tb: string;
let tc: string;
let branchA: string;
let branchB: string;
let foreignBranch: string;
let warehouseA: string;
let warehouseB: string;
let centralWarehouse: string;
let foreignWarehouse: string;
let product: string;
let secondProduct: string;
const actors = {} as Record<Key, SignedIn>;
const hosts: Record<string, string> = {};
const HOST = {
  a: `stock-${uuidv7()}.spa.localhost`,
  b: `stock-b-${uuidv7()}.spa.localhost`,
  c: `stock-c-${uuidv7()}.spa.localhost`,
};
const ROOT = '/inventory/documents';
const call = (key: Key, payload: unknown, idempotencyKey?: string) =>
  send(
    server.port,
    'POST',
    `${key === 'ownerB' ? HOST.b : key.endsWith('C') ? HOST.c : HOST.a}:${server.port}`,
    ROOT,
    {
      lines: [
        ['authorization', `Bearer ${actors[key].token}`],
        ...(idempotencyKey === undefined ? [] : [['Idempotency-Key', idempotencyKey] as const]),
      ],
      body: JSON.stringify(payload),
    },
  );
const archiveWarehouse = (key: Key, warehouseId: string) =>
  send(
    server.port,
    'POST',
    `${key === 'ownerB' ? HOST.b : key.endsWith('C') ? HOST.c : HOST.a}:${server.port}`,
    `/inventory/warehouses/${warehouseId}/archive`,
    { lines: [['authorization', `Bearer ${actors[key].token}`]] },
  );
const body = (
  kind: string = 'receipt',
  lines: Record<string, unknown>[] = [
    { productId: product, enteredUnit: 'box', enteredQuantity: '2' },
  ],
  extra: Record<string, unknown> = {},
) => ({ kind, warehouseId: warehouseA, lines, ...extra });
const posted = async (payload: unknown, key: Key = 'owner', idem = uuidv7()) => {
  const reply = await call(key, payload, idem);
  expect(reply.status, reply.text).toBe(201);
  return stockDocumentSchema.parse(json(reply.text));
};
async function addProduct(tenantId = ta, options: { archived?: boolean } = {}) {
  const id = uuidv7();
  const archivedAt = options.archived ? new Date() : null;
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by, status, archived_at)
      VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${`P-${id.slice(-8)}`}, 'Stock test product', 'consumable', 'ea', ${actors[tenantId === tb ? 'ownerB' : 'owner'].userId}::uuid, ${options.archived ? 'archived' : 'active'}, ${archivedAt})`);
    await tx.execute(sql`INSERT INTO product_units (id, tenant_id, product_id, name, factor)
      VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${id}::uuid, 'box', 10)`);
  });
  return id;
}
async function snapshot() {
  return withTenant(ta, async (tx) => {
    const rows = await tx.execute<{ documents: string; movements: string; balances: string }>(sql`
      SELECT (SELECT count(*)::text FROM stock_documents) AS documents,
        (SELECT count(*)::text FROM stock_movements) AS movements,
        (SELECT count(*)::text FROM stock_balances) AS balances`);
    return rows.rows[0];
  });
}

beforeAll(async () => {
  [ta, tb, tc] = await Promise.all([createTestTenant(), createTestTenant(), createTestTenant()]);
  Object.assign(hosts, { [HOST.a]: ta, [HOST.b]: tb, [HOST.c]: tc });
  const inventoryPlan = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  const emptyPlan = await createTestPlan(3, 10, { features: [] });
  for (const tenantId of [ta, tb, tc]) {
    await insertSubscription(tenantId, {
      planId: tenantId === tc ? emptyPlan : inventoryPlan,
      branchQuota: 3,
      userQuota: 10,
    });
    const a = uuidv7();
    const b = uuidv7();
    if (tenantId === ta) {
      branchA = a;
      branchB = b;
    }
    if (tenantId === tb) foreignBranch = a;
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
          : ([
              ['ownerC', 'owner'],
              ['saleC', 'sale'],
            ] as const);
    for (const [key, role] of people) {
      actors[key] = await signedIn(tenantId, `Stock ${key}`);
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
  [warehouseA, warehouseB, centralWarehouse] = [uuidv7(), uuidv7(), uuidv7()];
  foreignWarehouse = uuidv7();
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES
      (${warehouseA}::uuid, current_setting('app.tenant_id')::uuid, ${branchA}::uuid, 'Stock A'),
      (${warehouseB}::uuid, current_setting('app.tenant_id')::uuid, ${branchB}::uuid, 'Stock B'),
      (${centralWarehouse}::uuid, current_setting('app.tenant_id')::uuid, NULL, 'Stock Central')`);
  });
  await withTenant(tb, (tx) =>
    tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name)
    VALUES (${foreignWarehouse}::uuid, current_setting('app.tenant_id')::uuid, ${foreignBranch}::uuid, 'Foreign stock')`),
  );
  product = await addProduct();
  secondProduct = await addProduct();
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

describe('stock document HTTP posting', () => {
  it('posts a receipt using exact entered units, signed base quantities and a local-date code', async () => {
    const reply = await call(
      'owner',
      body('receipt', [
        {
          productId: product,
          enteredUnit: 'box',
          enteredQuantity: '2',
          lotCode: 'L1',
          expiryDate: '2027-01-31',
        },
        { productId: secondProduct, enteredUnit: 'ea', enteredQuantity: '3' },
      ]),
      'receipt-basic',
    );
    expect(reply.status, reply.text).toBe(201);
    expect(reply.headers['cache-control']).toBe('no-store');
    const document = stockDocumentSchema.parse(json(reply.text));
    expect(document.code).toMatch(/^PN-\d{6}-[A-Z2-7]{4}$/);
    expect(document.lines.map((line) => line.quantity)).toEqual(['20.000', '3.000']);
    expect(document.lines[0]).toMatchObject({
      lotCode: 'L1',
      expiryDate: '2027-01-31',
      enteredQuantity: '2.000',
      unitFactor: '10.000000',
    });
  });

  it('permits a manager only in the assigned branch, and denies missing inventory permissions', async () => {
    expect((await call('mgrA', body(), 'mgr-a')).status).toBe(201);
    for (const warehouseId of [warehouseB, centralWarehouse])
      expect(codeOf(await call('mgrA', { ...body(), warehouseId }, uuidv7()))).toBe(
        '404 NOT_FOUND',
      );
    for (const key of ['doctor', 'sale', 'tech'] as const)
      expect(codeOf(await call(key, { malformed: true }, uuidv7()))).toBe('403 PERMISSION_DENIED');
  });

  it('checks permission before the inventory plan and hides another tenant warehouse', async () => {
    expect(codeOf(await call('saleC', { malformed: true }, uuidv7()))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await call('ownerC', { malformed: true }, uuidv7()))).toBe(
      '403 INVENTORY_DISABLED',
    );
    expect(codeOf(await call('ownerB', { ...body(), warehouseId: warehouseA }, uuidv7()))).toBe(
      '404 NOT_FOUND',
    );
    expect(
      codeOf(await call('ownerB', { ...body(), warehouseId: foreignWarehouse }, uuidv7())),
    ).toBe('404 NOT_FOUND');
  });

  it('replays the same request and refuses reuse of the key for another body or user', async () => {
    const payload = body();
    const created = await posted(payload, 'owner', 'replay-key');
    const before = await snapshot();
    const replay = await call('owner', payload, 'replay-key');
    expect(replay.status, replay.text).toBe(200);
    expect(stockDocumentSchema.parse(json(replay.text)).id).toBe(created.id);
    expect(await snapshot()).toEqual(before);
    expect(
      codeOf(
        await call(
          'owner',
          body('receipt', [{ productId: product, enteredUnit: 'ea', enteredQuantity: '4' }]),
          'replay-key',
        ),
      ),
    ).toBe('409 IDEMPOTENCY_KEY_REUSED');
    expect(codeOf(await call('mgrA', payload, 'replay-key'))).toBe('409 IDEMPOTENCY_KEY_REUSED');
  });

  it('requires a visible ASCII idempotency key of at most 100 characters', async () => {
    expect(codeOf(await call('owner', body()))).toBe('400 BAD_REQUEST');
    expect(codeOf(await call('owner', body(), 'x'.repeat(101))).startsWith('400 ')).toBe(true);
    expect(codeOf(await call('owner', body(), 'bad key')).startsWith('400 ')).toBe(true);
  });

  it('rolls every line back when any disposal line would overdraw stock', async () => {
    const stocked = await addProduct();
    const empty = await addProduct();
    await posted(
      body('receipt', [{ productId: stocked, enteredUnit: 'ea', enteredQuantity: '5' }]),
      'owner',
    );
    const before = await snapshot();
    const reply = await call(
      'owner',
      body('disposal', [
        { productId: stocked, enteredUnit: 'ea', enteredQuantity: '1' },
        { productId: empty, enteredUnit: 'ea', enteredQuantity: '1' },
      ]),
      uuidv7(),
    );
    expect(codeOf(reply)).toBe('409 INSUFFICIENT_STOCK');
    expect(json(reply.text).lineNo).toBe(2);
    const firstLineFailure = await call(
      'owner',
      body('disposal', [{ productId: empty, enteredUnit: 'ea', enteredQuantity: '1' }]),
      uuidv7(),
    );
    expect(codeOf(firstLineFailure)).toBe('409 INSUFFICIENT_STOCK');
    expect(json(firstLineFailure.text).lineNo).toBe(1);
    expect(await snapshot()).toEqual(before);
  });

  it('rejects an outflow with an expiry that differs from the stored lot date', async () => {
    const lotProduct = await addProduct();
    await posted(
      body('receipt', [
        {
          productId: lotProduct,
          enteredUnit: 'ea',
          enteredQuantity: '2',
          lotCode: 'L1',
          expiryDate: '2027-01-31',
        },
      ]),
      'owner',
    );
    expect(
      codeOf(
        await call(
          'owner',
          body('disposal', [
            {
              productId: lotProduct,
              enteredUnit: 'ea',
              enteredQuantity: '1',
              lotCode: 'L1',
              expiryDate: '2027-02-01',
            },
          ]),
          uuidv7(),
        ),
      ),
    ).toBe('409 LOT_EXPIRY_MISMATCH');
  });

  it('copies the stored expiry to an outflow that omits it and reduces stock', async () => {
    const lotProduct = await addProduct();
    await posted(
      body('receipt', [
        {
          productId: lotProduct,
          enteredUnit: 'ea',
          enteredQuantity: '2',
          lotCode: 'L-X',
          expiryDate: '2027-01-31',
        },
      ]),
    );
    const reply = await call(
      'owner',
      body('disposal', [
        { productId: lotProduct, enteredUnit: 'ea', enteredQuantity: '1', lotCode: 'L-X' },
      ]),
      uuidv7(),
    );
    expect(reply.status, reply.text).toBe(201);
    const document = stockDocumentSchema.parse(json(reply.text));
    expect(document.lines[0]).toMatchObject({
      quantity: '-1.000',
      lotCode: 'L-X',
      expiryDate: '2027-01-31',
    });
    const balance = await withTenant(ta, (tx) =>
      tx.execute<{ quantity: string }>(sql`
      SELECT quantity::text AS quantity FROM stock_balances
      WHERE warehouse_id=${warehouseA}::uuid AND product_id=${lotProduct}::uuid AND lot_code='L-X'`),
    );
    expect(balance.rows).toEqual([{ quantity: '1.000' }]);
  });

  it('reuses an existing lot expiry on receipts and rejects a conflicting expiry', async () => {
    const lotProduct = await addProduct();
    await posted(
      body('receipt', [
        {
          productId: lotProduct,
          enteredUnit: 'ea',
          enteredQuantity: '2',
          lotCode: 'L-Y',
          expiryDate: '2027-01-31',
        },
      ]),
    );
    const secondReceipt = await call(
      'owner',
      body('receipt', [
        { productId: lotProduct, enteredUnit: 'ea', enteredQuantity: '3', lotCode: 'L-Y' },
      ]),
      uuidv7(),
    );
    expect(secondReceipt.status, secondReceipt.text).toBe(201);
    const document = stockDocumentSchema.parse(json(secondReceipt.text));
    expect(document.lines[0]).toMatchObject({
      quantity: '3.000',
      lotCode: 'L-Y',
      expiryDate: '2027-01-31',
    });
    const balance = await withTenant(ta, (tx) =>
      tx.execute<{ quantity: string }>(sql`
      SELECT quantity::text AS quantity FROM stock_balances
      WHERE warehouse_id=${warehouseA}::uuid AND product_id=${lotProduct}::uuid AND lot_code='L-Y'`),
    );
    expect(balance.rows).toEqual([{ quantity: '5.000' }]);
    expect(
      codeOf(
        await call(
          'owner',
          body('receipt', [
            {
              productId: lotProduct,
              enteredUnit: 'ea',
              enteredQuantity: '1',
              lotCode: 'L-Y',
              expiryDate: '2027-02-01',
            },
          ]),
          uuidv7(),
        ),
      ),
    ).toBe('409 LOT_EXPIRY_MISMATCH');
  });

  it('allows disposal of archived products and brings their stock to zero', async () => {
    const archived = await addProduct();
    await posted(
      body('receipt', [{ productId: archived, enteredUnit: 'ea', enteredQuantity: '4' }]),
    );
    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE products SET status='archived', archived_at=now()
        WHERE id=${archived}::uuid`),
    );
    const disposal = await call(
      'owner',
      body('disposal', [{ productId: archived, enteredUnit: 'ea', enteredQuantity: '4' }]),
      uuidv7(),
    );
    expect(disposal.status, disposal.text).toBe(201);
    const balance = await withTenant(ta, (tx) =>
      tx.execute<{ quantity: string }>(sql`
      SELECT COALESCE(sum(quantity), 0)::numeric(14,3)::text AS quantity FROM stock_balances
      WHERE warehouse_id=${warehouseA}::uuid AND product_id=${archived}::uuid`),
    );
    expect(balance.rows).toEqual([{ quantity: '0.000' }]);
  });

  it('blocks archiving stock and allows it after disposal to zero', async () => {
    const stockWarehouse = uuidv7();
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name)
        VALUES (
          ${stockWarehouse}::uuid,
          current_setting('app.tenant_id')::uuid,
          ${branchA}::uuid,
          'Stock archive test'
        )`),
    );
    const stockProduct = await addProduct();
    await posted(
      body('receipt', [{ productId: stockProduct, enteredUnit: 'ea', enteredQuantity: '5' }], {
        warehouseId: stockWarehouse,
      }),
    );

    expect(codeOf(await archiveWarehouse('owner', stockWarehouse))).toBe('409 WAREHOUSE_NOT_EMPTY');
    expect(codeOf(await archiveWarehouse('mgrA', stockWarehouse))).toBe('409 WAREHOUSE_NOT_EMPTY');
    expect(codeOf(await archiveWarehouse('doctor', stockWarehouse))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await archiveWarehouse('mgrA', warehouseB))).toBe('404 NOT_FOUND');
    expect(codeOf(await archiveWarehouse('ownerB', stockWarehouse))).toBe('404 NOT_FOUND');
    const active = await withTenant(ta, (tx) =>
      tx.execute<{ status: string }>(
        sql`SELECT status FROM warehouses WHERE id=${stockWarehouse}::uuid`,
      ),
    );
    expect(active.rows).toEqual([{ status: 'active' }]);

    await posted(
      body('disposal', [{ productId: stockProduct, enteredUnit: 'ea', enteredQuantity: '5' }], {
        warehouseId: stockWarehouse,
      }),
    );
    const archived = await archiveWarehouse('owner', stockWarehouse);
    expect(archived.status, archived.text).toBe(200);
    expect(json(archived.text)).toMatchObject({ status: 'archived' });
  });

  it('maps archived products, unknown units, and unrepresentable entered quantities', async () => {
    const archived = await addProduct(ta, { archived: true });
    expect(
      codeOf(
        await call(
          'owner',
          body('receipt', [{ productId: archived, enteredUnit: 'ea', enteredQuantity: '1' }]),
          uuidv7(),
        ),
      ),
    ).toBe('422 PRODUCT_ARCHIVED');
    expect(
      codeOf(
        await call(
          'owner',
          body('receipt', [{ productId: product, enteredUnit: 'case', enteredQuantity: '1' }]),
          uuidv7(),
        ),
      ),
    ).toBe('422 QUANTITY_INVALID');
    expect(
      codeOf(
        await call(
          'owner',
          body('receipt', [{ productId: product, enteredUnit: 'ea', enteredQuantity: '0.0001' }]),
          uuidv7(),
        ),
      ),
    ).toBe('422 QUANTITY_INVALID');
  });

  it('rejects duplicate product-lot lines, unsupported kinds and extra quantity fields', async () => {
    const duplicate = await call(
      'owner',
      body('receipt', [
        { productId: product, enteredUnit: 'ea', enteredQuantity: '1', lotCode: 'DUP' },
        { productId: product, enteredUnit: 'ea', enteredQuantity: '2', lotCode: 'DUP' },
      ]),
      uuidv7(),
    );
    expect(codeOf(duplicate)).toBe('400 BAD_REQUEST');
    for (const kind of ['sale_issue', 'consumption', 'reversal'])
      expect(codeOf(await call('owner', body(kind), uuidv7()))).toBe('400 BAD_REQUEST');
    expect(codeOf(await call('owner', { ...body(), quantity: '3' }, uuidv7()))).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('keeps ledger writes and the audit in one transaction, and audits ids/counts without notes', async () => {
    const spy = vi.spyOn(server.app.get(AuditWriter), 'record');
    try {
      const before = await snapshot();
      spy.mockRejectedValueOnce(new Error('INJECTED'));
      expect(
        (await call('owner', body('receipt', undefined, { note: 'private note' }), uuidv7()))
          .status,
      ).toBe(500);
      expect(await snapshot()).toEqual(before);
    } finally {
      spy.mockRestore();
    }
    const note = `private-${uuidv7()}`;
    const doc = await posted(body('receipt', undefined, { note }), 'owner');
    const audit = await withTenant(ta, async (tx) =>
      tx.execute<{ after: Record<string, unknown> }>(sql`
      SELECT after FROM audit_logs WHERE action='inventory.document_posted' AND object_id=${doc.id}::uuid`),
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.after).toEqual({
      documentId: doc.id,
      kind: 'receipt',
      source: 'manual',
      lineCount: 1,
      warehouseIds: [warehouseA],
    });
    expect(JSON.stringify(audit.rows[0])).not.toContain(note);
  });

  it('serializes concurrent disposals so stock cannot go negative', async () => {
    const concurrentProduct = await addProduct();
    await posted(
      body('receipt', [
        {
          productId: concurrentProduct,
          enteredUnit: 'ea',
          enteredQuantity: '10',
          lotCode: 'RACE',
          expiryDate: '2028-01-01',
        },
      ]),
      'owner',
    );
    const payload = () =>
      body('disposal', [
        {
          productId: concurrentProduct,
          enteredUnit: 'ea',
          enteredQuantity: '6',
          lotCode: 'RACE',
          expiryDate: '2028-01-01',
        },
      ]);
    const replies = await Promise.all([
      call('owner', payload(), uuidv7()),
      call('owner', payload(), uuidv7()),
    ]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
    const balance = await withTenant(ta, async (tx) =>
      tx.execute<{ quantity: string }>(sql`
      SELECT quantity::text AS quantity FROM stock_balances
      WHERE warehouse_id=${warehouseA}::uuid AND product_id=${concurrentProduct}::uuid AND lot_code='RACE'`),
    );
    expect(balance.rows).toEqual([{ quantity: '4.000' }]);
    const sum = await withTenant(ta, async (tx) =>
      tx.execute<{ quantity: string }>(sql`
      SELECT sum(quantity)::text AS quantity FROM stock_movements
      WHERE warehouse_id=${warehouseA}::uuid AND product_id=${concurrentProduct}::uuid AND lot_code='RACE'`),
    );
    expect(sum.rows).toEqual([{ quantity: '4.000' }]);
  });
});
