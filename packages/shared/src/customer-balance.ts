// Pure customer balance math (S32-02a): one source of truth for the formulas the ledger service
// (and its SQL aggregates) must agree with. No DB, no clock: callers pass `today` (YYYY-MM-DD,
// Asia/Ho_Chi_Minh). All amounts are integer VND.
//
// Balance = cash credit (cash collected and not allocated to an active order) + grant credit
// (open grants minus what active orders spent from them). Spending takes grants first (V3 order:
// earliest expiry, then oldest, then id), then cash. `customer-billing.ts` keeps the legacy
// cash-only `availableCreditVnd`; `cashCreditVnd` here equals it when there are no grants.

/** An active order. `cashVnd` = Σpayment − Σreversal on it; `cashCreditVnd` = Σ credit with no grant. */
export interface BalanceOrder {
  id: string;
  totalVnd: number;
  cashVnd: number;
  cashCreditVnd: number;
  /** The order sells a voucher, so grant balance cannot pay it (V13). */
  hasVoucher: boolean;
}

export interface BalanceGrant {
  id: string;
  amountVnd: number;
  /** Last day the grant can be spent (inclusive), YYYY-MM-DD in Vietnam time; null = never expires. */
  expiresOn: string | null;
  /** Fixed-width UTC ISO text, so a plain string compare sorts it. */
  createdAt: string;
  closed: boolean;
  closeReason: GrantCloseReason | null;
}

/** Σ credit with a grant on ACTIVE orders, one entry per (order, grant). */
export interface BalanceGrantSpend {
  orderId: string;
  grantId: string;
  amountVnd: number;
}

export interface BalanceState {
  today: string;
  cashNetVnd: number;
  orders: readonly BalanceOrder[];
  grants: readonly BalanceGrant[];
  grantSpends: readonly BalanceGrantSpend[];
}

/** One slice of a spend; `grantId: null` is cash credit. */
export type SpendLine = { grantId: string | null; amountVnd: number };

export type BalanceSpendRefusal =
  'ORDER_NOT_EDITABLE' | 'CREDIT_EXCEEDS_REMAINING' | 'CREDIT_INSUFFICIENT';

export type BalanceSpendPlan =
  { ok: true; lines: SpendLine[] } | { ok: false; code: BalanceSpendRefusal };

export type GrantCloseReason = 'expired' | 'voided';

export type GrantClosePlan =
  | { kind: 'not_found' }
  | { kind: 'already' }
  | { kind: 'not_expired' }
  | { kind: 'in_use' }
  | { kind: 'nothing_left' }
  | { kind: 'close'; amountVnd: number };

export interface CancelRelease {
  cashCreditReleasedVnd: number;
  grantReturnedVnd: number;
  grantLostVnd: number;
}

export interface BalanceSummary {
  cashCreditVnd: number;
  grantCreditVnd: number;
  availableVnd: number;
  grantAppliedVnd: number;
  grants: {
    id: string;
    amountVnd: number;
    remainingVnd: number;
    expiresOn: string | null;
    open: boolean;
  }[];
}

function addVnd(total: number, delta: number): number {
  const next = total + delta;
  if (!Number.isSafeInteger(next)) {
    throw new RangeError(`VND value is not a safe integer: ${next}`);
  }
  return next;
}

export function isGrantOpen(g: BalanceGrant, today: string): boolean {
  return !g.closed && (g.expiresOn === null || g.expiresOn >= today);
}

export function grantSpentVnd(state: BalanceState, grantId: string): number {
  let total = 0;
  for (const s of state.grantSpends) if (s.grantId === grantId) total = addVnd(total, s.amountVnd);
  return total;
}

/** What is left to spend; 0 once the grant is closed or past its last day. */
export function grantRemainingVnd(state: BalanceState, g: BalanceGrant): number {
  if (!isGrantOpen(g, state.today)) return 0;
  return Math.max(0, addVnd(g.amountVnd, -grantSpentVnd(state, g.id)));
}

