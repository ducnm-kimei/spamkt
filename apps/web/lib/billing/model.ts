// S20-01b: pure helpers of the "Đơn & thu" tab. Money sums come from `@spamkt/shared`.
import { DISPLAY_TIME_ZONE, netCollectedVnd, orderPaidVnd } from '@spamkt/shared';
import type { components } from '@/lib/api/schema';

export type CustomerOrder = components['schemas']['CustomerOrderDto'];
export type CustomerPayment = components['schemas']['CustomerPaymentDto'];

/** UUID v7 starts with the time, so the last four characters tell orders apart. */
export const orderNo = (id: string) => `#${id.slice(-4)}`;

/** `dd/MM/yyyy` in Asia/Ho_Chi_Minh. */
export function billingDate(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: DISPLAY_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(new Date(iso));
}

export function splitPayments(payments: readonly CustomerPayment[]) {
  const byOrder = new Map<string, CustomerPayment[]>();
  const general: CustomerPayment[] = [];
  for (const payment of payments) {
    if (payment.orderId === null) general.push(payment);
    else byOrder.set(payment.orderId, [...(byOrder.get(payment.orderId) ?? []), payment]);
  }
  return { byOrder, general };
}

export function orderMoney(order: CustomerOrder, linked: readonly CustomerPayment[]) {
  // Cancelling an order releases the credit applied to it, so only cash stays counted there.
  const collectedVnd = order.status === 'active' ? orderPaidVnd(linked) : netCollectedVnd(linked);
  return { collectedVnd, remainingVnd: order.totalVnd - collectedVnd };
}

export interface BillingSummaryInput {
  readonly orderedVnd: number;
  readonly collectedVnd: number;
  readonly debtVnd: number;
  readonly creditVnd: number;
  readonly creditAvailableVnd?: number;
}

export interface BillingTotals {
  /** Sum of active order totals. */
  readonly orderedVnd: number;
  /** Cash and credit already allocated to active orders (ordered - remaining). */
  readonly paidVnd: number;
  /** Sum of active order balances still owed. */
  readonly remainingVnd: number;
  /** Cash collected but not yet allocated to an active order. */
  readonly availableCreditVnd: number;
  /** Net payable after using available credit. */
  readonly netDebtVnd: number;
  /** Net overpayment after offsetting every active order balance. */
  readonly netCreditVnd: number;
}

/**
 * Operational totals from the billing summary: `collectedVnd - creditAvailableVnd` is the amount
 * allocated to active orders (cash linked plus credit applied), so the remainder is the unpaid
 * order balance. Net debt/credit are the server's totals after offsetting available credit.
 */
export function billingTotals(summary: BillingSummaryInput): BillingTotals {
  const orderedVnd = Math.max(0, summary.orderedVnd);
  const availableCreditVnd = Math.max(0, summary.creditAvailableVnd ?? 0);
  const paidVnd = Math.max(0, Math.min(orderedVnd, summary.collectedVnd - availableCreditVnd));
  return {
    orderedVnd,
    paidVnd,
    remainingVnd: orderedVnd - paidVnd,
    availableCreditVnd,
    netDebtVnd: Math.max(0, summary.debtVnd),
    netCreditVnd: Math.max(0, summary.creditVnd),
  };
}

export type OrderPaymentState = 'cancelled' | 'unpaid' | 'partial' | 'paid' | 'overpaid';

/** Payment state of one order from its linked ledger entries; cancelled orders are never owed. */
export function orderPaymentState(
  order: CustomerOrder,
  linked: readonly CustomerPayment[],
): OrderPaymentState {
  if (order.status !== 'active') return 'cancelled';
  const { collectedVnd, remainingVnd } = orderMoney(order, linked);
  if (remainingVnd < 0) return 'overpaid';
  if (remainingVnd === 0) return 'paid';
  return collectedVnd > 0 ? 'partial' : 'unpaid';
}

/** Active orders with money still due once every payment page is loaded. */
export function payableOrders(
  orders: readonly CustomerOrder[],
  payments: readonly CustomerPayment[],
  complete: boolean,
): CustomerOrder[] {
  if (!complete) return [];
  const { byOrder } = splitPayments(payments);
  return orders.filter(
    (order) =>
      order.status === 'active' && orderMoney(order, byOrder.get(order.id) ?? []).remainingVnd > 0,
  );
}

/**
 * Null when it cannot be told: something not loaded, or money the server's debt nets across
 * orders (general payments, money left on a cancelled order, an overpaid active order).
 */
export function unpaidOrderCount(
  orders: readonly CustomerOrder[],
  payments: readonly CustomerPayment[],
  loaded: { orders: boolean; payments: boolean },
): number | null {
  if (!loaded.orders || !loaded.payments) return null;
  const { byOrder, general } = splitPayments(payments);
  if (netCollectedVnd(general) !== 0) return null;
  let unpaid = 0;
  for (const order of orders) {
    const { collectedVnd, remainingVnd } = orderMoney(order, byOrder.get(order.id) ?? []);
    if (order.status === 'cancelled') {
      if (collectedVnd !== 0) return null;
    } else if (remainingVnd < 0) return null;
    else if (remainingVnd > 0) unpaid += 1;
  }
  return unpaid;
}

export const canReverse = (payment: CustomerPayment) =>
  payment.kind === 'payment' && !payment.reversed;

/** Net amount a cancel refund reverses: each linked unreversed payment in full, once. */
export function refundableOrderVnd(payments: readonly CustomerPayment[]): number {
  return payments.reduce(
    (total, payment) => (canReverse(payment) ? total + payment.amountVnd : total),
    0,
  );
}
