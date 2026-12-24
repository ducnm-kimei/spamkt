import { describe, expect, it } from 'vitest';
import {
  allocatedCashVnd,
  balanceAvailableVnd,
  balanceSummary,
  billingBalanceView,
  portalBalanceView,
  cancelRelease,
  cashCreditVnd,
  compareGrantsForSpend,
  grantAppliedVnd,
  grantCreditVnd,
  grantRemainingVnd,
  grantSpentVnd,
  isGrantOpen,
  orderGrantCreditVnd,
  orderRemainingVnd,
  planBalanceSpend,
  planGrantClose,
  planVoucherSettlement,
  reversalStrandsCredit,
  reversalUnderpaysOrder,
  type BalanceGrant,
  type BalanceGrantSpend,
  type BalanceOrder,
  type BalanceState,
  type VoucherSettlementCause,
  type VoucherSettlementPlan,
} from './customer-balance.ts';
import { availableCreditVnd, type LedgerEntry } from './customer-billing.ts';

const TODAY = '2026-12-23';
const M = 1_000_000;
const T0 = '2026-01-01T00:00:00.000Z';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

function grant(id: string, amountVnd: number, extra: Partial<BalanceGrant> = {}): BalanceGrant {
  return {
    id,
    amountVnd,
    expiresOn: null,
    createdAt: T0,
    closed: false,
    closeReason: null,
    ...extra,
  };
}

function order(
  id: string,
  totalVnd: number,
  cashVnd = 0,
  cashCreditVnd = 0,
  hasVoucher = false,
): BalanceOrder {
  return { id, totalVnd, cashVnd, cashCreditVnd, hasVoucher };
}

function state(p: Partial<BalanceState> = {}): BalanceState {
  return { today: TODAY, cashNetVnd: 0, orders: [], grants: [], grantSpends: [], ...p };
}

function spend(orderId: string, grantId: string, amountVnd: number): BalanceGrantSpend {
  return { orderId, grantId, amountVnd };
}

