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
import { postDocument } from '../../src/modules/inventory/stock-ledger.repository.js';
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
const reverseCall = (key: Key, id: string, payload: unknown = {}) =>
  send(
    server.port,
    'POST',
    `${key === 'ownerB' ? HOST.b : key.endsWith('C') ? HOST.c : HOST.a}:${server.port}`,
    `/inventory/documents/${id}/reversal`,
    { lines: [['authorization', `Bearer ${actors[key].token}`]], body: JSON.stringify(payload) },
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

  it('posts stocktake differences only and audits written movement count', async () => {
    const lotProduct = await addProduct();
    const plainProduct = await addProduct();
    await posted(
      body('receipt', [
        {
          productId: lotProduct,
          enteredUnit: 'ea',
          enteredQuantity: '10',
          lotCode: 'L1',
          expiryDate: '2028-01-01',
        },
        { productId: plainProduct, enteredUnit: 'ea', enteredQuantity: '5', lotCode: 'PLAIN' },
      ]),
    );
    const reply = await call(
      'owner',
      body('stocktake', [
        { productId: lotProduct, countedQuantity: '7', lotCode: 'L1' },
        { productId: plainProduct, countedQuantity: '5', lotCode: 'PLAIN' },
      ]),
      uuidv7(),
    );
    expect(reply.status, reply.text).toBe(201);
    const document = stockDocumentSchema.parse(json(reply.text));
    expect(document.lines).toHaveLength(1);
    expect(document.lines[0]).toMatchObject({
      kind: 'stocktake',
      quantity: '-3.000',
      countedQuantity: '7.000',
      lotCode: 'L1',
      expiryDate: '2028-01-01',
      enteredUnit: 'ea',
      enteredQuantity: '7.000',
      unitFactor: '1.000000',
    });
    const audit = await withTenant(ta, (tx) =>
      tx.execute<{ after: Record<string, unknown> }>(sql`
        SELECT after FROM audit_logs WHERE action='inventory.document_posted' AND object_id=${document.id}::uuid`),
    );
    expect(audit.rows[0]?.after).toMatchObject({ kind: 'stocktake', lineCount: 1 });
  });

  it('allows an all-zero stocktake and refuses to reverse it', async () => {
    const zeroProduct = await addProduct();
    const reply = await call(
      'owner',
      body('stocktake', [{ productId: zeroProduct, countedQuantity: '0' }]),
      uuidv7(),
    );
    expect(reply.status, reply.text).toBe(201);
    const document = stockDocumentSchema.parse(json(reply.text));
    expect(document.lines).toEqual([]);
    expect(codeOf(await reverseCall('owner', document.id))).toBe('409 REVERSAL_NOT_ALLOWED');
  });

  it('rejects duplicate product-lot stocktake lines', async () => {
    const duplicate = await call(
      'owner',
      body('stocktake', [
        { productId: product, countedQuantity: '1', lotCode: 'SAME' },
        { productId: product, countedQuantity: '2', lotCode: 'SAME' },
      ]),
      uuidv7(),
    );
    expect(codeOf(duplicate)).toBe('400 BAD_REQUEST');
  });

  it('transfers stock as a paired outflow and inflow with shared lot metadata', async () => {
    const transferProduct = await addProduct();
    await posted(
      body('receipt', [
        {
          productId: transferProduct,
          enteredUnit: 'ea',
          enteredQuantity: '8',
          lotCode: 'T1',
          expiryDate: '2029-04-30',
        },
      ]),
    );
    const idempotencyKey = uuidv7();
    const reply = await call(
      'owner',
      body(
        'transfer',
        [{ productId: transferProduct, enteredUnit: 'ea', enteredQuantity: '4', lotCode: 'T1' }],
        { destWarehouseId: warehouseB },
      ),
      idempotencyKey,
    );
    expect(reply.status, reply.text).toBe(201);
    const doc = stockDocumentSchema.parse(json(reply.text));
    expect(doc.destWarehouseId).toBe(warehouseB);
    expect(doc.lines).toHaveLength(2);
    expect(
      doc.lines
        .map(({ kind, warehouseId, quantity, lineNo, lotCode, expiryDate }) => ({
          kind,
          warehouseId,
          quantity,
          lineNo,
          lotCode,
          expiryDate,
        }))
        .sort((a, b) => a.kind.localeCompare(b.kind)),
    ).toEqual([
      {
        kind: 'transfer_in',
        warehouseId: warehouseB,
        quantity: '4.000',
        lineNo: 1,
        lotCode: 'T1',
        expiryDate: '2029-04-30',
      },
      {
        kind: 'transfer_out',
        warehouseId: warehouseA,
        quantity: '-4.000',
        lineNo: 1,
        lotCode: 'T1',
        expiryDate: '2029-04-30',
      },
    ]);
    expect(
      codeOf(
        await call(
          'owner',
          body(
            'transfer',
            [
              {
                productId: transferProduct,
                enteredUnit: 'ea',
                enteredQuantity: '4',
                lotCode: 'T1',
              },
            ],
            { destWarehouseId: centralWarehouse },
          ),
          idempotencyKey,
        ),
      ),
    ).toBe('409 IDEMPOTENCY_KEY_REUSED');
    const audit = await withTenant(ta, (tx) =>
      tx.execute<{ after: Record<string, unknown> }>(sql`
        SELECT after FROM audit_logs WHERE action='inventory.document_posted' AND object_id=${doc.id}::uuid`),
    );
    expect(audit.rows[0]?.after).toMatchObject({
      lineCount: 2,
      warehouseIds: [warehouseA, warehouseB],
    });
    expect(
      codeOf(
        await call(
          'owner',
          body(
            'transfer',
            [
              {
                productId: transferProduct,
                enteredUnit: 'ea',
                enteredQuantity: '1',
                lotCode: 'DUP',
              },
              {
                productId: transferProduct,
                enteredUnit: 'ea',
                enteredQuantity: '1',
                lotCode: 'DUP',
              },
            ],
            { destWarehouseId: warehouseB },
          ),
          uuidv7(),
        ),
      ),
    ).toBe('400 BAD_REQUEST');
  });

  it('enforces both warehouse coverage and the transfer input limit', async () => {
    const line = { productId: product, enteredUnit: 'ea', enteredQuantity: '1' };
    const before = await snapshot();
    for (const [source, dest] of [
      [warehouseA, centralWarehouse],
      [warehouseB, warehouseA],
      [warehouseA, warehouseB],
    ] as const) {
      expect(
        codeOf(
          await call(
            'mgrA',
            { kind: 'transfer', warehouseId: source, destWarehouseId: dest, lines: [line] },
            uuidv7(),
          ),
        ),
      ).toBe('404 NOT_FOUND');
    }
    expect(await snapshot()).toEqual(before);
    expect(
      codeOf(
        await call(
          'owner',
          { kind: 'transfer', warehouseId: warehouseA, destWarehouseId: warehouseA, lines: [line] },
          uuidv7(),
        ),
      ),
    ).toBe('422 TRANSFER_SAME_WAREHOUSE');
    expect(
      codeOf(
        await call(
          'owner',
          {
            kind: 'transfer',
            warehouseId: warehouseA,
            destWarehouseId: warehouseB,
            lines: Array.from({ length: 101 }, () => line),
          },
          uuidv7(),
        ),
      ),
    ).toBe('400 BAD_REQUEST');
  });

  it('rolls back a transfer that overdraws its source warehouse', async () => {
    const transferProduct = await addProduct();
    await posted(
      body('receipt', [
        {
          productId: transferProduct,
          enteredUnit: 'ea',
          enteredQuantity: '2',
          lotCode: 'OVERDRAW',
        },
      ]),
    );
    const before = await snapshot();
    const reply = await call(
      'owner',
      body(
        'transfer',
        [
          {
            productId: transferProduct,
            enteredUnit: 'ea',
            enteredQuantity: '3',
            lotCode: 'OVERDRAW',
          },
        ],
        { destWarehouseId: warehouseB },
      ),
      uuidv7(),
    );
    expect(codeOf(reply)).toBe('409 INSUFFICIENT_STOCK');
    expect(await snapshot()).toEqual(before);
  });

  it('reverses original lines, enforces permission and scope, and audits both events', async () => {
    const reversalProduct = await addProduct();
    const original = await posted(
      body('receipt', [
        {
          productId: reversalProduct,
          enteredUnit: 'ea',
          enteredQuantity: '5',
          lotCode: 'REV',
          expiryDate: '2030-01-01',
        },
      ]),
    );
    const malformed = await reverseCall('owner', 'bad-id');
    expect(codeOf(malformed)).toBe('404 NOT_FOUND');
    expect(codeOf(await reverseCall('owner', original.id, { unexpected: true }))).toBe(
      '400 BAD_REQUEST',
    );
    for (const key of ['sale', 'tech', 'doctor'] as const)
      expect(codeOf(await reverseCall(key, original.id))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await reverseCall('ownerB', original.id))).toBe('404 NOT_FOUND');
    expect(codeOf(await reverseCall('ownerC', original.id))).toBe('403 INVENTORY_DISABLED');
    const managerReverse = await reverseCall('mgrA', original.id);
    expect(managerReverse.status, managerReverse.text).toBe(201);
    const managerDoc = stockDocumentSchema.parse(json(managerReverse.text));
    expect(managerDoc.lines[0]).toMatchObject({
      kind: 'reversal',
      quantity: '-5.000',
      reversesMovementId: original.lines[0]!.id,
    });
    const second = await reverseCall('owner', original.id);
    expect(codeOf(second)).toBe('409 ALREADY_REVERSED');
    expect(codeOf(await reverseCall('owner', managerDoc.id))).toBe('409 REVERSAL_NOT_ALLOWED');
    const transferProduct = await addProduct();
    await posted(
      body('receipt', [
        {
          productId: transferProduct,
          enteredUnit: 'ea',
          enteredQuantity: '3',
          lotCode: 'TRANSFER',
        },
      ]),
    );
    const transferReply = await call(
      'owner',
      body(
        'transfer',
        [
          {
            productId: transferProduct,
            enteredUnit: 'ea',
            enteredQuantity: '1',
            lotCode: 'TRANSFER',
          },
        ],
        { destWarehouseId: warehouseB },
      ),
      uuidv7(),
    );
    expect(transferReply.status).toBe(201);
    const transfer = stockDocumentSchema.parse(json(transferReply.text));
    expect(codeOf(await reverseCall('mgrA', transfer.id))).toBe('404 NOT_FOUND');
    const rows = await withTenant(ta, (tx) =>
      tx.execute<{ action: string; objectId: string; after: Record<string, unknown> }>(sql`
        SELECT action, object_id::text AS "objectId", after FROM audit_logs
        WHERE (action='inventory.document_posted' AND object_id=${managerDoc.id}::uuid)
          OR (action='inventory.document_reversed' AND object_id=${original.id}::uuid)`),
    );
    expect(rows.rows.map((row) => row.action).sort()).toEqual([
      'inventory.document_posted',
      'inventory.document_reversed',
    ]);
    expect(rows.rows.find((row) => row.action === 'inventory.document_posted')?.after).toEqual({
      documentId: managerDoc.id,
      kind: 'reversal',
      source: 'manual',
      lineCount: 1,
      warehouseIds: [warehouseA],
    });
    expect(rows.rows.find((row) => row.action === 'inventory.document_reversed')).toMatchObject({
      objectId: original.id,
      after: { documentId: original.id, reversalId: managerDoc.id },
    });
    expect(rows.rows.find((row) => row.action === 'inventory.document_reversed')?.after).toEqual({
      documentId: original.id,
      reversalId: managerDoc.id,
    });
  });

  it('reverses a transfer into both original warehouses and refuses an overdrawn reversal', async () => {
    const p = await addProduct();
    const receipt = await posted(
      body('receipt', [{ productId: p, enteredUnit: 'ea', enteredQuantity: '5', lotCode: 'PAIR' }]),
    );
    const beforeTransfer = await withTenant(ta, (tx) =>
      tx.execute<{ warehouseId: string; quantity: string }>(sql`
        SELECT warehouse_id::text AS "warehouseId", quantity::text AS quantity
        FROM stock_balances WHERE product_id=${p}::uuid ORDER BY warehouse_id`),
    );
    const transferReply = await call(
      'owner',
      body(
        'transfer',
        [{ productId: p, enteredUnit: 'ea', enteredQuantity: '2', lotCode: 'PAIR' }],
        { destWarehouseId: warehouseB },
      ),
      uuidv7(),
    );
    expect(transferReply.status, transferReply.text).toBe(201);
    const transfer = stockDocumentSchema.parse(json(transferReply.text));
    const reversalReply = await reverseCall('owner', transfer.id);
    expect(reversalReply.status, reversalReply.text).toBe(201);
    const reversal = stockDocumentSchema.parse(json(reversalReply.text));
    expect(reversal.lines).toHaveLength(2);
    expect(reversal.lines.map((line) => line.reversesMovementId).sort()).toEqual(
      transfer.lines.map((line) => line.id).sort(),
    );
    const afterReversal = await withTenant(ta, (tx) =>
      tx.execute<{ warehouseId: string; quantity: string }>(sql`
        SELECT warehouse_id::text AS "warehouseId", quantity::text AS quantity
        FROM stock_balances WHERE product_id=${p}::uuid ORDER BY warehouse_id`),
    );
    // A reversal nets quantities back; the destination keeps a zero balance row (rows are never deleted).
    expect(afterReversal.rows.filter((row) => Number(row.quantity) !== 0)).toEqual(
      beforeTransfer.rows.filter((row) => Number(row.quantity) !== 0),
    );
    const disposal = await call(
      'owner',
      body('disposal', [
        { productId: p, enteredUnit: 'ea', enteredQuantity: '5', lotCode: 'PAIR' },
      ]),
      uuidv7(),
    );
    expect(disposal.status).toBe(201);
    const beforeFailedReversal = await snapshot();
    expect(codeOf(await reverseCall('owner', receipt.id))).toBe('409 INSUFFICIENT_STOCK');
    expect(await snapshot()).toEqual(beforeFailedReversal);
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
      body('receipt', [
        { productId: stocked, enteredUnit: 'ea', enteredQuantity: '5', lotCode: 'ROLLBACK' },
      ]),
      'owner',
    );
    const before = await snapshot();
    const reply = await call(
      'owner',
      body('disposal', [
        {
          productId: stocked,
          enteredUnit: 'ea',
          enteredQuantity: '1',
          lotCode: 'ROLLBACK',
        },
        { productId: empty, enteredUnit: 'ea', enteredQuantity: '1', lotCode: 'ROLLBACK' },
      ]),
      uuidv7(),
    );
    expect(codeOf(reply)).toBe('409 INSUFFICIENT_STOCK');
    expect(json(reply.text).lineNo).toBe(2);
    const firstLineFailure = await call(
      'owner',
      body('disposal', [
        { productId: empty, enteredUnit: 'ea', enteredQuantity: '1', lotCode: 'ROLLBACK' },
      ]),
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

  it('merges receipts with the same lot expiry and splits a conflicting expiry', async () => {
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
        {
          productId: lotProduct,
          enteredUnit: 'ea',
          enteredQuantity: '3',
          lotCode: 'L-Y',
          expiryDate: '2027-01-31',
        },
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
    const shifted = await call(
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
    );
    expect(shifted.status, shifted.text).toBe(201);
    expect(stockDocumentSchema.parse(json(shifted.text)).lines[0]).toMatchObject({
      lotCode: 'L-Y#2',
      expiryDate: '2027-02-01',
    });
  });

  it('allows disposal of archived products and brings their stock to zero', async () => {
    const archived = await addProduct();
    const receipt = await posted(
      body('receipt', [{ productId: archived, enteredUnit: 'ea', enteredQuantity: '4' }]),
    );
    const lotCode = receipt.lines[0]!.lotCode;
    expect(lotCode).toMatch(/^NB-/);
    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE products SET status='archived', archived_at=now()
        WHERE id=${archived}::uuid`),
    );
    const disposal = await call(
      'owner',
      body('disposal', [{ productId: archived, enteredUnit: 'ea', enteredQuantity: '4', lotCode }]),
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

  it.each(['disposal', 'stocktake', 'transfer'] as const)(
    'rejects reversal of an archived product %s that would increase stock',
    async (kind) => {
      const productId = await addProduct();
      const line = {
        productId,
        enteredUnit: 'ea',
        enteredQuantity: '3',
        lotCode: 'ARCHIVED',
      };
      await posted(body('receipt', [{ ...line, enteredQuantity: '10' }]));
      const original = await posted(
        body(
          kind,
          kind === 'stocktake'
            ? [{ productId, countedQuantity: '7', lotCode: line.lotCode }]
            : [line],
          kind === 'transfer' ? { destWarehouseId: warehouseB } : {},
        ),
      );
      await withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE products SET status='archived', archived_at=now()
          WHERE id=${productId}::uuid`),
      );
      const balances = () =>
        withTenant(
          ta,
          async (tx) =>
            (
              await tx.execute<{ warehouseId: string; quantity: string }>(sql`
              SELECT warehouse_id::text AS "warehouseId", quantity::text AS quantity
              FROM stock_balances WHERE product_id=${productId}::uuid
              ORDER BY warehouse_id, lot_code`)
            ).rows,
        );
      const before = await balances();
      const counts = await snapshot();
      expect(codeOf(await reverseCall('owner', original.id))).toBe('422 PRODUCT_ARCHIVED');
      expect(await balances()).toEqual(before);
      expect(await snapshot()).toEqual(counts);
    },
  );

  it('allows reversing an archived product receipt to reduce its stock to zero', async () => {
    const productId = await addProduct();
    const receipt = await posted(
      body('receipt', [
        { productId, enteredUnit: 'ea', enteredQuantity: '4', lotCode: 'ARCHIVED-COPY' },
      ]),
    );
    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE products SET status='archived', archived_at=now()
        WHERE id=${productId}::uuid`),
    );
    const reply = await reverseCall('owner', receipt.id);
    expect(reply.status, reply.text).toBe(201);
    const reversal = stockDocumentSchema.parse(json(reply.text));
    expect(reversal.lines).toHaveLength(1);
    expect(reversal.lines[0]).toMatchObject({
      quantity: '-4.000',
      reversesMovementId: receipt.lines[0]!.id,
    });
    const balance = await withTenant(ta, (tx) =>
      tx.execute<{ quantity: string }>(sql`
        SELECT quantity::text AS quantity FROM stock_balances
        WHERE warehouse_id=${warehouseA}::uuid AND product_id=${productId}::uuid
          AND lot_code='ARCHIVED-COPY'`),
    );
    expect(balance.rows).toEqual([{ quantity: '0.000' }]);
  });

  it.each(['', 'ARCHIVED'])(
    'permits only equal or lower stocktake counts for an archived product in lot %j',
    async (lotCode) => {
      const productId = await addProduct();
      const lot = lotCode === '' ? {} : { lotCode };
      if (lotCode === '')
        await posted(body('stocktake', [{ productId, countedQuantity: '10.250' }]));
      else
        await posted(
          body('receipt', [{ productId, enteredUnit: 'ea', enteredQuantity: '10.250', ...lot }]),
        );
      await withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE products SET status='archived', archived_at=now()
          WHERE id=${productId}::uuid`),
      );
      const count = (countedQuantity: string) =>
        body('stocktake', [{ productId, countedQuantity, ...lot }]);
      const before = await snapshot();
      expect(codeOf(await call('owner', count('10.251'), uuidv7()))).toBe('422 PRODUCT_ARCHIVED');
      expect(await snapshot()).toEqual(before);
      const balance = () =>
        withTenant(
          ta,
          async (tx) =>
            (
              await tx.execute<{ quantity: string }>(sql`
              SELECT quantity::text AS quantity FROM stock_balances
              WHERE warehouse_id=${warehouseA}::uuid AND product_id=${productId}::uuid
                AND lot_code=${lotCode}`)
            ).rows,
        );
      expect(await balance()).toEqual([{ quantity: '10.250' }]);
      expect((await posted(count('10.250'))).lines).toEqual([]);
      const reduced = await posted(count('9.125'));
      expect(reduced.lines).toHaveLength(1);
      expect(reduced.lines[0]).toMatchObject({ quantity: '-1.125', countedQuantity: '9.125' });
      expect(await balance()).toEqual([{ quantity: '9.125' }]);
    },
  );

  it('treats a missing archived product balance as zero for stocktakes', async () => {
    const productId = await addProduct(ta, { archived: true });
    const count = (countedQuantity: string) => body('stocktake', [{ productId, countedQuantity }]);
    const before = await snapshot();
    expect(codeOf(await call('owner', count('0.001'), uuidv7()))).toBe('422 PRODUCT_ARCHIVED');
    expect(await snapshot()).toEqual(before);
    expect((await posted(count('0'))).lines).toEqual([]);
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
      body(
        'receipt',
        [
          {
            productId: stockProduct,
            enteredUnit: 'ea',
            enteredQuantity: '5',
            lotCode: 'ARCHIVE-CHECK',
          },
        ],
        { warehouseId: stockWarehouse },
      ),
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
      body(
        'disposal',
        [
          {
            productId: stockProduct,
            enteredUnit: 'ea',
            enteredQuantity: '5',
            lotCode: 'ARCHIVE-CHECK',
          },
        ],
        { warehouseId: stockWarehouse },
      ),
    );
    const archived = await archiveWarehouse('owner', stockWarehouse);
    expect(archived.status, archived.text).toBe(200);
    expect(json(archived.text)).toMatchObject({ status: 'archived' });
    expect(
      codeOf(
        await call(
          'owner',
          body('receipt', [{ productId: stockProduct, enteredUnit: 'ea', enteredQuantity: '1' }], {
            warehouseId: stockWarehouse,
          }),
          uuidv7(),
        ),
      ),
    ).toBe('422 WAREHOUSE_ARCHIVED');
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

  it('posts a sale_return into the sold lot, refuses its manual reversal and an archived product', async () => {
    const soldProduct = await addProduct();
    await posted(
      body('receipt', [
        { productId: soldProduct, enteredUnit: 'ea', enteredQuantity: '5', lotCode: 'RET' },
      ]),
    );
    const customerId = uuidv7();
    const orderId = uuidv7();
    await withTenant(ta, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
        VALUES (${customerId}::uuid, current_setting('app.tenant_id')::uuid, 'manual')`);
      await tx.execute(sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
        VALUES (${orderId}::uuid, current_setting('app.tenant_id')::uuid, ${customerId}::uuid,
          ${branchA}::uuid, ${actors.owner.userId}::uuid)`);
    });
    const postLinked = (kind: 'sale_issue' | 'sale_return', enteredQuantity: string) =>
      withTenant(ta, (tx) =>
        postDocument(tx, {
          kind,
          source: 'manual',
          warehouseId: warehouseA,
          destWarehouseId: null,
          customerOrderId: orderId,
          actorUserId: actors.owner.userId,
          idempotencyKey: null,
          requestHash: null,
          reasonCode: kind === 'sale_return' ? 'customer_return' : null,
          note: null,
          lines: [
            {
              lineNo: 1,
              kind,
              warehouseId: warehouseA,
              productId: soldProduct,
              enteredUnit: 'ea',
              enteredQuantity,
              lotCode: 'RET',
              expiryDate: null,
            },
          ],
        }),
      );
    await postLinked('sale_issue', '3');
    const returnId = await postLinked('sale_return', '2');
    const state = () =>
      withTenant(ta, async (tx) => {
        const rows = await tx.execute<{ balance: string; code: string; quantity: string }>(sql`
          SELECT b.quantity::text AS balance, d.code, m.quantity::text AS quantity
          FROM stock_documents d
          JOIN stock_movements m ON m.document_id = d.id
          JOIN stock_balances b ON b.warehouse_id = m.warehouse_id
            AND b.product_id = m.product_id AND b.lot_code = m.lot_code
          WHERE d.id = ${returnId}::uuid`);
        return rows.rows;
      });
    const before = await state();
    expect(before).toEqual([
      {
        balance: '4.000',
        code: expect.stringMatching(/^TH-\d{6}-[A-Z2-7]{4}$/),
        quantity: '2.000',
      },
    ]);
    expect(codeOf(await reverseCall('owner', returnId))).toBe('409 REVERSAL_NOT_ALLOWED');

    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE products SET status = 'archived', archived_at = now()
        WHERE id = ${soldProduct}::uuid`),
    );
    await expect(postLinked('sale_return', '1')).rejects.toMatchObject({
      code: 'PRODUCT_ARCHIVED',
    });
    expect(await state()).toEqual(before);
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
    for (const kind of ['sale_issue', 'sale_return', 'consumption', 'reversal'])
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