export function orderGrantCreditVnd(state: BalanceState, orderId: string): number {
  let total = 0;
  for (const s of state.grantSpends) if (s.orderId === orderId) total = addVnd(total, s.amountVnd);
  return total;
}

/** Cash that settles this order: its own cash and cash credit, capped by what grants left to pay. */
export function allocatedCashVnd(state: BalanceState, o: BalanceOrder): number {
  const due = Math.max(0, addVnd(o.totalVnd, -orderGrantCreditVnd(state, o.id)));
  return Math.min(due, Math.max(0, addVnd(o.cashVnd, o.cashCreditVnd)));
}

function totalAllocatedCashVnd(state: BalanceState, orders: readonly BalanceOrder[]): number {
  let total = 0;
  for (const o of orders) total = addVnd(total, allocatedCashVnd(state, o));
  return total;
}

export function cashCreditVnd(state: BalanceState): number {
  return Math.max(0, addVnd(state.cashNetVnd, -totalAllocatedCashVnd(state, state.orders)));
}

export function grantCreditVnd(state: BalanceState): number {
  let total = 0;
  for (const g of state.grants) total = addVnd(total, grantRemainingVnd(state, g));
  return total;
}

export function balanceAvailableVnd(state: BalanceState): number {
  return addVnd(cashCreditVnd(state), grantCreditVnd(state));
}

/** Σ grant spend on active orders (not cash: it lowers debt without being collected). */
export function grantAppliedVnd(state: BalanceState): number {
  let total = 0;
  for (const s of state.grantSpends) total = addVnd(total, s.amountVnd);
  return total;
}

/** total − cash − cash credit − grant credit; negative when the order is overpaid. */
export function orderRemainingVnd(state: BalanceState, o: BalanceOrder): number {
  const paid = addVnd(addVnd(o.cashVnd, o.cashCreditVnd), orderGrantCreditVnd(state, o.id));
  return addVnd(o.totalVnd, -paid);
}

/** V3 spend order: earliest expiry first (never-expiring last), then oldest, then id. */
export function compareGrantsForSpend(a: BalanceGrant, b: BalanceGrant): number {
  if (a.expiresOn !== b.expiresOn) {
    if (a.expiresOn === null) return 1;
    if (b.expiresOn === null) return -1;
    return a.expiresOn < b.expiresOn ? -1 : 1;
  }
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * How a credit of `amountVnd` on one order is split: open grants in V3 order, then cash. An order
 * that sells a voucher takes cash credit only.
 */
export function planBalanceSpend(
  state: BalanceState,
  orderId: string,
  amountVnd: number,
): BalanceSpendPlan {
  if (!Number.isSafeInteger(amountVnd) || amountVnd <= 0) {
    throw new RangeError(`spend amount must be a positive integer: ${amountVnd}`);
  }
  const target = state.orders.find((o) => o.id === orderId);
  if (!target) return { ok: false, code: 'ORDER_NOT_EDITABLE' };
  if (amountVnd > orderRemainingVnd(state, target)) {
    return { ok: false, code: 'CREDIT_EXCEEDS_REMAINING' };
  }
  const spendable = target.hasVoucher ? cashCreditVnd(state) : balanceAvailableVnd(state);
  if (amountVnd > spendable) return { ok: false, code: 'CREDIT_INSUFFICIENT' };
  const lines: SpendLine[] = [];
  let left = amountVnd;
  const open = target.hasVoucher
    ? []
    : state.grants.filter((g) => isGrantOpen(g, state.today)).sort(compareGrantsForSpend);
  for (const g of open) {
    if (left === 0) break;
    const take = Math.min(left, grantRemainingVnd(state, g));
    if (take <= 0) continue;
    lines.push({ grantId: g.id, amountVnd: take });
    left -= take;
  }
  if (left > 0) lines.push({ grantId: null, amountVnd: left });
  return { ok: true, lines };
}

/**
 * True when reversing `amountVnd` of cash (on `orderId`, or general when null) would leave less
 * cash than the active orders already allocated (cash payments plus cash credit applied).
 */
export function reversalStrandsCredit(
  state: BalanceState,
  orderId: string | null,
  amountVnd: number,
): boolean {
  if (!Number.isSafeInteger(amountVnd) || amountVnd < 0) {
    throw new RangeError(`reversal amount must be a non-negative integer: ${amountVnd}`);
  }
  const orders = state.orders.map((o) =>
    o.id === orderId ? { ...o, cashVnd: addVnd(o.cashVnd, -amountVnd) } : o,
  );
  return addVnd(state.cashNetVnd, -amountVnd) < totalAllocatedCashVnd(state, orders);
}

/**
 * True when reversing `amountVnd` of cash linked to `orderId` would leave the order short of its
 * total. Balance applied to the order counts as paid; returned lines do not lower the total. An
 * order that is not in the state (not active) counts as short.
 */
export function reversalUnderpaysOrder(
  state: BalanceState,
  orderId: string,
  amountVnd: number,
): boolean {
  if (!Number.isSafeInteger(amountVnd) || amountVnd < 0) {
    throw new RangeError(`reversal amount must be a non-negative integer: ${amountVnd}`);
  }
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) return true;
  return addVnd(orderRemainingVnd(state, order), amountVnd) > 0;
}