describe('customer balance math (S32-02a)', () => {
  it('empty state is all zero and refuses every spend', () => {
    const s = state();
    expect(cashCreditVnd(s)).toBe(0);
    expect(grantCreditVnd(s)).toBe(0);
    expect(balanceAvailableVnd(s)).toBe(0);
    expect(grantAppliedVnd(s)).toBe(0);
    expect(planBalanceSpend(s, 'nope', 1)).toEqual({ ok: false, code: 'ORDER_NOT_EDITABLE' });
    const s2 = state({ orders: [order('o', 5 * M)] });
    expect(planBalanceSpend(s2, 'o', 1)).toEqual({ ok: false, code: 'CREDIT_INSUFFICIENT' });
    expect(planBalanceSpend(s2, 'o', 5 * M + 1)).toEqual({
      ok: false,
      code: 'CREDIT_EXCEEDS_REMAINING',
    });
    expect(balanceSummary(s)).toEqual({
      cashCreditVnd: 0,
      grantCreditVnd: 0,
      availableVnd: 0,
      grantAppliedVnd: 0,
      grants: [],
    });
  });

  it('voucher example: a 10M grant behind a 7M cash voucher order', () => {
    const s = state({
      cashNetVnd: 7 * M,
      orders: [order('v', 7 * M, 7 * M), order('o', 3 * M)],
      grants: [grant('g', 10 * M)],
    });
    expect(grantCreditVnd(s)).toBe(10 * M);
    expect(cashCreditVnd(s)).toBe(0);
    const plan = planBalanceSpend(s, 'o', 3 * M);
    expect(plan).toEqual({ ok: true, lines: [{ grantId: 'g', amountVnd: 3 * M }] });
    const after = state({ ...s, grantSpends: [spend('o', 'g', 3 * M)] });
    expect(grantCreditVnd(after)).toBe(7 * M);
    expect(orderRemainingVnd(after, after.orders[1]!)).toBe(0);
  });

  it('splits a spend: grant first, then general cash', () => {
    const s = state({
      cashNetVnd: 8 * M,
      orders: [order('o', 10 * M)],
      grants: [grant('g', 4 * M)],
    });
    expect(planBalanceSpend(s, 'o', 10 * M)).toEqual({
      ok: true,
      lines: [
        { grantId: 'g', amountVnd: 4 * M },
        { grantId: null, amountVnd: 6 * M },
      ],
    });
    expect(planBalanceSpend(s, 'o', 12 * M)).toEqual({
      ok: false,
      code: 'CREDIT_EXCEEDS_REMAINING',
    });
    const big = state({ ...s, orders: [order('o', 20 * M)] });
    expect(planBalanceSpend(big, 'o', 13 * M)).toEqual({ ok: false, code: 'CREDIT_INSUFFICIENT' });
  });

  it('spends grants in V3 order: earliest expiry, then oldest, then id, no-expiry last', () => {
    const d5 = addDays(TODAY, 5);
    const s = state({
      orders: [order('o', 100 * M)],
      grants: [
        grant('none', M),
        grant('d5-new', M, { expiresOn: d5, createdAt: '2026-02-01T00:00:00.000Z' }),
        grant('d5-old', M, { expiresOn: d5, createdAt: '2026-01-01T00:00:00.000Z' }),
        grant('d1', M, { expiresOn: addDays(TODAY, 1) }),
        grant('tie-b', M, { expiresOn: d5, createdAt: '2026-03-01T00:00:00.000Z' }),
        grant('tie-a', M, { expiresOn: d5, createdAt: '2026-03-01T00:00:00.000Z' }),
      ],
    });
    const plan = planBalanceSpend(s, 'o', 6 * M);
    expect(plan.ok && plan.lines.map((l) => l.grantId)).toEqual([
      'd1',
      'd5-old',
      'd5-new',
      'tie-a',
      'tie-b',
      'none',
    ]);
    expect(compareGrantsForSpend(s.grants[0]!, s.grants[3]!)).toBeGreaterThan(0);
    const partial = planBalanceSpend(s, 'o', M + 1);
    expect(partial).toEqual({
      ok: true,
      lines: [
        { grantId: 'd1', amountVnd: M },
        { grantId: 'd5-old', amountVnd: 1 },
      ],
    });
  });

  it('expiry is inclusive on the last day and closes spending the day after', () => {
    const last = state({
      orders: [order('o', M)],
      grants: [grant('g', M, { expiresOn: TODAY })],
    });
    expect(isGrantOpen(last.grants[0]!, TODAY)).toBe(true);
    expect(planBalanceSpend(last, 'o', M).ok).toBe(true);
    const gone = state({
      orders: [order('o', M)],
      grants: [grant('g', M, { expiresOn: addDays(TODAY, -1) })],
    });
    expect(isGrantOpen(gone.grants[0]!, TODAY)).toBe(false);
    expect(grantRemainingVnd(gone, gone.grants[0]!)).toBe(0);
    expect(balanceAvailableVnd(gone)).toBe(0);
    expect(planBalanceSpend(gone, 'o', 1)).toEqual({ ok: false, code: 'CREDIT_INSUFFICIENT' });
    const closed = state({ grants: [grant('g', M, { closed: true })] });
    expect(grantCreditVnd(closed)).toBe(0);
    expect(grantSpentVnd(closed, 'g')).toBe(0);
  });

  it('cancel returns cash credit and open-grant spend, loses closed or expired grant spend', () => {
    const base = {
      cashNetVnd: 2 * M,
      orders: [{ ...order('o', 8 * M), cashCreditVnd: 2 * M }],
      grantSpends: [spend('o', 'g', 6 * M)],
    };
    const open = state({ ...base, grants: [grant('g', 10 * M)] });
    expect(cancelRelease(open, 'o')).toEqual({
      cashCreditReleasedVnd: 2 * M,
      grantReturnedVnd: 6 * M,
      grantLostVnd: 0,
    });
    expect(grantCreditVnd(open)).toBe(4 * M);
    expect(grantCreditVnd(state({ ...open, orders: [], grantSpends: [] }))).toBe(10 * M);

    for (const extra of [{ closed: true }, { expiresOn: addDays(TODAY, -1) }]) {
      const dead = state({ ...base, grants: [grant('g', 10 * M, extra)] });
      expect(cancelRelease(dead, 'o')).toEqual({
        cashCreditReleasedVnd: 2 * M,
        grantReturnedVnd: 0,
        grantLostVnd: 6 * M,
      });
      expect(grantCreditVnd(state({ ...dead, orders: [], grantSpends: [] }))).toBe(0);
    }
    expect(cancelRelease(open, 'unknown')).toEqual({
      cashCreditReleasedVnd: 0,
      grantReturnedVnd: 0,
      grantLostVnd: 0,
    });
  });

  it('reversal guard keeps cash that backs an applied credit', () => {
    const linked = state({ cashNetVnd: 10 * M, orders: [order('o', 10 * M, 10 * M)] });
    expect(reversalStrandsCredit(linked, 'o', 10 * M)).toBe(false);
    const pooled = state({
      cashNetVnd: 5 * M,
      orders: [order('a', 5 * M, 0, 5 * M)],
    });
    expect(reversalStrandsCredit(pooled, null, 5 * M)).toBe(true);
    expect(reversalStrandsCredit(pooled, null, 0)).toBe(false);
    const overpaid = state({ cashNetVnd: 12 * M, orders: [order('a', 10 * M, 12 * M)] });
    expect(reversalStrandsCredit(overpaid, 'a', 2 * M)).toBe(false);
    expect(reversalStrandsCredit(overpaid, 'a', 3 * M)).toBe(false);
    // the overpaid 2M backs a cash credit applied on order b, so reversing it strands that credit
    const backing = state({
      cashNetVnd: 12 * M,
      orders: [order('a', 10 * M, 12 * M), order('b', 2 * M, 0, 2 * M)],
    });
    expect(reversalStrandsCredit(backing, 'a', 0)).toBe(false);
    expect(reversalStrandsCredit(backing, 'a', 1)).toBe(true);
  });

  const orderO = (cashVnd: number, cashCreditVnd = 0) => [
    order('o', 10 * M, cashVnd, cashCreditVnd),
  ];
  it.each<[string, Partial<BalanceState>, number, boolean]>([
    ['down to exactly the total', { orders: orderO(110 * M) }, 100 * M, false],
    ['one dong below the total', { orders: orderO(110 * M) }, 100 * M + 1, true],
    ['the only payment', { orders: orderO(10 * M) }, 10 * M, true],
    ['nothing on a paid order', { orders: orderO(10 * M) }, 0, false],
    ['nothing on an order still in debt', { orders: orderO(9 * M) }, 0, true],
    ['cash credit pays the order', { orders: orderO(100 * M, 10 * M) }, 100 * M, false],
    [
      'a closed grant pays the order',
      {
        orders: orderO(100 * M),
        grants: [grant('g', 10 * M, { closed: true, closeReason: 'expired' })],
        grantSpends: [spend('o', 'g', 10 * M)],
      },
      100 * M,
      false,
    ],
    [
      'an unspent grant pays nothing',
      { orders: orderO(100 * M), grants: [grant('g', 50 * M)] },
      100 * M,
      true,
    ],
    ['an order that is not in the state', {}, 1, true],
  ])('reversal underpays the order (Q-107): %s', (_name, parts, amountVnd, expected) => {
    expect(reversalUnderpaysOrder(state(parts), 'o', amountVnd)).toBe(expected);
  });

  it.each([-1, 1.5])('reversal underpays the order (Q-107): refuses the amount %s', (amountVnd) => {
    const paid = state({ orders: orderO(10 * M) });
    expect(() => reversalUnderpaysOrder(paid, 'o', amountVnd)).toThrow(RangeError);
  });

  it('a grant-paid order does not double count later cash', () => {
    const o = order('o', 10 * M, 3 * M);
    const s = state({
      cashNetVnd: 3 * M,
      orders: [o],
      grants: [grant('g', 10 * M)],
      grantSpends: [spend('o', 'g', 10 * M)],
    });
    expect(orderGrantCreditVnd(s, 'o')).toBe(10 * M);
    expect(allocatedCashVnd(s, o)).toBe(0);
    expect(cashCreditVnd(s)).toBe(3 * M);
    expect(orderRemainingVnd(s, o)).toBe(-3 * M);
    expect(grantAppliedVnd(s)).toBe(10 * M);
  });

  it('plans closing a grant for each outcome', () => {
    const s = state({
      grants: [
        grant('open', 10 * M, { expiresOn: addDays(TODAY, 3) }),
        grant('past', 10 * M, { expiresOn: addDays(TODAY, -1) }),
        grant('spentpast', 4 * M, { expiresOn: addDays(TODAY, -1) }),
        grant('done', 4 * M, { closed: true }),
        grant('spent', 10 * M),
      ],
      orders: [order('o', 20 * M)],
      grantSpends: [spend('o', 'spent', 3 * M), spend('o', 'spentpast', 4 * M)],
    });
    expect(planGrantClose(s, 'zzz', 'expired')).toEqual({ kind: 'not_found' });
    expect(planGrantClose(s, 'done', 'voided')).toEqual({ kind: 'already' });
    expect(planGrantClose(s, 'open', 'expired')).toEqual({ kind: 'not_expired' });
    expect(planGrantClose(s, 'spent', 'voided')).toEqual({ kind: 'in_use' });
    expect(planGrantClose(s, 'spentpast', 'expired')).toEqual({ kind: 'nothing_left' });
    expect(planGrantClose(s, 'past', 'expired')).toEqual({ kind: 'close', amountVnd: 10 * M });
    expect(planGrantClose(s, 'open', 'voided')).toEqual({ kind: 'close', amountVnd: 10 * M });
    expect(planGrantClose(s, 'spent', 'expired')).toEqual({ kind: 'not_expired' });
  });

  it('summarises grants in spend order with open ones first', () => {
    const s = state({
      grants: [
        grant('x', 5 * M, { expiresOn: addDays(TODAY, -1) }),
        grant('b', 2 * M),
        grant('a', 3 * M, { expiresOn: addDays(TODAY, 2) }),
      ],
      orders: [order('o', 9 * M)],
      grantSpends: [spend('o', 'a', M)],
    });
    const sum = balanceSummary(s);
    expect(sum.grants.map((g) => [g.id, g.remainingVnd, g.open])).toEqual([
      ['a', 2 * M, true],
      ['b', 2 * M, true],
      ['x', 0, false],
    ]);
    expect(sum).toMatchObject({
      cashCreditVnd: 0,
      grantCreditVnd: 4 * M,
      availableVnd: 4 * M,
      grantAppliedVnd: M,
    });
  });
});

