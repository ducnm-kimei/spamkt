// S32-02b: the customer balance ledger repository against real spa_app/RLS (migration 0130). The
// pure formulas have their own test in packages/shared; here the SQL state read, the single-statement
// writes, the billing lock and tenant isolation are checked. Raw inserts simulate time passing.
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { cancelOrder } from '../../src/modules/customer/billing/customer-billing.repository.js';
import {
  closeGrant,
  findGrant,
  postGrant,
  readBalanceState,
  readCancelRelease,
  spendBalance,
} from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import { closeDatabase } from '../../src/platform/db/index.js';
import {
  type BalanceWorld,
  balanceWorld,
  cash,
  firstItemId,
  inTenant,
  makeOrder,
  makeVoucherOrder,
  mergeIntoKept,
  rawCredit,
  rawGrant,
  rows,
  rowsIn,
  todayPlus,
} from './customer-balance-fixture.js';

afterAll(closeDatabase);

const M = 1_000_000;

const state = (w: BalanceWorld, kept = w.kept) => inTenant(w, (tx) => readBalanceState(tx, kept));
const summary = async (w: BalanceWorld) => shared.balanceSummary(await state(w));

const spend = (
  w: BalanceWorld,
  orderId: string,
  amountVnd: number,
  orderCustomerId = w.kept,
  kept = w.kept,
) =>
  inTenant(w, (tx) =>
    spendBalance(tx, {
      kept,
      orderId,
      orderCustomerId,
      branchId: w.branchId,
      amountVnd,
      actorUserId: w.userId,
    }),
  );

async function spendOk(w: BalanceWorld, orderId: string, amountVnd: number) {
  const result = await spend(w, orderId, amountVnd);
  if (!result.ok) throw new Error(`spend refused: ${result.code}`);
  return result.rows;
}

const grant = (
  w: BalanceWorld,
  patch: Partial<Parameters<typeof postGrant>[1]> & { amountVnd: number },
) =>
  inTenant(w, (tx) =>
    postGrant(tx, {
      kept: w.kept,
      branchId: w.branchId,
      source: 'adjustment',
      reason: 'test grant',
      expiresOn: null,
      orderItemId: null,
      actorUserId: w.userId,
      ...patch,
    }),
  );

async function grantOk(
  w: BalanceWorld,
  patch: Partial<Parameters<typeof postGrant>[1]> & { amountVnd: number },
) {
  const result = await grant(w, patch);
  if (!result.ok) throw new Error(`grant refused: ${result.code}`);
  return result;
}

const close = (
  w: BalanceWorld,
  grantId: string,
  reason: shared.GrantCloseReason,
  actorUserId: string | null = reason === 'voided' ? w.userId : null,
  kept?: string,
) =>
  inTenant(w, (tx) =>
    closeGrant(tx, { grantId, reason, actorUserId, ...(kept === undefined ? {} : { kept }) }),
  );

const count = async (w: BalanceWorld, where: string) => {
  const [row] = await rows<{ n: number }>(
    w,
    sql`SELECT count(*)::int AS n FROM customer_payments WHERE ${sql.raw(where)}`,
  );
  return row!.n;
};

const remainingOf = (s: shared.BalanceSummary, id: string) =>
  s.grants.find((g) => g.id === id)!.remainingVnd;

describe('readBalanceState', () => {
  it('gives the cash-only credit when there are no grants', async () => {
    const w = await balanceWorld();
    await cash(w, null, 5 * M);
    const order = await makeOrder(w, 3 * M);
    await cash(w, order, 1 * M);
    const lines = await spendOk(w, order, 2 * M);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ grantId: null, amountVnd: 2 * M });
    // cash 6M collected, the order (3M) is covered by 1M cash + 2M cash credit: 3M is left.
    const s = await state(w);
    expect(s.cashNetVnd).toBe(6 * M);
    expect(shared.cashCreditVnd(s)).toBe(3 * M);
    expect(shared.balanceAvailableVnd(s)).toBe(3 * M);
    expect(s.grants).toEqual([]);
    expect(s.grantSpends).toEqual([]);
  });

  it('flags an order with a voucher line and no other', async () => {
    const w = await balanceWorld();
    const voucher = await makeVoucherOrder(w, 3 * M, { lines: 2 });
    const service = await makeOrder(w, 1 * M);
    const flags = new Map((await state(w)).orders.map((o) => [o.id, o.hasVoucher]));
    expect(flags.get(voucher)).toBe(true);
    expect(flags.get(service)).toBe(false);
  });

  it('reads today in Vietnam time and createdAt as fixed-width UTC text', async () => {
    const w = await balanceWorld();
    const id = await rawGrant(w, { expiresOn: null, amountVnd: M });
    const s = await state(w);
    expect(s.today).toBe(await todayPlus(w, 0));
    expect(s.grants).toHaveLength(1);
    expect(s.grants[0]).toMatchObject({ id, amountVnd: M, expiresOn: null, closed: false });
    expect(s.grants[0]!.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  });
});

