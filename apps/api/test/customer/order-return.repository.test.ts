// S33-02b: the write framework of one order return against real spa_app/RLS (migration 0138): scope,
// replay, over-return protection, and the lock order under transactions that really overlap.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { postGrant } from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import {
  applyCredit,
  type BillingWriteAccess,
  billingWriteAccessOf,
  cancelOrder,
  reversePayment,
} from '../../src/modules/customer/billing/customer-billing.repository.js';
import type { OrderReturnLineInput } from '../../src/modules/customer/billing/order-return-plan.js';
import {
  type OrderReturnRow,
  prepareOrderReturn,
  recordOrderReturn,
} from '../../src/modules/customer/billing/order-return.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, type Tx } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import {
  type BalanceWorld,
  balanceWorld,
  cash,
  firstItemId,
  inTenant,
  makeOrder,
  mergeIntoKept,
  rows,
} from './customer-balance-fixture.js';
import { seedProduct } from './sale-stock-fixture.js';

afterAll(closeDatabase);

const ROUNDS = 10;
const VALUE = 500_000;

interface ProductOrder {
  orderId: string;
  itemId: string;
  productId: string;
}

/** An active order with one product line, bought 3. */
async function productOrder(
  w: BalanceWorld,
  opts: { customerId?: string; branchId?: string; productId?: string } = {},
): Promise<ProductOrder> {
  const productId = opts.productId ?? (await seedProduct(w.tenantId, w.userId));
  const [orderId, itemId] = [uuidv7(), uuidv7()];
  await inTenant(w, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
      VALUES (${orderId}, ${w.tenantId}, ${opts.customerId ?? w.kept}, ${opts.branchId ?? w.branchId},
        ${w.userId})`);
    await tx.execute(sql`INSERT INTO customer_order_items
      (id, tenant_id, order_id, kind, product_id, unit_price_vnd, quantity, cost_total_vnd)
      VALUES (${itemId}, ${w.tenantId}, ${orderId}, 'product', ${productId}, 250000, 3, 90000)`);
  });
  return { orderId, itemId, productId };
}

interface ReturnRequest {
  orderId: string;
  lines: OrderReturnLineInput[];
  customerId?: string;
  reason?: string;
  key?: string;
  access?: BillingWriteAccess;
}

const lineOf = (
  o: ProductOrder,
  quantity: number,
  patch: Partial<OrderReturnLineInput> = {},
): OrderReturnLineInput => ({
  orderItemId: o.itemId,
  quantity,
  valueVnd: VALUE,
  handling: 'restock',
  ...patch,
});

const prepare = (tx: Tx, w: BalanceWorld, r: ReturnRequest) =>
  prepareOrderReturn(tx, r.access ?? w.access, {
    customerId: r.customerId ?? w.kept,
    orderId: r.orderId,
    reason: r.reason ?? 'Wrong size',
    idempotencyKey: r.key ?? uuidv7(),
    lines: r.lines,
  });

type Outcome =
  | { ok: true; replayed: boolean; returns: OrderReturnRow[] }
  | Extract<Awaited<ReturnType<typeof prepareOrderReturn>>, { ok: false }>;

/** What the S33-03 service will do with the framework: prepare, one grant per valued line, record. */
async function returnIn(tx: Tx, w: BalanceWorld, r: ReturnRequest): Promise<Outcome> {
  const result = await prepare(tx, w, r);
  if (!result.ok || result.replayed) return result;
  const { prepared } = result;
  const grantIds = new Map<number, string>();
  for (const line of prepared.lines) {
    if (line.valueVnd === 0) continue;
    const grant = await postGrant(tx, {
      kept: prepared.kept,
      branchId: prepared.branchId,
      amountVnd: line.valueVnd,
      source: line.grantSource,
      reason: prepared.reason,
      expiresOn: null,
      orderItemId: null,
      actorUserId: prepared.actorUserId,
    });
    if (!grant.ok) throw new Error(`grant refused: ${grant.code}`);
    grantIds.set(line.lineNo, grant.grantId);
  }
  return { ok: true, replayed: false, returns: await recordOrderReturn(tx, prepared, grantIds) };
}
const returnOrder = (w: BalanceWorld, r: ReturnRequest) => inTenant(w, (tx) => returnIn(tx, w, r));

/** A return written straight into the ledger: it holds the order row lock (return_guard) and nothing
 * else, no billing lock and no request lock. */
const ledgerReturn = (tx: Tx, w: BalanceWorld, o: ProductOrder, quantity: number) =>
  tx.execute(sql`INSERT INTO customer_order_returns (id, tenant_id, branch_id, order_item_id, quantity,
      value_vnd, handling, reason, idempotency_key, request_hash, line_no, actor_user_id)
    VALUES (${uuidv7()}, ${w.tenantId}, ${w.branchId}, ${o.itemId}, ${quantity}, 0, 'restock',
      'Raw test return', ${uuidv7()}, 'hash', 1, ${w.userId})`);

const cancelIn = (tx: Tx, w: BalanceWorld, orderId: string) =>
  cancelOrder(tx, w.access, { customerId: w.kept, orderId, reason: 'Customer left' });

const reverseIn = (tx: Tx, w: BalanceWorld, paymentId: string) =>
  reversePayment(tx, w.access, { customerId: w.kept, paymentId, reason: 'Entered twice' });
const reverse = (w: BalanceWorld, paymentId: string) =>
  inTenant(w, (tx) => reverseIn(tx, w, paymentId));
const reversalsOf = (w: BalanceWorld, paymentId: string) =>
  rows(
    w,
    sql`SELECT id FROM customer_payments
      WHERE kind = 'reversal' AND reverses_payment_id = ${paymentId}::uuid`,
  );

const returnedOf = async (w: BalanceWorld, orderId: string) => {
  const [row] = await rows<{ lines: number; quantity: number; status: string }>(
    w,
    sql`SELECT o.status, count(r.id)::int AS lines, coalesce(sum(r.quantity), 0)::int AS quantity
      FROM customer_orders o
      JOIN customer_order_items i ON i.tenant_id = o.tenant_id AND i.order_id = o.id
      LEFT JOIN customer_order_returns r ON r.tenant_id = i.tenant_id AND r.order_item_id = i.id
      WHERE o.id = ${orderId}::uuid GROUP BY o.status`,
  );
  return row!;
};

/**
 * Makes two transactions really overlap: `first` runs and stays open, `second` starts and must be
 * seen waiting on a lock `first` holds; only then does `first` commit.
 */
async function overlap<A, B>(
  w: BalanceWorld,
  first: (tx: Tx) => Promise<A>,
  second: (tx: Tx) => Promise<B>,
): Promise<[A, B]> {
  let release!: () => void;
  let ready!: (pid: number) => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const held = new Promise<number>((resolve) => (ready = resolve));
  const holder = inTenant(w, async (tx) => {
    const result = await first(tx);
    const pid = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
    ready(pid.rows[0]!.pid);
    await released;
    return result;
  });
  const pid = await Promise.race([
    held,
    holder.then((): never => {
      throw new Error('the first transaction ended before it was held');
    }),
  ]);
  const waiter = inTenant(w, second);
  const settled = Promise.allSettled([holder, waiter]);
  try {
    await vi.waitFor(
      async () => {
        const [row] = await rows<{ n: number }>(
          w,
          sql`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE usename = current_user AND wait_event_type = 'Lock'
              AND ${pid}::int = ANY(pg_blocking_pids(pid))`,
        );
        expect(row!.n).toBeGreaterThan(0);
      },
      { timeout: 5000, interval: 20 },
    );
  } finally {
    release();
    await settled;
  }
  return [await holder, await waiter];
}

async function expect404(run: Promise<unknown>) {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppException);
  expect((error as AppException).getStatus()).toBe(404);
}

describe('order return: one request', () => {
  it('records the lines with their grant, and the next prepare counts them', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w);
    const key = uuidv7();
    const result = await returnOrder(w, {
      orderId: o.orderId.toUpperCase(),
      key,
      reason: '  Wrong size ',
      lines: [lineOf(o, 1), lineOf(o, 1, { valueVnd: 0, handling: 'discard' })],
    });
    if (!result.ok) throw new Error(`refused: ${result.code}`);
    expect(result.replayed).toBe(false);
    const stored = await rows(
      w,
      sql`SELECT id::text AS id, line_no AS "lineNo", order_item_id::text AS "orderItemId", quantity,
          value_vnd::int AS "valueVnd", handling, grant_id::text AS "grantId",
          branch_id::text AS branch, actor_user_id::text AS actor, reason, idempotency_key AS key
        FROM customer_order_returns ORDER BY line_no`,
    );
    const common = { branch: w.branchId, actor: w.userId, reason: 'Wrong size', key };
    expect(stored).toEqual(result.returns.map((row) => ({ ...row, ...common })));
    expect(result.returns).toMatchObject([
      { lineNo: 1, orderItemId: o.itemId, quantity: 1, valueVnd: VALUE, handling: 'restock' },
      { lineNo: 2, quantity: 1, valueVnd: 0, handling: 'discard', grantId: null },
    ]);
    expect(result.returns[0]!.grantId).not.toBeNull();

    const next = await inTenant(w, (tx) =>
      prepare(tx, w, { orderId: o.orderId, lines: [lineOf(o, 1)] }),
    );
    expect(next).toMatchObject({
      ok: true,
      replayed: false,
      prepared: {
        kept: w.kept,
        orderId: o.orderId,
        branchId: w.branchId,
        lines: [
          { returnedBefore: 2, boughtQuantity: 3, costTotalVnd: 90_000, productId: o.productId },
        ],
      },
    });
    expect(await returnOrder(w, { orderId: o.orderId, lines: [lineOf(o, 2)] })).toEqual({
      ok: false,
      code: 'RETURN_QUANTITY_EXCEEDED',
    });
    expect(await returnedOf(w, o.orderId)).toMatchObject({ lines: 2, quantity: 2 });
  });

  it('returns a single service without a handling', async () => {
    const w = await balanceWorld();
    const orderId = await makeOrder(w, 1_000_000);
    const orderItemId = await firstItemId(w, orderId);
    const lines = [{ orderItemId, quantity: 1, valueVnd: VALUE, handling: null }];
    expect(await returnOrder(w, { orderId, lines })).toMatchObject({
      ok: true,
      replayed: false,
      returns: [{ orderItemId, handling: null }],
    });
  });

  it('replays the same key and refuses the key for another request', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w);
    const other = await productOrder(w);
    const key = uuidv7();
    const request = {
      orderId: o.orderId,
      key,
      lines: [lineOf(o, 1), lineOf(o, 1, { handling: 'discard' })],
    };
    const first = await returnOrder(w, request);
    if (!first.ok) throw new Error(`refused: ${first.code}`);
    expect(await returnOrder(w, request)).toEqual({ ...first, replayed: true });
    const reused = { ok: false, code: 'IDEMPOTENCY_KEY_REUSED' };
    expect(await returnOrder(w, { ...request, lines: [lineOf(o, 1)] })).toEqual(reused);
    expect(await returnOrder(w, { ...request, reason: 'Broken' })).toEqual(reused);
    expect(
      await returnOrder(w, { orderId: other.orderId, key, lines: [lineOf(other, 1)] }),
    ).toEqual(reused);
    expect(await returnedOf(w, o.orderId)).toMatchObject({ lines: 2, quantity: 2 });
    expect(await returnedOf(w, other.orderId)).toMatchObject({ lines: 0 });
  });

  it('refuses a cancelled order but still replays a return recorded before', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w);
    const request = { orderId: o.orderId, key: uuidv7(), lines: [lineOf(o, 1)] };
    const first = await returnOrder(w, request);
    if (!first.ok) throw new Error(`refused: ${first.code}`);
    // Not reachable through cancelOrder (Q-106): a raw write stands in for damaged data.
    await inTenant(w, (tx) =>
      tx.execute(sql`UPDATE customer_orders SET status = 'cancelled', cancel_reason = 'raw',
        version = version + 1, updated_at = now() WHERE id = ${o.orderId}::uuid`),
    );
    expect(await returnOrder(w, request)).toEqual({ ...first, replayed: true });
    expect(await returnOrder(w, { ...request, key: uuidv7() })).toEqual({
      ok: false,
      code: 'ORDER_NOT_EDITABLE',
    });
  });

  it('returns an order of a merged profile with the grant on the kept one', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w, { customerId: w.merged });
    await mergeIntoKept(w);
    const result = await returnOrder(w, { orderId: o.orderId, lines: [lineOf(o, 2)] });
    if (!result.ok) throw new Error(`refused: ${result.code}`);
    expect(
      await rows(
        w,
        sql`SELECT customer_id::text AS customer, grant_source AS source FROM customer_payments
          WHERE id = ${result.returns[0]!.grantId}::uuid`,
      ),
    ).toEqual([{ customer: w.kept, source: 'product_return' }]);
  });
});

describe('order return: scope', () => {
  it('gives 404 for another tenant, another customer and a malformed order id', async () => {
    const [w, foreign] = [await balanceWorld(), await balanceWorld()];
    const o = await productOrder(w);
    const ofMerged = await productOrder(w, { customerId: w.merged });
    const ofForeign = await productOrder(foreign);
    const lines = [lineOf(o, 1)];
    await expect404(returnOrder(w, { customerId: foreign.kept, orderId: o.orderId, lines }));
    await expect404(returnOrder(w, { orderId: ofForeign.orderId, lines: [lineOf(ofForeign, 1)] }));
    await expect404(returnOrder(w, { orderId: ofMerged.orderId, lines: [lineOf(ofMerged, 1)] }));
    await expect404(returnOrder(w, { orderId: 'not-a-uuid', lines }));
    expect(await returnedOf(w, o.orderId)).toMatchObject({ lines: 0 });
    expect(await returnedOf(w, ofMerged.orderId)).toMatchObject({ lines: 0 });
  });

  it('gives 404 for an order of a branch outside the write scope', async () => {
    const w = await balanceWorld();
    const otherBranch = uuidv7();
    await inTenant(w, async (tx) => {
      await tx
        .insert(schema.branches)
        .values({ id: otherBranch, tenantId: w.tenantId, name: otherBranch });
      await tx
        .insert(schema.branchServices)
        .values({ tenantId: w.tenantId, branchId: otherBranch, serviceId: w.serviceId });
      // A cancelled appointment makes the customer a member of the other branch.
      await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
          starts_at, ends_at, blocked_until, status, source, created_by)
        VALUES (${uuidv7()}, ${w.tenantId}, ${w.kept}, ${otherBranch}, ${w.serviceId},
          now() + interval '1 day', now() + interval '1 day 30 minutes',
          now() + interval '1 day 30 minutes', 'cancelled', 'staff', ${w.userId})`);
    });
    const scope = { assigned: false, own: false };
    const access = billingWriteAccessOf(
      {
        isOwner: false,
        permissions: {
          'customer.view': verifiedScope({ ...scope, all: true, branchIds: [] }),
          'customer.order': verifiedScope({ ...scope, all: false, branchIds: [otherBranch] }),
        },
      },
      w.userId,
      'customer.order',
    );
    const here = await productOrder(w);
    const there = await productOrder(w, { branchId: otherBranch });
    await expect404(returnOrder(w, { access, orderId: here.orderId, lines: [lineOf(here, 1)] }));
    expect(
      await returnOrder(w, { access, orderId: there.orderId, lines: [lineOf(there, 1)] }),
    ).toMatchObject({ ok: true, replayed: false });
  });
});