describe('voucher orders take cash credit only (S32-05)', () => {
  const voucher = order('v', 7 * M, 0, 0, true);
  const funded = state({
    cashNetVnd: 2 * M,
    orders: [voucher, order('o', 7 * M)],
    grants: [grant('g', 10 * M)],
  });

  it('refuses grant balance', () => {
    const s = state({ orders: [voucher], grants: [grant('g', 10 * M)] });
    expect(planBalanceSpend(s, 'v', 1)).toEqual({ ok: false, code: 'CREDIT_INSUFFICIENT' });
  });

  it('takes leftover cash and leaves the grant alone', () => {
    expect(planBalanceSpend(funded, 'v', 2 * M)).toEqual({
      ok: true,
      lines: [{ grantId: null, amountVnd: 2 * M }],
    });
  });

  it('refuses more than the leftover cash even when grants would cover it', () => {
    expect(planBalanceSpend(funded, 'v', 3 * M)).toEqual({
      ok: false,
      code: 'CREDIT_INSUFFICIENT',
    });
  });

  it('still spends grants first on an order without a voucher line', () => {
    expect(planBalanceSpend(funded, 'o', 3 * M)).toEqual({
      ok: true,
      lines: [{ grantId: 'g', amountVnd: 3 * M }],
    });
  });

  it('keeps refusing more than the order still owes', () => {
    expect(planBalanceSpend(funded, 'v', 7 * M + 1)).toEqual({
      ok: false,
      code: 'CREDIT_EXCEEDS_REMAINING',
    });
  });
});