describe('spendBalance', () => {
  it('spends grants in V3 order: earliest expiry, then oldest, never-expiring last', async () => {
    const w = await balanceWorld();
    const soon = await todayPlus(w, 3);
    const a = (await grantOk(w, { amountVnd: 10 * M })).grantId;
    const b = (await grantOk(w, { amountVnd: 5 * M, expiresOn: soon })).grantId;
    const c = (await grantOk(w, { amountVnd: 4 * M, expiresOn: soon })).grantId;
    const order = await makeOrder(w, 12 * M);
    const lines = await spendOk(w, order, 12 * M);
    expect(lines.map((l) => [l.grantId, l.amountVnd])).toEqual([
      [b, 5 * M],
      [c, 4 * M],
      [a, 3 * M],
    ]);
    const s = await summary(w);
    expect([remainingOf(s, b), remainingOf(s, c), remainingOf(s, a)]).toEqual([0, 0, 7 * M]);
    expect(s.grantAppliedVnd).toBe(12 * M);
  });

  it('splits across a grant and cash credit in one statement', async () => {
    const w = await balanceWorld();
    const g = (await grantOk(w, { amountVnd: 4 * M })).grantId;
    await cash(w, null, 8 * M);
    const order = await makeOrder(w, 10 * M);
    const lines = await spendOk(w, order, 10 * M);
    expect(lines.map((l) => [l.grantId, l.amountVnd])).toEqual([
      [g, 4 * M],
      [null, 6 * M],
    ]);
    expect(lines.every((l) => l.amountVnd > 0)).toBe(true);
    const stored = await rows<{ id: string; grantId: string | null; amount: string }>(
      w,
      sql`SELECT id::text AS id, grant_id::text AS "grantId", amount_vnd::text AS amount
        FROM customer_payments WHERE order_id = ${order}::uuid AND kind = 'credit'`,
    );
    expect(stored).toHaveLength(2);
    expect(stored.map((r) => r.id).sort()).toEqual(lines.map((l) => l.id).sort());
    expect(stored.find((r) => r.grantId === null)!.amount).toBe(String(6 * M));
    const s = await summary(w);
    expect(s.availableVnd).toBe(2 * M);
  });

  it('refuses with the right code and writes nothing', async () => {
    const w = await balanceWorld();
    await cash(w, null, 3 * M);
    const small = await makeOrder(w, 1 * M);
    const big = await makeOrder(w, 5 * M);
    expect(await spend(w, small, 2 * M)).toEqual({ ok: false, code: 'CREDIT_EXCEEDS_REMAINING' });
    expect(await spend(w, big, 4 * M)).toEqual({ ok: false, code: 'CREDIT_INSUFFICIENT' });
    expect(await spend(w, uuidv7(), M)).toEqual({ ok: false, code: 'ORDER_NOT_EDITABLE' });
    await inTenant(w, (tx) =>
      cancelOrder(tx, w.access, { customerId: w.kept, orderId: big, reason: 'cancelled for test' }),
    );
    expect(await spend(w, big, M)).toEqual({ ok: false, code: 'ORDER_NOT_EDITABLE' });
    expect(await count(w, `kind = 'credit'`)).toBe(0);
  });

  it('treats the last day as spendable and the day after as expired', async () => {
    const w = await balanceWorld();
    const today = await todayPlus(w, 0);
    const yesterday = await todayPlus(w, -1);
    const open = await rawGrant(w, { expiresOn: today, amountVnd: 5 * M });
    await rawGrant(w, { expiresOn: yesterday, amountVnd: 7 * M });
    const s = await summary(w);
    expect(s.grantCreditVnd).toBe(5 * M);
    const order = await makeOrder(w, 6 * M);
    expect(await spend(w, order, 6 * M)).toEqual({ ok: false, code: 'CREDIT_INSUFFICIENT' });
    const lines = await spendOk(w, order, 5 * M);
    expect(lines.map((l) => [l.grantId, l.amountVnd])).toEqual([[open, 5 * M]]);
  });

  it('keeps the order customer on the credit row after a merge', async () => {
    const w = await balanceWorld();
    const order = await makeOrder(w, 5 * M, w.merged);
    const g = await rawGrant(w, { expiresOn: null, amountVnd: 5 * M, customerId: w.merged });
    await mergeIntoKept(w);
    const s = await state(w);
    expect(s.grants.map((x) => x.id)).toEqual([g]);
    expect(s.orders.map((o) => o.id)).toEqual([order]);
    const result = await spend(w, order, 2 * M, w.merged);
    expect(result.ok).toBe(true);
    const [credit] = await rows<{ customerId: string }>(
      w,
      sql`SELECT customer_id::text AS "customerId" FROM customer_payments
        WHERE order_id = ${order}::uuid AND kind = 'credit'`,
    );
    expect(credit!.customerId).toBe(w.merged);
    // The grant belongs to the merged profile; closing it finds the kept customer on its own.
    expect(await close(w, g, 'voided')).toEqual({ ok: false, code: 'GRANT_IN_USE' });
    expect((await summary(w)).grantCreditVnd).toBe(3 * M);
  });
});