describe('order return: caller bugs', () => {
  it('throws RangeError for a bad reason, key or line', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w);
    const request = { orderId: o.orderId, lines: [lineOf(o, 1)] };
    const bad: Partial<ReturnRequest>[] = [
      { reason: '   ' },
      { key: 'has space' },
      { key: '' },
      { lines: [] },
      { lines: [lineOf(o, 0)] },
    ];
    for (const patch of bad)
      await expect(returnOrder(w, { ...request, ...patch })).rejects.toThrow(RangeError);
  });

  it('throws RangeError when the grants do not match the lines, and writes nothing', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w);
    const record = (valueVnd: number, grantIds: Map<number, string>) =>
      inTenant(w, async (tx) => {
        const result = await prepare(tx, w, {
          orderId: o.orderId,
          lines: [lineOf(o, 1, { valueVnd })],
        });
        if (!result.ok || result.replayed) throw new Error('expected a prepared return');
        return recordOrderReturn(tx, result.prepared, grantIds);
      });
    await expect(record(VALUE, new Map())).rejects.toThrow(RangeError);
    await expect(record(0, new Map([[1, uuidv7()]]))).rejects.toThrow(RangeError);
    await expect(record(0, new Map([[2, uuidv7()]]))).rejects.toThrow(RangeError);
    expect(await returnedOf(w, o.orderId)).toMatchObject({ lines: 0 });
  });
});

