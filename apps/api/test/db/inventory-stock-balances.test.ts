// S8-04c runtime checks: stock balances and lots are readable but writable only via the movement triggers.
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, expect, it, vi } from 'vitest';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { errorSqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const tenant = async (name: string) => {
  return createTestTenant(name);
};

async function inventory(tenantId: string) {
  const userId = uuid();
  const productId = uuid();
  const warehouses = [uuid(), uuid()];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO users (id,tenant_id,full_name,email)
      VALUES (${userId},${tenantId},'Balance Owner',${`balance-${userId}@example.test`})`);
    await tx.execute(sql`INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
      VALUES (${productId},${tenantId},${`B${productId.slice(0, 6)}`},'Balance product','consumable','ea',${userId})`);
    await tx.execute(sql`INSERT INTO warehouses (id,tenant_id,name)
      VALUES (${warehouses[0]},${tenantId},'Balance A'),(${warehouses[1]},${tenantId},'Balance B')`);
  });
  return { userId, productId, warehouses };
}

async function document(
  tx: Tx,
  tenantId: string,
  userId: string,
  warehouseId: string,
  kind: string,
  destWarehouseId: string | null = null,
  reversesDocumentId: string | null = null,
) {
  const id = uuid();
  await tx.execute(sql`INSERT INTO stock_documents
    (id,tenant_id,code,kind,source,warehouse_id,dest_warehouse_id,reverses_document_id,actor_kind,created_by)
    VALUES (${id},${tenantId},${`B${id.replaceAll('-', '').slice(-29)}`},${kind},'manual',${warehouseId},${destWarehouseId},${reversesDocumentId},'user',${userId})`);
  return id;
}

async function movement(
  tenantId: string,
  f: Awaited<ReturnType<typeof inventory>>,
  warehouseId: string,
  kind: string,
  quantity: number,
  options: { lot?: string; expiry?: string; documentId?: string; reversalId?: string } = {},
) {
  return withTenant(tenantId, async (tx) => {
    const doc = options.documentId ?? (await document(tx, tenantId, f.userId, warehouseId, kind));
    const id = uuid();
    await tx.execute(sql`INSERT INTO stock_movements
      (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,reverses_movement_id,created_by)
      VALUES (${id},${tenantId},${doc},1,${warehouseId},${f.productId},${kind},'manual',${quantity},${options.lot ?? ''},${options.expiry ?? null},'ea',${Math.abs(quantity)},1,${options.reversalId ?? null},${f.userId})`);
    return id;
  });
}

it('denies direct writes and isolates balance reads by tenant', async () => {
  const a = await tenant('Stock balances A');
  const b = await tenant('Stock balances B');
  const f = await inventory(a);
  const lot = 'app-protected';
  await movement(a, f, f.warehouses[0]!, 'receipt', 2, { lot, expiry: '2032-01-01' });
  for (const statement of [
    sql`INSERT INTO stock_balances (tenant_id,warehouse_id,product_id,lot_code,quantity)
      VALUES (${a},${f.warehouses[0]},${f.productId},'direct',1)`,
    sql`UPDATE stock_balances SET quantity=0 WHERE product_id=${f.productId}`,
    sql`DELETE FROM stock_balances WHERE product_id=${f.productId}`,
    sql`INSERT INTO stock_lots (tenant_id,product_id,lot_code) VALUES (${a},${f.productId},'direct')`,
    sql`UPDATE stock_lots SET lot_code='changed' WHERE product_id=${f.productId}`,
    sql`DELETE FROM stock_lots WHERE product_id=${f.productId}`,
    sql`TRUNCATE stock_lots`,
    sql`TRUNCATE stock_balances`,
  ]) {
    expect(
      await withTenant(a, (tx) => tx.execute(statement)).then(() => undefined, errorSqlState),
    ).toBe('42501');
  }
  const visible = await withTenant(
    b,
    async (tx) =>
      (await tx.execute(sql`SELECT count(*)::int AS n FROM stock_balances WHERE tenant_id=${a}`))
        .rows[0]!.n,
  );
  expect(visible).toBe(0);
});

it('serializes concurrent issues, receipts, transfers and reversals without lost updates or deadlocks', async () => {
  const t = await tenant('Stock balance races');
  const f = await inventory(t);
  const [w1, w2] = f.warehouses as [string, string];
  await movement(t, f, w1, 'receipt', 10);
  const issues = await Promise.allSettled(
    Array.from({ length: 12 }, () => movement(t, f, w1, 'consumption', -1)),
  );
  expect(issues.filter((x) => x.status === 'fulfilled')).toHaveLength(10);
  expect(issues.filter((x) => x.status === 'rejected').map((x) => errorSqlState(x.reason))).toEqual(
    ['23514', '23514'],
  );
  await withTenant(t, async (tx) => {
    const rows =
      await tx.execute(sql`SELECT b.quantity, sum(m.quantity) AS ledger FROM stock_balances b
      JOIN stock_movements m USING (tenant_id,warehouse_id,product_id,lot_code)
      WHERE b.tenant_id=${t} AND b.warehouse_id=${w1} AND b.product_id=${f.productId} AND b.lot_code=''
      GROUP BY b.quantity`);
    expect(rows.rows).toEqual([{ quantity: '0.000', ledger: '0.000' }]);
  });

  await Promise.all(
    Array.from({ length: 20 }, () =>
      movement(t, f, w1, 'receipt', 1, { lot: 'shared', expiry: '2033-01-01' }),
    ),
  );
  const lotRows = await withTenant(
    t,
    async (tx) =>
      (
        await tx.execute(sql`SELECT count(*)::int AS n FROM stock_lots
    WHERE tenant_id=${t} AND product_id=${f.productId} AND lot_code='shared'`)
      ).rows[0]!.n,
  );
  const lotBalance = await withTenant(
    t,
    async (tx) =>
      (
        await tx.execute(sql`SELECT quantity FROM stock_balances
    WHERE tenant_id=${t} AND product_id=${f.productId} AND warehouse_id=${w1} AND lot_code='shared'`)
      ).rows[0]!.quantity,
  );
  expect(lotRows).toBe(1);
  expect(lotBalance).toBe('20.000');

  await movement(t, f, w1, 'receipt', 5);
  await movement(t, f, w2, 'receipt', 5);
  let release!: () => void;
  let ready!: (pid: number) => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const held = new Promise<number>((resolve) => (ready = resolve));
  const transferRows = async (tx: Tx, from: string, to: string, doc: string) => {
    const rows = [
      { warehouse: from, kind: 'transfer_out', quantity: -1 },
      { warehouse: to, kind: 'transfer_in', quantity: 1 },
    ].sort((a, b) => (a.warehouse < b.warehouse ? -1 : a.warehouse > b.warehouse ? 1 : 0));
    await tx.execute(sql`INSERT INTO stock_movements
      (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by)
      VALUES (${uuid()},${t},${doc},1,${rows[0]!.warehouse},${f.productId},${rows[0]!.kind},'manual',${rows[0]!.quantity},'ea',1,1,${f.userId}),
              (${uuid()},${t},${doc},1,${rows[1]!.warehouse},${f.productId},${rows[1]!.kind},'manual',${rows[1]!.quantity},'ea',1,1,${f.userId})`);
  };
  const transferRow = async (
    tx: Tx,
    warehouse: string,
    kind: string,
    quantity: number,
    doc: string,
  ) => {
    await tx.execute(sql`INSERT INTO stock_movements
      (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by)
      VALUES (${uuid()},${t},${doc},1,${warehouse},${f.productId},${kind},'manual',${quantity},'ea',1,1,${f.userId})`);
  };
  const transferDoc = async (from: string, to: string) =>
    withTenant(t, (tx) => document(tx, t, f.userId, from, 'transfer', to));
  const firstDoc = await transferDoc(w1, w2);
  const orderedFirstTransferRows = [
    { warehouse: w1, kind: 'transfer_out', quantity: -1 },
    { warehouse: w2, kind: 'transfer_in', quantity: 1 },
  ].sort((a, b) => (a.warehouse < b.warehouse ? -1 : a.warehouse > b.warehouse ? 1 : 0));
  const first = withTenant(t, async (tx) => {
    const pid = (await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!
      .pid;
    try {
      await transferRow(
        tx,
        orderedFirstTransferRows[0]!.warehouse,
        orderedFirstTransferRows[0]!.kind,
        orderedFirstTransferRows[0]!.quantity,
        firstDoc,
      );
    } finally {
      ready(pid);
    }
    await released;
    await transferRow(
      tx,
      orderedFirstTransferRows[1]!.warehouse,
      orderedFirstTransferRows[1]!.kind,
      orderedFirstTransferRows[1]!.quantity,
      firstDoc,
    );
  });
  const firstPid = await held;
  let waitingPid!: (pid: number) => void;
  const waiting = new Promise<number>((resolve) => (waitingPid = resolve));
  const secondDoc = await transferDoc(w2, w1);
  const second = withTenant(t, async (tx) => {
    const pid = (await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!
      .pid;
    waitingPid(pid);
    await transferRows(tx, w2, w1, secondDoc);
  });
  const secondPid = await waiting;
  try {
    await vi.waitFor(
      async () => {
        const blocked = await withTenant(
          t,
          async (tx) =>
            (
              await tx.execute(
                sql`SELECT ${firstPid}::int = ANY(pg_blocking_pids(${secondPid}::int)) AS blocked`,
              )
            ).rows[0]!.blocked,
        );
        expect(blocked).toBe(true);
      },
      { timeout: 5000, interval: 20 },
    );
  } finally {
    release();
  }
  const transfers = await Promise.allSettled([first, second]);
  expect(transfers.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);

  await movement(t, f, w1, 'receipt', 10);
  const before = await withTenant(
    t,
    async (tx) =>
      (
        await tx.execute(sql`SELECT warehouse_id,quantity FROM stock_balances
    WHERE tenant_id=${t} AND product_id=${f.productId} AND lot_code='' ORDER BY warehouse_id`)
      ).rows,
  );
  const sources = await Promise.all(
    Array.from({ length: 10 }, () => movement(t, f, w1, 'consumption', -1)),
  );
  const reversals = await Promise.all(
    sources.map((source) =>
      withTenant(t, async (tx) => {
        const original = await tx.execute<{ document_id: string }>(
          sql`SELECT document_id FROM stock_movements WHERE tenant_id=${t} AND id=${source}`,
        );
        const doc = await document(
          tx,
          t,
          f.userId,
          w1,
          'reversal',
          null,
          original.rows[0]!.document_id,
        );
        await tx.execute(sql`INSERT INTO stock_movements
      (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,reverses_movement_id,created_by)
      VALUES (${uuid()},${t},${doc},1,${w1},${f.productId},'reversal','manual',1,'ea',1,1,${source},${f.userId})`);
      }),
    ),
  );
  expect(reversals).toHaveLength(10);
  const after = await withTenant(
    t,
    async (tx) =>
      (
        await tx.execute(sql`SELECT warehouse_id,quantity FROM stock_balances
    WHERE tenant_id=${t} AND product_id=${f.productId} AND lot_code='' ORDER BY warehouse_id`)
      ).rows,
  );
  expect(after).toEqual(before);
});