describe('postGrant', () => {
  it('creates a grant row on the kept customer with no order', async () => {
    const w = await balanceWorld();
    const result = await grantOk(w, { amountVnd: 2 * M, reason: '  welcome  ' });
    expect(result.created).toBe(true);
    const [row] = await rows<Record<string, string | null>>(
      w,
      sql`SELECT customer_id::text AS customer, order_id::text AS "order", method, kind,
          grant_source AS source, reason, amount_vnd::text AS amount, actor_user_id::text AS actor
        FROM customer_payments WHERE id = ${result.grantId}::uuid`,
    );
    expect(row).toEqual({
      customer: w.kept,
      order: null,
      method: 'grant',
      kind: 'grant',
      source: 'adjustment',
      reason: 'welcome',
      amount: String(2 * M),
      actor: w.userId,
    });
    expect((await summary(w)).availableVnd).toBe(2 * M);
  });

  it('is idempotent on the order item of a voucher grant', async () => {
    const w = await balanceWorld();
    const order = await makeVoucherOrder(w, 3 * M);
    const item = await firstItemId(w, order);
    const first = await grantOk(w, { amountVnd: M, source: 'voucher', orderItemId: item });
    const second = await grantOk(w, { amountVnd: M, source: 'voucher', orderItemId: item });
    expect(first.created).toBe(true);
    expect(second).toEqual({ ok: true, grantId: first.grantId, created: false });
    expect(await count(w, `kind = 'grant'`)).toBe(1);
  });

  it('does not reveal a grant of an unrelated customer on an item conflict', async () => {
    const w = await balanceWorld();
    const order = await makeVoucherOrder(w, 3 * M);
    const item = await firstItemId(w, order);
    const first = await grantOk(w, { amountVnd: M, source: 'voucher', orderItemId: item });
    const foreign = await grant(w, {
      kept: w.merged,
      amountVnd: M,
      source: 'voucher',
      orderItemId: item,
    });
    expect(foreign).toEqual({ ok: false, code: 'GRANT_NOT_FOUND' });
    expect(JSON.stringify(foreign)).not.toContain(first.grantId);
    expect(await count(w, `kind = 'grant'`)).toBe(1);
    const [row] = await rows<{ customer: string; amount: string }>(
      w,
      sql`SELECT customer_id::text AS customer, amount_vnd::text AS amount
        FROM customer_payments WHERE id = ${first.grantId}::uuid`,
    );
    expect(row).toEqual({ customer: w.kept, amount: String(M) });
    // Once merged, the same lineage is idempotent from either profile.
    await mergeIntoKept(w);
    const again = await grantOk(w, { amountVnd: M, source: 'voucher', orderItemId: item });
    expect(again).toEqual({ ok: true, grantId: first.grantId, created: false });
  });

  it('refuses a voucher grant on a line that is not a voucher: nothing written', async () => {
    const w = await balanceWorld();
    const serviceLine = await firstItemId(w, await makeOrder(w, 3 * M));
    for (const orderItemId of [serviceLine, uuidv7()]) {
      expect(await grant(w, { amountVnd: M, source: 'voucher', orderItemId })).toEqual({
        ok: false,
        code: 'GRANT_ITEM_NOT_VOUCHER',
      });
    }
    expect(await count(w, `kind = 'grant'`)).toBe(0);
  });

  it('refuses a past last day, allows today, and rejects bad input', async () => {
    const w = await balanceWorld();
    const yesterday = await todayPlus(w, -1);
    const today = await todayPlus(w, 0);
    expect(await grant(w, { amountVnd: M, expiresOn: yesterday })).toEqual({
      ok: false,
      code: 'GRANT_EXPIRY_IN_PAST',
    });
    expect(await count(w, `kind = 'grant'`)).toBe(0);
    expect((await grant(w, { amountVnd: M, expiresOn: today })).ok).toBe(true);
    const item = uuidv7();
    await expect(grant(w, { amountVnd: M, source: 'voucher', orderItemId: null })).rejects.toThrow(
      RangeError,
    );
    await expect(
      grant(w, { amountVnd: M, source: 'adjustment', orderItemId: item }),
    ).rejects.toThrow(RangeError);
    await expect(grant(w, { amountVnd: 0 })).rejects.toThrow(RangeError);
    await expect(grant(w, { amountVnd: M, reason: '   ' })).rejects.toThrow(RangeError);
    await expect(grant(w, { amountVnd: M, expiresOn: '2027-02-30' })).rejects.toThrow(RangeError);
    await expect(grant(w, { amountVnd: M, expiresOn: 'tomorrow' })).rejects.toThrow(RangeError);
    expect(await count(w, `kind = 'grant'`)).toBe(1);
  });
});