describe('order return: overlapping transactions', () => {
  it('lets one of two returns of 2 out of 3 through', async () => {
    const w = await balanceWorld();
    const productId = await seedProduct(w.tenantId, w.userId);
    for (let round = 0; round < ROUNDS; round += 1) {
      const o = await productOrder(w, { productId });
      const request = { orderId: o.orderId, lines: [lineOf(o, 2)] };
      const [first, second] = await overlap(
        w,
        (tx) => returnIn(tx, w, request),
        (tx) => returnIn(tx, w, request),
      );
      expect(first).toMatchObject({ ok: true, replayed: false });
      expect(second).toEqual({ ok: false, code: 'RETURN_QUANTITY_EXCEEDED' });
      expect(await returnedOf(w, o.orderId)).toMatchObject({ lines: 1, quantity: 2 });
    }
  });

  // The billing lock alone orders two calls of the framework. Here the first writer holds only the
  // order row lock, so without FOR UPDATE prepare would read "nothing returned yet", plan the return
  // and fail late in the DB guard (23514) instead of refusing.
  it('waits for the order row lock before it counts what was returned', async () => {
    const w = await balanceWorld();
    const productId = await seedProduct(w.tenantId, w.userId);
    for (let round = 0; round < ROUNDS; round += 1) {
      const o = await productOrder(w, { productId });
      const [, second] = await overlap(
        w,
        (tx) => ledgerReturn(tx, w, o, 2),
        (tx) => returnIn(tx, w, { orderId: o.orderId, lines: [lineOf(o, 2)] }),
      );
      expect(second).toEqual({ ok: false, code: 'RETURN_QUANTITY_EXCEEDED' });
      expect(await returnedOf(w, o.orderId)).toMatchObject({ lines: 1, quantity: 2 });
    }
  });

  it('writes once and replays once for the same key', async () => {
    const w = await balanceWorld();
    const productId = await seedProduct(w.tenantId, w.userId);
    for (let round = 0; round < ROUNDS; round += 1) {
      const o = await productOrder(w, { productId });
      const request = { orderId: o.orderId, key: uuidv7(), lines: [lineOf(o, 2)] };
      const [first, second] = await overlap(
        w,
        (tx) => returnIn(tx, w, request),
        (tx) => returnIn(tx, w, request),
      );
      expect(first).toMatchObject({ ok: true, replayed: false });
      expect(second).toEqual({ ...first, replayed: true });
      expect(await returnedOf(w, o.orderId)).toMatchObject({ lines: 1, quantity: 2 });
    }
  });
});