describe('legacy parity without grants (S32-02a)', () => {
  it('cashCreditVnd equals availableCreditVnd on 200 seeded cash-only states', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rng = mulberry32(seed);
      const int = (n: number) => Math.floor(rng() * n);
      const orders = Array.from({ length: 1 + int(5) }, (_, i) => ({
        id: `o${i}`,
        status: rng() < 0.3 ? ('cancelled' as const) : ('active' as const),
        totalVnd: (1 + int(20)) * 100_000,
      }));
      const entries: (LedgerEntry & { orderId: string | null })[] = [];
      for (let i = 0, n = int(12); i < n; i++) {
        const orderId = rng() < 0.3 ? null : orders[int(orders.length)]!.id;
        const roll = rng();
        const kind = roll < 0.6 ? 'payment' : roll < 0.8 ? 'reversal' : 'credit';
        entries.push({
          kind,
          orderId: kind === 'credit' ? (orderId ?? orders[0]!.id) : orderId,
          amountVnd: (1 + int(15)) * 100_000,
        });
      }
      let cashNet = 0;
      for (const e of entries) {
        if (e.kind === 'payment') cashNet += e.amountVnd;
        else if (e.kind === 'reversal') cashNet -= e.amountVnd;
      }
      const s = state({
        cashNetVnd: cashNet,
        orders: orders
          .filter((o) => o.status === 'active')
          .map((o) => {
            let cash = 0;
            let cc = 0;
            for (const e of entries) {
              if (e.orderId !== o.id) continue;
              if (e.kind === 'payment') cash += e.amountVnd;
              else if (e.kind === 'reversal') cash -= e.amountVnd;
              else cc += e.amountVnd;
            }
            return order(o.id, o.totalVnd, cash, cc);
          }),
      });
      expect(cashCreditVnd(s), `seed ${seed}`).toBe(availableCreditVnd(orders, entries));
    }
  });
});

// ---- property sequences over a test-local in-memory ledger ----

interface Row {
  orderId: string | null;
  kind: 'payment' | 'reversal' | 'credit';
  grantId: string | null;
  amountVnd: number;
}
interface TOrder {
  id: string;
  totalVnd: number;
  active: boolean;
}
interface Ledger {
  rows: Row[];
  orders: TOrder[];
  grants: BalanceGrant[];
  today: string;
}

function stateOf(l: Ledger): BalanceState {
  const active = new Set(l.orders.filter((o) => o.active).map((o) => o.id));
  let cashNetVnd = 0;
  const per = new Map<string, { cash: number; cc: number }>();
  const spends = new Map<string, BalanceGrantSpend>();
  for (const r of l.rows) {
    if (r.kind === 'payment') cashNetVnd += r.amountVnd;
    else if (r.kind === 'reversal') cashNetVnd -= r.amountVnd;
    if (r.orderId === null || !active.has(r.orderId)) continue;
    const p = per.get(r.orderId) ?? { cash: 0, cc: 0 };
    if (r.kind === 'payment') p.cash += r.amountVnd;
    else if (r.kind === 'reversal') p.cash -= r.amountVnd;
    else if (r.grantId === null) p.cc += r.amountVnd;
    else {
      const key = `${r.orderId}|${r.grantId}`;
      const prev = spends.get(key);
      spends.set(key, {
        orderId: r.orderId,
        grantId: r.grantId,
        amountVnd: (prev?.amountVnd ?? 0) + r.amountVnd,
      });
    }
    per.set(r.orderId, p);
  }
  return {
    today: l.today,
    cashNetVnd,
    orders: l.orders
      .filter((o) => o.active)
      .map((o) => ({
        ...order(o.id, o.totalVnd, per.get(o.id)?.cash ?? 0, per.get(o.id)?.cc ?? 0),
        hasVoucher: false,
      })),
    grants: l.grants,
    grantSpends: [...spends.values()],
  };
}