/** What cancelling an order gives back: cash credit, grant spend on open grants; closed/expired is lost. */
export function cancelRelease(state: BalanceState, orderId: string): CancelRelease {
  const target = state.orders.find((o) => o.id === orderId);
  if (!target) return { cashCreditReleasedVnd: 0, grantReturnedVnd: 0, grantLostVnd: 0 };
  let grantReturnedVnd = 0;
  let grantLostVnd = 0;
  for (const s of state.grantSpends) {
    if (s.orderId !== orderId) continue;
    const g = state.grants.find((x) => x.id === s.grantId);
    if (g && isGrantOpen(g, state.today)) grantReturnedVnd = addVnd(grantReturnedVnd, s.amountVnd);
    else grantLostVnd = addVnd(grantLostVnd, s.amountVnd);
  }
  return { cashCreditReleasedVnd: target.cashCreditVnd, grantReturnedVnd, grantLostVnd };
}

export function planGrantClose(
  state: BalanceState,
  grantId: string,
  reason: GrantCloseReason,
): GrantClosePlan {
  const g = state.grants.find((x) => x.id === grantId);
  if (!g) return { kind: 'not_found' };
  if (g.closed) return { kind: 'already' };
  if (reason === 'expired' && !(g.expiresOn !== null && g.expiresOn < state.today)) {
    return { kind: 'not_expired' };
  }
  const spent = grantSpentVnd(state, grantId);
  if (reason === 'voided' && spent > 0) return { kind: 'in_use' };
  const remaining = addVnd(g.amountVnd, -spent);
  if (remaining <= 0) return { kind: 'nothing_left' };
  return { kind: 'close', amountVnd: remaining };
}

/** One voucher line of an order; `grantId` is the grant it already produced. */
export interface VoucherSettlementLine {
  itemId: string;
  grantId: string | null;
}

/** What just happened to the order; `amountVnd` is the payment or credit just recorded on it. */
export type VoucherSettlementCause =
  { kind: 'payment'; amountVnd: number } | { kind: 'reversal' } | { kind: 'cancel' };

export type VoucherSettlementPlan =
  | { kind: 'noop' }
  | { kind: 'refuse'; code: 'VOUCHER_IN_USE' | 'VOUCHER_VOIDED' | 'VOUCHER_EXPIRED' }
  | { kind: 'grant'; itemIds: string[] }
  | { kind: 'close'; grantIds: string[] };

/**
 * S32-05: what a voucher order's grants must become after a payment, reversal or cancel. `state` is
 * read after that write (a cancelled order is no longer in it). Paid = cash plus cash credit on the
 * order covers its total; grant balance never pays a voucher. A paid order grants every line that
 * has no grant yet. A reversal that leaves it unpaid, or a cancel, closes its grants, unless any of
 * them was spent. It is refused too when any of them expired (closed as expired, or past its last
 * day and not closed yet). A voided voucher is never granted again.
 */