describe('cancelOrder and returns (Q-106)', () => {
  it('refuses to cancel an order with a returned line', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w);
    expect((await returnOrder(w, { orderId: o.orderId, lines: [lineOf(o, 1)] })).ok).toBe(true);
    expect(await inTenant(w, (tx) => cancelIn(tx, w, o.orderId))).toEqual({
      ok: false,
      code: 'ORDER_NOT_EDITABLE',
    });
    expect(await returnedOf(w, o.orderId)).toMatchObject({ status: 'active', lines: 1 });
    // Another order of the same customer is not affected.
    const other = await productOrder(w);
    expect(await inTenant(w, (tx) => cancelIn(tx, w, other.orderId))).toMatchObject({ ok: true });
  });

  it('never leaves an order both cancelled and returned, whichever comes first', async () => {
    const w = await balanceWorld();
    const productId = await seedProduct(w.tenantId, w.userId);
    const refused = { ok: false, code: 'ORDER_NOT_EDITABLE' };
    for (let round = 0; round < ROUNDS; round += 1) {
      const o = await productOrder(w, { productId });
      const request = { orderId: o.orderId, lines: [lineOf(o, 1)] };
      if (round % 2 === 0) {
        // The raw return holds only the order row lock: cancelOrder must wait for it, then look.
        const [, cancelled] = await overlap(
          w,
          (tx) => ledgerReturn(tx, w, o, 1),
          (tx) => cancelIn(tx, w, o.orderId),
        );
        expect(cancelled).toEqual(refused);
        expect(await returnedOf(w, o.orderId)).toMatchObject({ status: 'active', lines: 1 });
      } else {
        const [cancelled, returned] = await overlap(
          w,
          (tx) => cancelIn(tx, w, o.orderId),
          (tx) => returnIn(tx, w, request),
        );
        expect(cancelled).toMatchObject({ ok: true });
        expect(returned).toEqual(refused);
        expect(await returnedOf(w, o.orderId)).toMatchObject({ status: 'cancelled', lines: 0 });
      }
    }
  });

  it('races freely without a deadlock and with exactly one winner', async () => {
    const w = await balanceWorld();
    const productId = await seedProduct(w.tenantId, w.userId);
    for (let round = 0; round < ROUNDS; round += 1) {
      const o = await productOrder(w, { productId });
      // A deadlock (40P01) or a late guard error (23514) rejects and fails the test.
      const outcomes = await Promise.all([
        returnOrder(w, { orderId: o.orderId, lines: [lineOf(o, 1)] }),
        inTenant(w, (tx) => cancelIn(tx, w, o.orderId)),
      ]);
      expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
      const state = await returnedOf(w, o.orderId);
      expect(state.status === 'cancelled' ? state.lines === 0 : state.lines === 1).toBe(true);
    }
  });
});