/** Independent oracle straight from raw rows. */
function oracleGrantBalance(l: Ledger, g: BalanceGrant): number {
  if (g.closed || (g.expiresOn !== null && g.expiresOn < l.today)) return 0;
  const active = new Set(l.orders.filter((o) => o.active).map((o) => o.id));
  let used = 0;
  for (const r of l.rows) {
    if (r.kind === 'credit' && r.grantId === g.id && r.orderId !== null && active.has(r.orderId)) {
      used += r.amountVnd;
    }
  }
  return g.amountVnd - used;
}

describe('customer balance property sequences (S32-02a)', () => {
  it('holds every balance law over 300 seeds x 60 steps', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rng = mulberry32(seed * 7919);
      const int = (n: number) => Math.floor(rng() * n);
      const l: Ledger = { rows: [], orders: [], grants: [], today: TODAY };
      let counter = 0;
      const activeOrders = () => l.orders.filter((o) => o.active);

      const check = (m: string) => {
        const s = stateOf(l);
        let oracleSum = 0;
        for (const g of l.grants) {
          const bal = oracleGrantBalance(l, g);
          oracleSum += bal;
          expect(grantRemainingVnd(s, g), `${m} grant ${g.id}`).toBe(bal);
          expect(bal, `${m} grant ${g.id} negative`).toBeGreaterThanOrEqual(0);
          expect(grantSpentVnd(s, g.id), `${m} grant ${g.id} over spent`).toBeLessThanOrEqual(
            g.amountVnd,
          );
        }
        expect(grantCreditVnd(s), `${m} grant sum`).toBe(oracleSum);
        expect(cashCreditVnd(s), `${m} cash credit`).toBeGreaterThanOrEqual(0);
        let owed = 0;
        let ordered = 0;
        let allocated = 0;
        for (const o of s.orders) {
          owed += Math.max(0, orderRemainingVnd(s, o));
          ordered += o.totalVnd;
          allocated += allocatedCashVnd(s, o);
        }
        expect(s.cashNetVnd, `${m} cash backs allocations`).toBeGreaterThanOrEqual(allocated);
        const debt = ordered - s.cashNetVnd - grantAppliedVnd(s);
        expect(debt + cashCreditVnd(s), `${m} debt law`).toBe(owed);
      };

      for (let step = 0; step < 60; step++) {
        const roll = rng();
        const m = `seed ${seed} step ${step}`;
        const s = stateOf(l);
        if (roll < 0.12) {
          l.orders.push({ id: `o${++counter}`, totalVnd: (1 + int(30)) * 100_000, active: true });
        } else if (roll < 0.28) {
          const act = activeOrders();
          const target = act.length > 0 && rng() < 0.7 ? act[int(act.length)]! : null;
          l.rows.push({
            orderId: target?.id ?? null,
            kind: 'payment',
            grantId: null,
            amountVnd: (1 + int(30)) * 100_000,
          });
        } else if (roll < 0.36) {
          const general = l.rows
            .filter((r) => r.orderId === null && r.kind !== 'credit')
            .reduce((a, r) => a + (r.kind === 'payment' ? r.amountVnd : -r.amountVnd), 0);
          const cands = s.orders.filter((o) => o.cashVnd > 0);
          const useOrder = cands.length > 0 && (general <= 0 || rng() < 0.5);
          const o = useOrder ? cands[int(cands.length)]! : null;
          const max = o ? o.cashVnd : general;
          if (max > 0) {
            const amountVnd = 1 + int(max);
            if (!reversalStrandsCredit(s, o?.id ?? null, amountVnd)) {
              l.rows.push({ orderId: o?.id ?? null, kind: 'reversal', grantId: null, amountVnd });
            }
          }
        } else if (roll < 0.5) {
          l.grants.push(
            grant(`g${++counter}`, (1 + int(20)) * 100_000, {
              expiresOn: rng() < 0.3 ? null : addDays(l.today, int(8)),
              createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, counter)).toISOString(),
            }),
          );
        } else if (roll < 0.74) {
          const act = s.orders;
          if (act.length === 0) continue;
          const o = act[int(act.length)]!;
          const rem = orderRemainingVnd(s, o);
          const amountVnd =
            rng() < 0.15 ? Math.max(rem, 0) + 1 + int(500_000) : 1 + int(Math.max(rem, 1));
          const plan = planBalanceSpend(s, o.id, amountVnd);
          const available = balanceAvailableVnd(s);
          if (amountVnd > rem)
            expect(plan, m).toEqual({ ok: false, code: 'CREDIT_EXCEEDS_REMAINING' });
          else if (amountVnd > available)
            expect(plan, m).toEqual({ ok: false, code: 'CREDIT_INSUFFICIENT' });
          else {
            expect(plan.ok, m).toBe(true);
            if (!plan.ok) continue;
            const open = l.grants
              .filter((g) => isGrantOpen(g, l.today))
              .sort(compareGrantsForSpend);
            const grantLines = plan.lines.filter((x) => x.grantId !== null);
            const cashLines = plan.lines.filter((x) => x.grantId === null);
            expect(
              plan.lines.reduce((a, x) => a + x.amountVnd, 0),
              `${m} sum`,
            ).toBe(amountVnd);
            expect(
              plan.lines.every((x) => x.amountVnd > 0),
              `${m} positive`,
            ).toBe(true);
            expect(cashLines.length, `${m} one cash line`).toBeLessThanOrEqual(1);
            if (cashLines.length === 1) {
              expect(plan.lines.at(-1)?.grantId, `${m} cash last`).toBeNull();
              expect(cashLines[0]!.amountVnd, `${m} cash within credit`).toBeLessThanOrEqual(
                cashCreditVnd(s),
              );
            }
            let prev = -1;
            grantLines.forEach((x, i) => {
              const idx = open.findIndex((g) => g.id === x.grantId);
              expect(idx, `${m} V3 order`).toBeGreaterThan(prev);
              prev = idx;
              const remaining = grantRemainingVnd(s, open[idx]!);
              expect(x.amountVnd, `${m} within remaining`).toBeLessThanOrEqual(remaining);
              if (i < grantLines.length - 1 || cashLines.length === 1) {
                expect(x.amountVnd, `${m} exhausted before next`).toBe(remaining);
              }
            });
            if (cashLines.length === 1) {
              for (const g of open) {
                const remaining = grantRemainingVnd(s, g);
                if (remaining === 0) continue;
                const line = grantLines.find((x) => x.grantId === g.id);
                expect(line?.amountVnd, `${m} cash only after grants`).toBe(remaining);
              }
            }
            for (const x of plan.lines) {
              l.rows.push({
                orderId: o.id,
                kind: 'credit',
                grantId: x.grantId,
                amountVnd: x.amountVnd,
              });
            }
          }
        } else if (roll < 0.82) {
          const act = activeOrders();
          if (act.length === 0) continue;
          const o = act[int(act.length)]!;
          const target = s.orders.find((x) => x.id === o.id)!;
          const release = cancelRelease(s, o.id);
          const before = balanceSummary(s);
          const allocated = allocatedCashVnd(s, target);
          expect(release.cashCreditReleasedVnd, `${m} cash credit released`).toBe(
            target.cashCreditVnd,
          );
          o.active = false;
          const after = balanceSummary(stateOf(l));
          expect(after.grantCreditVnd - before.grantCreditVnd, `${m} grant returned`).toBe(
            release.grantReturnedVnd,
          );
          expect(after.cashCreditVnd - before.cashCreditVnd, `${m} cash returned`).toBe(allocated);
          for (const g of before.grants) {
            if (g.open) continue;
            const now = after.grants.find((x) => x.id === g.id)!;
            expect(now.remainingVnd, `${m} lost grant ${g.id} never rises`).toBeLessThanOrEqual(
              g.remainingVnd,
            );
          }
        } else if (roll < 0.88) {
          l.today = addDays(l.today, 1 + int(3));
        } else {
          if (l.grants.length === 0) continue;
          const g = l.grants[int(l.grants.length)]!;
          const reason = rng() < 0.5 ? 'expired' : 'voided';
          const plan = planGrantClose(s, g.id, reason);
          const spent = grantSpentVnd(s, g.id);
          const remaining = g.amountVnd - spent;
          const expiredByDate = g.expiresOn !== null && g.expiresOn < l.today;
          if (g.closed) expect(plan, m).toEqual({ kind: 'already' });
          else if (reason === 'expired' && !expiredByDate)
            expect(plan, m).toEqual({ kind: 'not_expired' });
          else if (reason === 'voided' && spent > 0) expect(plan, m).toEqual({ kind: 'in_use' });
          else if (remaining <= 0) expect(plan, m).toEqual({ kind: 'nothing_left' });
          else expect(plan, m).toEqual({ kind: 'close', amountVnd: remaining });
          if (plan.kind === 'close') {
            const wasOpen = isGrantOpen(g, l.today);
            const availableBefore = balanceAvailableVnd(s);
            g.closed = true;
            const s2 = stateOf(l);
            expect(availableBefore - balanceAvailableVnd(s2), `${m} close delta`).toBe(
              wasOpen ? plan.amountVnd : 0,
            );
            expect(planGrantClose(s2, g.id, reason), `${m} second close`).toEqual({
              kind: 'already',
            });
          }
        }
        check(m);
      }
    }
  });
});

