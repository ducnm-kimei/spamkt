// S8-08c: HTTP p95 with 100k real movements and trigger-maintained balances.
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { createLogger } from '@spamkt/logger';
import { PLAN_FEATURE_INVENTORY } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import type { Coverage } from '../../src/modules/inventory/inventory-access.js';
import { listMovements } from '../../src/modules/inventory/stock-reads.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { config, json, type Server, signedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

let server: Server;
type PlanNode = {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
};
function ledgerRowsRead(node: PlanNode): number {
  const own =
    node['Relation Name'] === 'stock_movements'
      ? (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops']
      : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + ledgerRowsRead(child), 0);
}

afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

it('keeps each stock read route below 300ms p95 on 100,000 movements', async () => {
  const tenantId = await createTestTenant();
  const planId = await createTestPlan(4, 10, { features: [PLAN_FEATURE_INVENTORY] });
  await insertSubscription(tenantId, { planId, branchQuota: 4, userQuota: 10 });
  const branchIds = Array.from({ length: 4 }, () => uuidv7());
  await withTenant(tenantId, (tx) =>
    tx
      .insert(branches)
      .values(branchIds.map((id, i) => ({ id, tenantId, name: `Perf branch ${i}` }))),
  );
  const roles = await withTenant(tenantId, (tx) => seedSystemRoles(tx, tenantId));
  const owner = await signedIn(tenantId, 'Perf owner');
  const manager = await signedIn(tenantId, 'Perf manager');
  await withTenant(tenantId, (tx) =>
    tx.insert(userBranchRoles).values([
      { tenantId, userId: owner.userId, roleId: roles.owner, branchId: null },
      { tenantId, userId: manager.userId, roleId: roles.manager, branchId: branchIds[0]! },
    ]),
  );
  const warehouses = Array.from({ length: 5 }, () => uuidv7());
  const products = Array.from({ length: 40 }, () => uuidv7());
  await withTenant(tenantId, async (tx) => {
    await tx.execute(
      sql`INSERT INTO warehouses (id, tenant_id, branch_id, name) VALUES ${sql.join(
        warehouses.map(
          (id, i) =>
            sql`(${id}::uuid, ${tenantId}::uuid, ${branchIds[i] ?? null}::uuid, ${`Perf warehouse ${i}`})`,
        ),
        sql`, `,
      )}`,
    );
    await tx.execute(
      sql`INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by) VALUES ${sql.join(
        products.map(
          (id, i) =>
            sql`(${id}::uuid, ${tenantId}::uuid, ${`PERF-${i}`}, ${`Perf product ${i}`}, 'consumable', 'ea', ${owner.userId}::uuid)`,
        ),
        sql`, `,
      )}`,
    );
  });
  for (let start = 0; start < 500; start += 50) {
    await withTenant(tenantId, async (tx) => {
      const docs = Array.from({ length: 50 }, (_, i) => ({
        id: uuidv7(),
        warehouseId: warehouses[(start + i) % 5]!,
      }));
      await tx.execute(
        sql`INSERT INTO stock_documents (id, tenant_id, code, kind, source, warehouse_id, actor_kind, created_by) VALUES ${sql.join(
          docs.map(
            (doc) =>
              sql`(${doc.id}::uuid, ${tenantId}::uuid, ${`P${doc.id.replaceAll('-', '').slice(-29)}`}, 'receipt', 'manual', ${doc.warehouseId}::uuid, 'user', ${owner.userId}::uuid)`,
          ),
          sql`, `,
        )}`,
      );
      for (const doc of docs) {
        const lines = Array.from(
          { length: 200 },
          (_, i) =>
            sql`(${uuidv7()}::uuid, ${tenantId}::uuid, ${doc.id}::uuid, ${i + 1}, ${doc.warehouseId}::uuid, ${products[i % 40]}::uuid, 'receipt', 'manual', 1, ${`LOT-${Math.floor(i / 40)}`}, 'ea', 1, 1, ${owner.userId}::uuid)`,
        );
        await tx.execute(
          sql`INSERT INTO stock_movements (id, tenant_id, document_id, line_no, warehouse_id, product_id, kind, source, quantity, lot_code, entered_unit, entered_quantity, unit_factor, created_by) VALUES ${sql.join(lines, sql`, `)}`,
        );
      }
    });
  }
  const count = await withTenant(
    tenantId,
    async (tx) =>
      (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM stock_movements`))
        .rows[0]!.n,
  );
  expect(count).toBe(100_000);
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: { resolve: async () => tenantId },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  const ledgerScans: Record<string, number> = {};
  const plans: [string, Coverage, { warehouseId?: string }][] = [
    ['owner movements', { all: true, branchIds: [] }, {}],
    ['owner warehouse movements', { all: true, branchIds: [] }, { warehouseId: warehouses[0]! }],
    ['manager movements', { all: false, branchIds: [branchIds[0]!] }, {}],
  ];
  for (const [name, coverage, filters] of plans) {
    await withTenant(tenantId, async (tx) => {
      // Instrument the exact repository SQL under spa_app RLS, then execute it normally.
      const explained = new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== 'execute') return Reflect.get(target, key, receiver);
          return async (query: SQL) => {
            const result = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
              sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
            );
            console.log(`Stock reads ${name} EXPLAIN`, JSON.stringify(result.rows, null, 2));
            ledgerScans[name] = ledgerRowsRead(result.rows[0]!['QUERY PLAN'][0]!.Plan);
            return tx.execute(query);
          };
        },
      });
      const rows = await listMovements(explained, coverage, {
        ...filters,
        limit: 50,
        costCov: { all: true, branchIds: [] },
      });
      expect(rows).toHaveLength(51);
    });
  }
  const measurements: Record<string, number> = {};
  for (const [name, path, actor] of [
    ['owner balances', 'balances', owner],
    ['owner movements', 'movements', owner],
    ['owner warehouse movements', `movements?warehouseId=${warehouses[0]}`, owner],
    ['manager movements', 'movements', manager],
    ['owner documents', 'documents', owner],
  ] as const) {
    const samples: number[] = [];
    const warmupRequests = 5;
    const measuredRequests = 100;
    for (let i = 0; i < warmupRequests + measuredRequests; i++) {
      const start = performance.now();
      const reply = await send(
        server.port,
        'GET',
        `perf.spa.localhost:${server.port}`,
        `/inventory/${path}`,
        { lines: [['authorization', `Bearer ${actor.token}`]] },
      );
      const elapsed = performance.now() - start;
      if (i >= warmupRequests) samples.push(elapsed);
      expect(reply.status, reply.text).toBe(200);
      const result = json(reply.text) as {
        items: { warehouseId: string }[];
        nextCursor: string | null;
      };
      expect(result.items).toHaveLength(50);
      expect(result.nextCursor).toBeTypeOf('string');
      if (name === 'manager movements')
        expect(result.items.every((row) => row.warehouseId === warehouses[0])).toBe(true);
    }
    samples.sort((a, b) => a - b);
    measurements[name] = samples[Math.ceil(samples.length * 0.95) - 1]!;
  }
  console.log('Stock reads p95 (ms)', measurements);
  console.log('Stock movement ledger rows read', ledgerScans);
  // A page may probe all five warehouse indexes, but must not rescan the 100k-row ledger.
  for (const [name, rows] of Object.entries(ledgerScans))
    expect(rows, `${name}: ledger rows read`).toBeLessThan(1_000);
  for (const [name, p95] of Object.entries(measurements)) expect(p95, name).toBeLessThan(300);
}, 300_000);