describe('closeGrant', () => {
  it('closes what is left of an expired grant with no actor, then reports already', async () => {
    const w = await balanceWorld();
    const g = await rawGrant(w, { expiresOn: await todayPlus(w, -1), amountVnd: 10 * M });
    const order = await makeOrder(w, 5 * M);
    await rawCredit(w, { orderId: order, grantId: g, amountVnd: 3 * M });
    const closed = await close(w, g, 'expired');
    expect(closed).toMatchObject({ ok: true, status: 'closed', amountVnd: 7 * M });
    const [row] = await rows<Record<string, string | null>>(
      w,
      sql`SELECT kind, method, close_reason AS reason, actor_user_id::text AS actor,
          amount_vnd::text AS amount, grant_id::text AS grant, customer_id::text AS customer
        FROM customer_payments WHERE grant_id = ${g}::uuid AND kind = 'grant_close'`,
    );
    expect(row).toEqual({
      kind: 'grant_close',
      method: 'grant',
      reason: 'expired',
      actor: null,
      amount: String(7 * M),
      grant: g,
      customer: w.kept,
    });
    expect(await close(w, g, 'expired')).toEqual({ ok: true, status: 'already' });
    expect(await count(w, `kind = 'grant_close'`)).toBe(1);
    const s = await summary(w);
    expect(s.grantCreditVnd).toBe(0);
    expect(s.availableVnd).toBe(0);
  });

  it('writes nothing for a fully spent grant', async () => {
    const w = await balanceWorld();
    const g = await rawGrant(w, { expiresOn: await todayPlus(w, -1), amountVnd: 3 * M });
    const order = await makeOrder(w, 5 * M);
    await rawCredit(w, { orderId: order, grantId: g, amountVnd: 3 * M });
    expect(await close(w, g, 'expired')).toEqual({ ok: true, status: 'nothing_left' });
    expect(await count(w, `kind = 'grant_close'`)).toBe(0);
  });

  it('voids an unspent grant in full and needs an actor', async () => {
    const w = await balanceWorld();
    const g = (await grantOk(w, { amountVnd: 2 * M })).grantId;
    await expect(close(w, g, 'voided', null)).rejects.toThrow(RangeError);
    expect(await count(w, `kind = 'grant_close'`)).toBe(0);
    const closed = await inTenant(w, (tx) =>
      closeGrant(tx, {
        grantId: g,
        reason: 'voided',
        actorUserId: w.userId,
        note: 'issued by mistake',
      }),
    );
    expect(closed).toMatchObject({ ok: true, status: 'closed', amountVnd: 2 * M });
    const [row] = await rows<{ actor: string; note: string }>(
      w,
      sql`SELECT actor_user_id::text AS actor, reason AS note FROM customer_payments
        WHERE grant_id = ${g}::uuid AND kind = 'grant_close'`,
    );
    expect(row).toEqual({ actor: w.userId, note: 'issued by mistake' });
    expect((await summary(w)).availableVnd).toBe(0);
  });

  it('refuses to void a spent grant, to expire a live one, and to find an unknown one', async () => {
    const w = await balanceWorld();
    const g = (await grantOk(w, { amountVnd: 5 * M })).grantId;
    const order = await makeOrder(w, M);
    await spendOk(w, order, M);
    expect(await close(w, g, 'voided')).toEqual({ ok: false, code: 'GRANT_IN_USE' });
    expect(await close(w, g, 'expired')).toEqual({ ok: false, code: 'GRANT_NOT_EXPIRED' });
    const future = (await grantOk(w, { amountVnd: M, expiresOn: await todayPlus(w, 5) })).grantId;
    expect(await close(w, future, 'expired')).toEqual({ ok: false, code: 'GRANT_NOT_EXPIRED' });
    expect(await close(w, uuidv7(), 'voided')).toEqual({ ok: false, code: 'GRANT_NOT_FOUND' });
    expect(await close(w, 'not-a-uuid', 'voided')).toEqual({ ok: false, code: 'GRANT_NOT_FOUND' });
    expect(await close(w, g, 'voided', w.userId, uuidv7())).toEqual({
      ok: false,
      code: 'GRANT_NOT_FOUND',
    });
    expect(await count(w, `kind = 'grant_close'`)).toBe(0);
  });
});