describe('voucher settlement plan (S32-05)', () => {
  const unpaid = (cash: number, cashCredit = 0) => order('v', 7 * M, cash, cashCredit, true);
  const paidState = (p: Partial<BalanceState> = {}) => state({ orders: [unpaid(7 * M)], ...p });
  const line = (itemId: string, grantId: string | null = null) => ({ itemId, grantId });
  const pay = (amountVnd: number): VoucherSettlementCause => ({ kind: 'payment', amountVnd });
  const reversal: VoucherSettlementCause = { kind: 'reversal' };
  const cancel: VoucherSettlementCause = { kind: 'cancel' };
  const open = grant('g1', 10 * M);
  const closed = grant('g1', 10 * M, { closed: true });
  const spent = [spend('o', 'g1', M)];
  const noop: VoucherSettlementPlan = { kind: 'noop' };
  const inUse: VoucherSettlementPlan = { kind: 'refuse', code: 'VOUCHER_IN_USE' };
  const voided: VoucherSettlementPlan = { kind: 'refuse', code: 'VOUCHER_VOIDED' };
  const close: VoucherSettlementPlan = { kind: 'close', grantIds: ['g1'] };
  const expired: VoucherSettlementPlan = { kind: 'refuse', code: 'VOUCHER_EXPIRED' };

  it.each<
    [string, BalanceState, ReturnType<typeof line>[], VoucherSettlementCause, VoucherSettlementPlan]
  >([
    ['no voucher line', paidState(), [], pay(7 * M), noop],
    ['no voucher line, cancel', state({ grants: [open] }), [], cancel, noop],
    ['payment on a cancelled order', state(), [line('i1')], pay(M), noop],
    [
      'payment short of the total',
      state({ orders: [unpaid(3 * M)] }),
      [line('i1')],
      pay(3 * M),
      noop,
    ],
    [
      'payment that pays exactly',
      paidState(),
      [line('i1'), line('i2')],
      pay(4 * M),
      { kind: 'grant', itemIds: ['i1', 'i2'] },
    ],
    [
      'cash plus cash credit pays',
      state({ orders: [unpaid(3 * M, 4 * M)] }),
      [line('i1')],
      pay(4 * M),
      { kind: 'grant', itemIds: ['i1'] },
    ],
    [
      'overpaying first payment',
      state({ orders: [unpaid(9 * M)] }),
      [line('i1')],
      pay(9 * M),
      { kind: 'grant', itemIds: ['i1'] },
    ],
    [
      'only the lines without a grant',
      paidState({ grants: [open] }),
      [line('i1', 'g1'), line('i2')],
      pay(M),
      { kind: 'grant', itemIds: ['i2'] },
    ],
    [
      'extra payment once granted',
      state({ orders: [unpaid(8 * M)], grants: [open] }),
      [line('i1', 'g1')],
      pay(M),
      noop,
    ],
    [
      'extra payment after the grant closed on a paid order',
      state({ orders: [unpaid(8 * M)], grants: [closed] }),
      [line('i1', 'g1')],
      pay(M),
      noop,
    ],
    [
      'paying again after voided',
      paidState({ grants: [closed] }),
      [line('i1', 'g1')],
      pay(7 * M),
      voided,
    ],
    [
      'partial payment after voided',
      state({ orders: [unpaid(M)], grants: [closed] }),
      [line('i1', 'g1')],
      pay(M),
      voided,
    ],
    ['reversal that stays paid', paidState({ grants: [open] }), [line('i1', 'g1')], reversal, noop],
    [
      'reversal that stays paid, grant spent',
      paidState({ grants: [open], grantSpends: spent }),
      [line('i1', 'g1')],
      reversal,
      noop,
    ],
    [
      'reversal below the total, unspent',
      state({ orders: [unpaid(M)], grants: [open] }),
      [line('i1', 'g1')],
      reversal,
      close,
    ],
    [
      'reversal below the total, spent',
      state({ orders: [unpaid(M)], grants: [open], grantSpends: spent }),
      [line('i1', 'g1')],
      reversal,
      inUse,
    ],
    [
      'reversal below the total, never granted',
      state({ orders: [unpaid(M)] }),
      [line('i1')],
      reversal,
      noop,
    ],
    ['cancel, unspent', state({ grants: [open] }), [line('i1', 'g1')], cancel, close],
    [
      'cancel while the order still reads as paid',
      paidState({ grants: [open] }),
      [line('i1', 'g1')],
      cancel,
      close,
    ],
    [
      'cancel, spent',
      state({ grants: [open], grantSpends: spent }),
      [line('i1', 'g1')],
      cancel,
      inUse,
    ],
    [
      'cancel, closed grant with spend',
      state({ grants: [closed], grantSpends: spent }),
      [line('i1', 'g1')],
      cancel,
      inUse,
    ],
    ['cancel, closed unspent grant', state({ grants: [closed] }), [line('i1', 'g1')], cancel, noop],
    // S32-07: a lapsed voucher keeps the money, so the sale cannot be undone.
    [
      'cancel, grant closed as expired',
      state({ grants: [grant('g1', 10 * M, { closed: true, closeReason: 'expired' })] }),
      [line('i1', 'g1')],
      cancel,
      expired,
    ],
    [
      'cancel, open grant past its last day',
      state({ grants: [grant('g1', 10 * M, { expiresOn: addDays(TODAY, -1) })] }),
      [line('i1', 'g1')],
      cancel,
      expired,
    ],
    [
      'cancel on the last day of the grant',
      state({ grants: [grant('g1', 10 * M, { expiresOn: TODAY })] }),
      [line('i1', 'g1')],
      cancel,
      close,
    ],
    [
      'reversal below the total, grant closed as expired',
      state({
        orders: [unpaid(M)],
        grants: [grant('g1', 10 * M, { closed: true, closeReason: 'expired' })],
      }),
      [line('i1', 'g1')],
      reversal,
      expired,
    ],
    [
      'reversal that stays paid, grant expired',
      paidState({ grants: [grant('g1', 10 * M, { closed: true, closeReason: 'expired' })] }),
      [line('i1', 'g1')],
      reversal,
      noop,
    ],
    [
      'cancel, grant voided before its date passed',
      state({
        grants: [
          grant('g1', 10 * M, {
            closed: true,
            closeReason: 'voided',
            expiresOn: addDays(TODAY, -1),
          }),
        ],
      }),
      [line('i1', 'g1')],
      cancel,
      noop,
    ],
    [
      'cancel, spent and expired',
      state({
        grants: [grant('g1', 10 * M, { expiresOn: addDays(TODAY, -1) })],
        grantSpends: spent,
      }),
      [line('i1', 'g1')],
      cancel,
      inUse,
    ],
    [
      'cancel, one of two grants expired refuses the whole order',
      state({ grants: [open, grant('g2', M, { expiresOn: addDays(TODAY, -1) })] }),
      [line('i1', 'g1'), line('i2', 'g2')],
      cancel,
      expired,
    ],
    ['cancel, never granted', state(), [line('i1')], cancel, noop],
    [
      'cancel, one of two grants spent',
      state({ grants: [open, grant('g2', M)], grantSpends: [spend('o', 'g2', 1)] }),
      [line('i1', 'g1'), line('i2', 'g2')],
      cancel,
      inUse,
    ],
    [
      'cancel closes only the open grants',
      state({ grants: [open, grant('g2', M, { closed: true })] }),
      [line('i1', 'g1'), line('i2', 'g2'), line('i3')],
      cancel,
      close,
    ],
  ])('%s', (_name, s, lines, cause, expected) => {
    expect(planVoucherSettlement(s, 'v', lines, cause)).toEqual(expected);
  });
});