describe('reversePayment and returns (S33-03b)', () => {
  const refused = { ok: false, code: 'PAYMENT_NOT_REVERSIBLE' };

  it('keeps the money of an order with a returned line, and only that money', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w);
    const other = await productOrder(w);
    const ofReturned = await cash(w, o.orderId, 750_000);
    const ofOther = await cash(w, other.orderId, 750_000);
    const general = await cash(w, null, 100_000);
    expect((await returnOrder(w, { orderId: o.orderId, lines: [lineOf(o, 1)] })).ok).toBe(true);

    expect(await reverse(w, ofReturned)).toEqual(refused);
    expect(await reversalsOf(w, ofReturned)).toEqual([]);
    expect(await reverse(w, ofOther)).toMatchObject({ ok: true, orderId: other.orderId });
    expect(await reverse(w, general)).toMatchObject({ ok: true, orderId: null });
  });

  it('waits for an open return, then refuses', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w);
    const paymentId = await cash(w, o.orderId, 750_000);
    const [returned, reversed] = await overlap(
      w,
      (tx) => returnIn(tx, w, { orderId: o.orderId, lines: [lineOf(o, 1)] }),
      (tx) => reverseIn(tx, w, paymentId),
    );
    expect(returned).toMatchObject({ ok: true, replayed: false });
    expect(reversed).toEqual(refused);
    expect(await reversalsOf(w, paymentId)).toEqual([]);
  });

  it('still answers PAYMENT_ALREADY_REVERSED for a payment reversed before the return', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w);
    const paymentId = await cash(w, o.orderId, 750_000);
    expect(await reverse(w, paymentId)).toMatchObject({ ok: true });
    expect((await returnOrder(w, { orderId: o.orderId, lines: [lineOf(o, 1)] })).ok).toBe(true);
    expect(await reverse(w, paymentId)).toEqual({ ok: false, code: 'PAYMENT_ALREADY_REVERSED' });
    expect(await reversalsOf(w, paymentId)).toHaveLength(1);
  });

  // Q-107: either payment may go while the other one still pays the order in full, never both.
  it('lets the second of two reversals see the first, and refuses it', async () => {
    const w = await balanceWorld();
    const productId = await seedProduct(w.tenantId, w.userId);
    for (let round = 0; round < ROUNDS; round += 1) {
      const o = await productOrder(w, { productId });
      const [a, b] = [await cash(w, o.orderId, 750_000), await cash(w, o.orderId, 750_000)];
      expect((await returnOrder(w, { orderId: o.orderId, lines: [lineOf(o, 1)] })).ok).toBe(true);
      const [first, second] = await overlap(
        w,
        (tx) => reverseIn(tx, w, a),
        (tx) => reverseIn(tx, w, b),
      );
      expect(first).toMatchObject({ ok: true, orderId: o.orderId });
      expect(second).toEqual(refused);
      expect(await reversalsOf(w, b)).toEqual([]);
    }
  });

  it('races two reversals freely with exactly one winner', async () => {
    const w = await balanceWorld();
    const productId = await seedProduct(w.tenantId, w.userId);
    for (let round = 0; round < ROUNDS; round += 1) {
      const o = await productOrder(w, { productId });
      const [a, b] = [await cash(w, o.orderId, 750_000), await cash(w, o.orderId, 750_000)];
      expect((await returnOrder(w, { orderId: o.orderId, lines: [lineOf(o, 1)] })).ok).toBe(true);
      const outcomes = await Promise.all([reverse(w, a), reverse(w, b)]);
      expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
      expect(outcomes.find((outcome) => !outcome.ok)).toEqual(refused);
    }
  });

  it('reverses cash collected by mistake on an order that granted balance already paid', async () => {
    const w = await balanceWorld();
    const o = await productOrder(w);
    await inTenant(w, async (tx) => {
      const grant = await postGrant(tx, {
        kept: w.kept,
        branchId: w.branchId,
        amountVnd: 750_000,
        source: 'adjustment',
        reason: 'Fixture',
        expiresOn: null,
        orderItemId: null,
        actorUserId: w.userId,
      });
      expect(grant).toMatchObject({ ok: true });
    });
    const applied = await inTenant(w, (tx) =>
      applyCredit(tx, w.access, {
        customerId: w.kept,
        orderId: o.orderId,
        branchId: w.branchId,
        amountVnd: 750_000,
      }),
    );
    expect(applied).toMatchObject({ ok: true });
    const paymentId = await cash(w, o.orderId, 750_000);
    expect((await returnOrder(w, { orderId: o.orderId, lines: [lineOf(o, 1)] })).ok).toBe(true);
    expect(await reverse(w, paymentId)).toMatchObject({ ok: true, amountVnd: 750_000 });
  });
});