describe('findGrant', () => {
  it('finds a grant in the lineage and nothing else', async () => {
    const w = await balanceWorld();
    const g = await rawGrant(w, { expiresOn: null, amountVnd: 2 * M, customerId: w.merged });
    expect(await inTenant(w, (tx) => findGrant(tx, w.kept, g))).toBeUndefined();
    await mergeIntoKept(w);
    expect(await inTenant(w, (tx) => findGrant(tx, w.kept, g))).toEqual({
      id: g,
      customerId: w.merged,
      branchId: w.branchId,
      amountVnd: 2 * M,
      source: 'adjustment',
      expiresOn: null,
    });
    expect(await inTenant(w, (tx) => findGrant(tx, w.kept, uuidv7()))).toBeUndefined();
    expect(await inTenant(w, (tx) => findGrant(tx, w.kept, 'nope'))).toBeUndefined();
  });
});

describe('cancel release', () => {
  it('gives cash credit and open-grant spend back when the order is cancelled', async () => {
    const w = await balanceWorld();
    const g = (await grantOk(w, { amountVnd: 6 * M })).grantId;
    await cash(w, null, 2 * M);
    const order = await makeOrder(w, 8 * M);
    await spendOk(w, order, 8 * M);
    expect(await inTenant(w, (tx) => readCancelRelease(tx, w.kept, order))).toEqual({
      cashCreditReleasedVnd: 2 * M,
      grantReturnedVnd: 6 * M,
      grantLostVnd: 0,
    });
    await inTenant(w, (tx) =>
      cancelOrder(tx, w.access, { customerId: w.kept, orderId: order, reason: 'customer left' }),
    );
    const s = await summary(w);
    expect(remainingOf(s, g)).toBe(6 * M);
    expect(s.cashCreditVnd).toBe(2 * M);
    expect(s.availableVnd).toBe(8 * M);
  });

  it('loses the spend of a grant that expired and was closed', async () => {
    const w = await balanceWorld();
    const g = await rawGrant(w, { expiresOn: await todayPlus(w, -1), amountVnd: 10 * M });
    const order = await makeOrder(w, 5 * M);
    await rawCredit(w, { orderId: order, grantId: g, amountVnd: 3 * M });
    expect(await close(w, g, 'expired')).toMatchObject({ status: 'closed', amountVnd: 7 * M });
    expect(await inTenant(w, (tx) => readCancelRelease(tx, w.kept, order))).toEqual({
      cashCreditReleasedVnd: 0,
      grantReturnedVnd: 0,
      grantLostVnd: 3 * M,
    });
    await inTenant(w, (tx) =>
      cancelOrder(tx, w.access, { customerId: w.kept, orderId: order, reason: 'customer left' }),
    );
    expect((await summary(w)).availableVnd).toBe(0);
  });
});