export function planVoucherSettlement(
  state: BalanceState,
  orderId: string,
  lines: readonly VoucherSettlementLine[],
  cause: VoucherSettlementCause,
): VoucherSettlementPlan {
  if (lines.length === 0) return { kind: 'noop' };
  const order = state.orders.find((o) => o.id === orderId);
  const collected = order ? addVnd(order.cashVnd, order.cashCreditVnd) : 0;
  const paid = order !== undefined && collected >= order.totalVnd;
  const grantIds = lines.flatMap((l) => (l.grantId === null ? [] : [l.grantId]));
  const isClosed = (id: string) => state.grants.some((g) => g.id === id && g.closed);

  if (cause.kind === 'payment') {
    if (order === undefined) return { kind: 'noop' };
    const paidBefore = addVnd(collected, -cause.amountVnd) >= order.totalVnd;
    if (!paidBefore && grantIds.some(isClosed)) return { kind: 'refuse', code: 'VOUCHER_VOIDED' };
    if (!paid) return { kind: 'noop' };
    const itemIds = lines.filter((l) => l.grantId === null).map((l) => l.itemId);
    return itemIds.length === 0 ? { kind: 'noop' } : { kind: 'grant', itemIds };
  }

  if (cause.kind === 'reversal' && paid) return { kind: 'noop' };
  if (grantIds.some((id) => grantSpentVnd(state, id) > 0)) {
    return { kind: 'refuse', code: 'VOUCHER_IN_USE' };
  }
  // A lapsed voucher keeps the money: undoing the sale must not turn it back into cash credit.
  const lapsed = state.grants.some(
    (g) =>
      grantIds.includes(g.id) &&
      (g.closeReason === 'expired' ||
        (!g.closed && g.expiresOn !== null && g.expiresOn < state.today)),
  );
  if (lapsed) return { kind: 'refuse', code: 'VOUCHER_EXPIRED' };
  const open = grantIds.filter((id) => !isClosed(id));
  return open.length === 0 ? { kind: 'noop' } : { kind: 'close', grantIds: open };
}

export function balanceSummary(state: BalanceState): BalanceSummary {
  const grants = state.grants
    .map((g) => ({ g, open: isGrantOpen(g, state.today) }))
    .sort((a, b) => (a.open === b.open ? compareGrantsForSpend(a.g, b.g) : a.open ? -1 : 1))
    .map(({ g, open }) => ({
      id: g.id,
      amountVnd: g.amountVnd,
      remainingVnd: grantRemainingVnd(state, g),
      expiresOn: g.expiresOn,
      open,
    }));
  const grantCredit = grantCreditVnd(state);
  const cashCredit = cashCreditVnd(state);
  return {
    cashCreditVnd: cashCredit,
    grantCreditVnd: grantCredit,
    availableVnd: addVnd(cashCredit, grantCredit),
    grantAppliedVnd: grantAppliedVnd(state),
    grants,
  };
}

export interface BillingBalanceView {
  cashCreditVnd: number;
  grantCreditVnd: number;
  grantAppliedVnd: number;
  grants: BalanceSummary['grants'];
}

export interface PortalBalanceView {
  creditAvailableVnd: number;
  cashCreditVnd: number;
  grantCreditVnd: number;
}

/** Staff billing view: the two sources, what grants paid, and every grant (open first, V3 order). */
export function billingBalanceView(s: BalanceSummary): BillingBalanceView {
  return {
    cashCreditVnd: s.cashCreditVnd,
    grantCreditVnd: s.grantCreditVnd,
    grantAppliedVnd: s.grantAppliedVnd,
    grants: s.grants,
  };
}

/** Customer portal view: totals only, never the grant list. */
export function portalBalanceView(s: BalanceSummary): PortalBalanceView {
  return {
    creditAvailableVnd: s.availableVnd,
    cashCreditVnd: s.cashCreditVnd,
    grantCreditVnd: s.grantCreditVnd,
  };
}