describe('balance views for the API (S32-03)', () => {
  it('voucher example: 10M grant, 3M spent, 7M cash order', () => {
    const s = state({
      cashNetVnd: 7 * M,
      orders: [order('v', 7 * M, 7 * M), order('o', 3 * M)],
      grants: [grant('g', 10 * M)],
      grantSpends: [spend('o', 'g', 3 * M)],
    });
    const view = billingBalanceView(balanceSummary(s));
    expect(view).toEqual({
      cashCreditVnd: 0,
      grantCreditVnd: 7 * M,
      grantAppliedVnd: 3 * M,
      grants: [{ id: 'g', amountVnd: 10 * M, remainingVnd: 7 * M, expiresOn: null, open: true }],
    });
    expect(portalBalanceView(balanceSummary(s))).toEqual({
      creditAvailableVnd: 7 * M,
      cashCreditVnd: 0,
      grantCreditVnd: 7 * M,
    });
  });

  it('lists a closed grant after the open ones and keeps cash and grant apart', () => {
    const s = state({
      cashNetVnd: 2 * M,
      grants: [
        grant('a-closed', M, { closed: true, expiresOn: '2026-01-01' }),
        grant('b-open', 4 * M, { expiresOn: '2027-01-01' }),
      ],
    });
    const summary = balanceSummary(s);
    const view = billingBalanceView(summary);
    expect(view.grants.map((g) => [g.id, g.open])).toEqual([
      ['b-open', true],
      ['a-closed', false],
    ]);
    expect(view.cashCreditVnd).toBe(2 * M);
    expect(view.grantCreditVnd).toBe(4 * M);
    expect(portalBalanceView(summary).creditAvailableVnd).toBe(6 * M);
    expect(Object.keys(portalBalanceView(summary)).sort()).toEqual([
      'cashCreditVnd',
      'creditAvailableVnd',
      'grantCreditVnd',
    ]);
  });

  it('keeps every grant in the billing view, in summary order', () => {
    const grants = Array.from({ length: 101 }, (_, i) =>
      grant(`g${String(i).padStart(3, '0')}`, M),
    );
    const summary = balanceSummary(state({ grants }));
    const view = billingBalanceView(summary);
    expect(view.grants).toHaveLength(101);
    expect(view.grants.map((g) => g.id)).toEqual(summary.grants.map((g) => g.id));
    expect(view.grantCreditVnd).toBe(101 * M);
  });
});