describe('billing lock', () => {
  it('never lets a spend and a void both win on the same grant', async () => {
    for (let round = 0; round < 10; round += 1) {
      const w = await balanceWorld();
      const g = (await grantOk(w, { amountVnd: 10 * M })).grantId;
      const order = await makeOrder(w, 5 * M);
      const [spent, voided] = await Promise.all([spend(w, order, 3 * M), close(w, g, 'voided')]);
      if (spent.ok) expect(voided).toEqual({ ok: false, code: 'GRANT_IN_USE' });
      else {
        expect(spent).toEqual({ ok: false, code: 'CREDIT_INSUFFICIENT' });
        expect(voided).toMatchObject({ ok: true, status: 'closed', amountVnd: 10 * M });
      }
      const [both] = await rows<{ n: number }>(
        w,
        sql`SELECT count(*)::int AS n FROM customer_payments c
          WHERE c.kind = 'grant_close' AND c.close_reason = 'voided'
            AND EXISTS (SELECT 1 FROM customer_payments s
              WHERE s.kind = 'credit' AND s.grant_id = c.grant_id)`,
      );
      expect(both!.n).toBe(0);
    }
  });
});

// A small seeded generator keeps a failing run reproducible.
function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The balance recomputed straight from raw ledger rows, written independently of the SQL state read. */
async function oracle(w: BalanceWorld) {
  const ledger = await rows<{
    id: string;
    kind: string;
    orderId: string | null;
    grantId: string | null;
    expiresOn: string | null;
    amount: string;
  }>(
    w,
    sql`SELECT id::text AS id, kind, order_id::text AS "orderId", grant_id::text AS "grantId",
        expires_on::text AS "expiresOn", amount_vnd::text AS amount FROM customer_payments`,
  );
  const orders = await rows<{ id: string; status: string; total: string }>(
    w,
    sql`SELECT o.id::text AS id, o.status,
        coalesce((SELECT sum(i.unit_price_vnd * i.quantity) FROM customer_order_items i
          WHERE i.order_id = o.id), 0)::text AS total FROM customer_orders o`,
  );
  const [today] = await rows<{ today: string }>(
    w,
    sql`SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS today`,
  );
  const active = new Set(orders.filter((o) => o.status === 'active').map((o) => o.id));
  const num = (r: { amount: string }) => Number(r.amount);
  let cashNet = 0;
  for (const r of ledger) {
    if (r.kind === 'payment') cashNet += num(r);
    if (r.kind === 'reversal') cashNet -= num(r);
  }
  let allocated = 0;
  for (const o of orders.filter((x) => active.has(x.id))) {
    const mine = ledger.filter((r) => r.orderId === o.id);
    const grantPaid = mine.filter((r) => r.kind === 'credit' && r.grantId !== null);
    const cashPaid = mine.filter((r) => r.kind === 'credit' && r.grantId === null);
    const own =
      mine.filter((r) => r.kind === 'payment').reduce((n, r) => n + num(r), 0) -
      mine.filter((r) => r.kind === 'reversal').reduce((n, r) => n + num(r), 0);
    const due = Math.max(0, Number(o.total) - grantPaid.reduce((n, r) => n + num(r), 0));
    allocated += Math.min(due, Math.max(0, own + cashPaid.reduce((n, r) => n + num(r), 0)));
  }
  const closed = new Set(ledger.filter((r) => r.kind === 'grant_close').map((r) => r.grantId));
  let grantCredit = 0;
  for (const g of ledger.filter((r) => r.kind === 'grant')) {
    if (closed.has(g.id)) continue;
    if (g.expiresOn !== null && g.expiresOn < today!.today) continue;
    const used = ledger
      .filter((r) => r.kind === 'credit' && r.grantId === g.id && active.has(r.orderId!))
      .reduce((n, r) => n + num(r), 0);
    grantCredit += Math.max(0, num(g) - used);
  }
  const cashCredit = Math.max(0, cashNet - allocated);
  return { cashCredit, grantCredit, available: cashCredit + grantCredit };
}

