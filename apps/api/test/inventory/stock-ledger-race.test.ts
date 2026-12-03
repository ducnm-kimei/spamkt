// S8-08b: HTTP ledger races exercise balance triggers and warehouse/document locking on Postgres.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { PLAN_FEATURE_INVENTORY } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { codeOf, config, type Server, type SignedIn, signedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

let server: Server;
let tenantId: string;
let branchA: string;
let branchB: string;
let warehouseA: string;
let warehouseB: string;
let owner: SignedIn;
const host = `stock-race-${uuidv7()}.spa.localhost`;
const key = () => uuidv7();
const request = (path: string, payload?: unknown, idempotencyKey = key()) =>
  send(server.port, 'POST', `${host}:${server.port}`, path, {
    lines: [
      ['authorization', `Bearer ${owner.token}`],
      ...(path === '/inventory/documents' ? [['Idempotency-Key', idempotencyKey] as const] : []),
    ],
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
const post = (
  kind: string,
  warehouseId: string,
  productId: string,
  quantity: string,
  extra: Record<string, unknown> = {},
) => {
  const { lotCode, ...documentExtra } = extra;
  return request('/inventory/documents', {
    kind,
    warehouseId,
    ...documentExtra,
    lines: [
      { productId, enteredUnit: 'ea', enteredQuantity: quantity, ...(lotCode ? { lotCode } : {}) },
    ],
  });
};
async function addProduct() {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
      VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${`R-${id.slice(-8)}`}, 'Race product', 'consumable', 'ea', ${owner.userId}::uuid)`),
  );
  return id;
}
async function assertLedgerMatchesBalances() {
  const result = await withTenant(tenantId, (tx) =>
    tx.execute<{ count: string }>(sql`
      SELECT count(*)::text AS count FROM stock_balances b
      FULL JOIN (
        SELECT warehouse_id, product_id, lot_code, sum(quantity) s
        FROM stock_movements GROUP BY 1,2,3
      ) m USING (warehouse_id, product_id, lot_code)
      WHERE coalesce(b.quantity,0) <> coalesce(m.s,0)`),
  );
  expect(result.rows[0]?.count).toBe('0');
}
beforeAll(async () => {
  tenantId = await createTestTenant();
  const planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_INVENTORY] });
  await insertSubscription(tenantId, { planId, branchQuota: 3, userQuota: 10 });
  branchA = uuidv7();
  branchB = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.insert(branches).values([
      { id: branchA, tenantId, name: 'Race A' },
      { id: branchB, tenantId, name: 'Race B' },
    ]),
  );
  const roles = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
  owner = await signedIn(tenantId, 'Stock race owner');
  await withTenant(tenantId, (tx) =>
    tx
      .insert(userBranchRoles)
      .values({ tenantId, userId: owner.userId, roleId: roles.owner, branchId: null }),
  );
  warehouseA = uuidv7();
  warehouseB = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES
      (${warehouseA}::uuid, current_setting('app.tenant_id')::uuid, ${branchA}::uuid, 'Race A'),
      (${warehouseB}::uuid, current_setting('app.tenant_id')::uuid, ${branchB}::uuid, 'Race B')`),
  );
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: { resolve: async () => tenantId },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('stock ledger HTTP concurrency', () => {
  it('preserves balance = ledger under concurrent posts and archive races', async () => {
    for (let i = 0; i < 10; i++) {
      const productId = await addProduct();
      const receipt = await post('receipt', warehouseA, productId, '10', { lotCode: `D${i}` });
      expect(receipt.status, receipt.text).toBe(201);
      const dispose = (quantity: string) =>
        post('disposal', warehouseA, productId, quantity, { lotCode: `D${i}` });
      const disposals = await Promise.all([dispose('6'), dispose('6')]);
      expect(disposals.map((reply) => reply.status).sort()).toEqual([201, 409]);
      await assertLedgerMatchesBalances();
    }

    for (let i = 0; i < 10; i++) {
      const productId = await addProduct();
      expect((await post('receipt', warehouseA, productId, '10')).status).toBe(201);
      const concurrent = await Promise.all([
        request('/inventory/documents', {
          kind: 'stocktake',
          warehouseId: warehouseA,
          lines: [{ productId, countedQuantity: '50' }],
        }),
        post('receipt', warehouseA, productId, '5'),
      ]);
      expect(concurrent.map((reply) => reply.status)).toEqual([201, 201]);
      await assertLedgerMatchesBalances();
    }

    for (let i = 0; i < 10; i++) {
      const productId = await addProduct();
      const original = await post('receipt', warehouseA, productId, '5');
      expect(original.status, original.text).toBe(201);
      const documentId = JSON.parse(original.text).id as string;
      const reversed = await Promise.all([
        request(`/inventory/documents/${documentId}/reversal`, {}),
        request(`/inventory/documents/${documentId}/reversal`, {}),
      ]);
      expect(reversed.map((reply) => reply.status).sort()).toEqual([201, 409]);
      expect(reversed.find((reply) => reply.status === 409)).toBeDefined();
      expect(codeOf(reversed.find((reply) => reply.status === 409)!)).toBe('409 ALREADY_REVERSED');
      await assertLedgerMatchesBalances();
    }

    for (let i = 0; i < 10; i++) {
      const productId = await addProduct();
      for (const warehouseId of [warehouseA, warehouseB])
        expect((await post('receipt', warehouseId, productId, '10')).status).toBe(201);
      const transfer = (from: string, to: string) =>
        request('/inventory/documents', {
          kind: 'transfer',
          warehouseId: from,
          destWarehouseId: to,
          lines: [{ productId, enteredUnit: 'ea', enteredQuantity: '6' }],
        });
      const replies = await Promise.all([
        transfer(warehouseA, warehouseB),
        transfer(warehouseB, warehouseA),
      ]);
      expect(
        replies.every(
          (reply) =>
            reply.status === 201 ||
            (reply.status === 409 && codeOf(reply) === '409 INSUFFICIENT_STOCK'),
        ),
      ).toBe(true);
      await assertLedgerMatchesBalances();
    }

    for (let i = 0; i < 5; i++) {
      const archiveWarehouseId = uuidv7();
      await withTenant(tenantId, (tx) =>
        tx.execute(sql`INSERT INTO warehouses (id, tenant_id, branch_id, name)
          VALUES (${archiveWarehouseId}::uuid, current_setting('app.tenant_id')::uuid, ${branchA}::uuid, ${`Archive race ${i}`})`),
      );
      const productId = await addProduct();
      const [archive, receipt] = await Promise.all([
        request(`/inventory/warehouses/${archiveWarehouseId}/archive`),
        post('receipt', archiveWarehouseId, productId, '1'),
      ]);
      expect(
        (archive.status === 200 &&
          receipt.status === 422 &&
          codeOf(receipt) === '422 WAREHOUSE_ARCHIVED') ||
          (archive.status === 409 &&
            codeOf(archive) === '409 WAREHOUSE_NOT_EMPTY' &&
            receipt.status === 201),
      ).toBe(true);
      await assertLedgerMatchesBalances();
    }
  }, 120_000);
});