describe('randomized parity with an oracle over raw rows', () => {
  for (const seed of [11, 202, 3003]) {
    it(`seed ${seed}: 25 steps of grant, spend, cash and cancel`, async () => {
      const rand = mulberry32(seed);
      const pick = (n: number) => Math.floor(rand() * n);
      const w = await balanceWorld();
      const live: string[] = [];
      for (let step = 0; step < 25; step += 1) {
        const roll = pick(10);
        if (live.length < 2 || roll === 9) {
          live.push(await makeOrder(w, (1 + pick(10)) * M));
        } else if (roll <= 1) {
          const expiry = pick(2) === 0 ? null : await todayPlus(w, 1 + pick(10));
          await grantOk(w, { amountVnd: (1 + pick(20)) * 100_000, expiresOn: expiry });
        } else if (roll <= 5) {
          const orderId = live[pick(live.length)]!;
          const before = await state(w);
          const target = before.orders.find((o) => o.id === orderId)!;
          const left = shared.orderRemainingVnd(before, target);
          if (left > 0) {
            const amount = 1 + pick(left);
            const result = await spend(w, orderId, amount);
            if (amount <= shared.balanceAvailableVnd(before)) expect(result.ok).toBe(true);
            else expect(result).toEqual({ ok: false, code: 'CREDIT_INSUFFICIENT' });
          }
        } else if (roll <= 7) {
          await cash(w, pick(2) === 0 ? null : live[pick(live.length)]!, (1 + pick(10)) * 100_000);
        } else {
          const orderId = live.splice(pick(live.length), 1)[0]!;
          await inTenant(w, (tx) =>
            cancelOrder(tx, w.access, { customerId: w.kept, orderId, reason: 'random cancel' }),
          );
        }
        const got = shared.balanceSummary(await state(w));
        const want = await oracle(w);
        expect(
          {
            cashCredit: got.cashCreditVnd,
            grantCredit: got.grantCreditVnd,
            available: got.availableVnd,
          },
          `seed ${seed} step ${step}`,
        ).toEqual(want);
      }
    });
  }
});

describe('tenant isolation', () => {
  it("sees nothing of another tenant's customer, order or grant", async () => {
    const a = await balanceWorld();
    const b = await balanceWorld();
    const g = (await grantOk(a, { amountVnd: 5 * M })).grantId;
    const order = await makeOrder(a, 3 * M);
    const before = await state(a);
    expect(before.grants.map((x) => x.id)).toEqual([g]);
    const fromB = await inTenant(b, (tx) => readBalanceState(tx, a.kept));
    expect(fromB).toMatchObject({ cashNetVnd: 0, orders: [], grants: [], grantSpends: [] });
    expect(shared.balanceAvailableVnd(fromB)).toBe(0);
    const spendFromB = await inTenant(b, (tx) =>
      spendBalance(tx, {
        kept: a.kept,
        orderId: order,
        orderCustomerId: a.kept,
        branchId: b.branchId,
        amountVnd: M,
        actorUserId: b.userId,
      }),
    );
    expect(spendFromB).toEqual({ ok: false, code: 'ORDER_NOT_EDITABLE' });
    const closeFromB = await inTenant(b, (tx) =>
      closeGrant(tx, { grantId: g, reason: 'voided', actorUserId: b.userId }),
    );
    expect(closeFromB).toEqual({ ok: false, code: 'GRANT_NOT_FOUND' });
    expect(await inTenant(b, (tx) => findGrant(tx, a.kept, g))).toBeUndefined();
    expect(await state(a)).toEqual(before);
    expect(await rowsIn(b.tenantId, sql`SELECT 1 FROM customer_payments`)).toEqual([]);
  });
});
