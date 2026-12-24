// S20-01b: pure helpers of the "Đơn & thu" tab. Money sums come from `@spamkt/shared`.
import {
  createOrderReturnBodySchema,
  DISPLAY_TIME_ZONE,
  MAX_UNIT_PRICE_VND,
  netCollectedVnd,
  orderPaidVnd,
} from '@spamkt/shared';
import type { components } from '@/lib/api/schema';
import { parseVnd } from '@/lib/billing/mutations';

export type CustomerOrder = components['schemas']['CustomerOrderDto'];
export type CustomerPayment = components['schemas']['CustomerPaymentDto'];
export type BillingGrant = components['schemas']['BillingGrantDto'];
export type OrderReturnBody = components['schemas']['CreateOrderReturnBodyDto'];
type OrderItem = CustomerOrder['items'][number];

/** UUID v7 starts with the time, so the last four characters tell orders apart. */
export const orderNo = (id: string) => `#${id.slice(-4)}`;

/** `dd/MM/yyyy` from a `YYYY-MM-DD` day (a Vietnam calendar day): split, never parsed as a Date. */
export function grantDay(day: string): string {
  const [year, month, date] = day.split('-');
  return `${date}/${month}/${year}`;
}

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
  /** The whole spendable balance: cash credit + grant credit. */
  readonly creditAvailableVnd?: number;
  /** Cash collected but not yet allocated; absent on a legacy payload (then the total is cash). */
  readonly cashCreditVnd?: number;
  readonly grantCreditVnd?: number;
  /** Grant balance already spent on active orders. */
  readonly grantAppliedVnd?: number;
  readonly grants?: readonly BillingGrant[];
}

export interface BillingTotals {
  /** Sum of active order totals. */
  readonly orderedVnd: number;
  /** Cash and credit already allocated to active orders (ordered - remaining). */
  readonly paidVnd: number;
  /** Sum of active order balances still owed. */
  readonly remainingVnd: number;
  /** Whole spendable balance (cash credit + grant credit). */
  readonly availableCreditVnd: number;
  /** Cash collected but not yet allocated to an active order. */
  readonly cashCreditVnd: number;
  /** Open grants minus what active orders already spent from them. */
  readonly grantCreditVnd: number;
  /** Net payable after using available credit. */
  readonly netDebtVnd: number;
  /** Net overpayment after offsetting every active order balance. */
  readonly netCreditVnd: number;
}

/**
 * Operational totals from the billing summary. Paid on active orders = cash collected minus the
 * unallocated cash credit, plus the grant balance actually spent on orders (a grant is not
 * collected cash, so `collectedVnd - creditAvailableVnd` would miss it). Net debt/credit are the
 * server's totals after offsetting available credit.
 */
export function billingTotals(summary: BillingSummaryInput): BillingTotals {
  const orderedVnd = Math.max(0, summary.orderedVnd);
  const availableCreditVnd = Math.max(0, summary.creditAvailableVnd ?? 0);
  const cashCreditVnd = Math.max(0, summary.cashCreditVnd ?? summary.creditAvailableVnd ?? 0);
  const grantCreditVnd = Math.max(0, summary.grantCreditVnd ?? 0);
  const grantAppliedVnd = Math.max(0, summary.grantAppliedVnd ?? 0);
  const paidVnd = Math.min(
    orderedVnd,
    Math.max(0, summary.collectedVnd - cashCreditVnd) + grantAppliedVnd,
  );
  return {
    orderedVnd,
    paidVnd,
    remainingVnd: orderedVnd - paidVnd,
    availableCreditVnd,
    cashCreditVnd,
    grantCreditVnd,
    netDebtVnd: Math.max(0, summary.debtVnd),
    netCreditVnd: Math.max(0, summary.creditVnd),
  };
}

export interface CreditSpendLine {
  /** Null: the customer's cash credit. */
  readonly grantId: string | null;
  readonly amountVnd: number;
}

/**
 * Advisory preview of paying `amountVnd` with credit: the open grants in the order given (the
 * server's spend order), then the cash credit. The server decides; this never reorders.
 */
export function previewCreditSpend(
  grants: readonly BillingGrant[],
  cashCreditVnd: number,
  amountVnd: number,
): { lines: CreditSpendLine[]; shortfallVnd: number } {
  const lines: CreditSpendLine[] = [];
  let left = Math.max(0, amountVnd);
  for (const grant of grants) {
    if (left <= 0) break;
    if (!grant.open || grant.remainingVnd <= 0) continue;
    const take = Math.min(grant.remainingVnd, left);
    lines.push({ grantId: grant.id, amountVnd: take });
    left -= take;
  }
  const cash = Math.min(Math.max(0, cashCreditVnd), left);
  if (cash > 0) {
    lines.push({ grantId: null, amountVnd: cash });
    left -= cash;
  }
  return { lines, shortfallVnd: left };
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

/** Units of one order line returned so far, counted by the server. */
export interface ReturnedLine {
  readonly orderItemId: string;
  readonly quantity: number;
}

/** One line of the return form, as typed. An empty or 0 quantity leaves the line out. */
export interface ReturnDraft {
  orderItemId: string;
  quantity: string;
  value: string;
  handling: '' | 'restock' | 'discard';
}

/** Packages and vouchers are never returned through an order. */
export const returnableItems = (order: CustomerOrder): OrderItem[] =>
  order.items.filter((item) => item.kind === 'service' || item.kind === 'product');

export function returnableQuantity(item: OrderItem, returned: readonly ReturnedLine[]): number {
  const count = returned.find((line) => line.orderItemId === item.id)?.quantity ?? 0;
  return Math.max(0, item.quantity - count);
}

export const suggestedReturnVnd = (item: OrderItem, quantity: number): number =>
  Math.min(item.unitPriceVnd * quantity, MAX_UNIT_PRICE_VND);

export const isBlankQuantity = (text: string) => /^0*$/.test(text.trim());

/** A whole number from 1 to `max`, else null. */
export function parseReturnQuantity(text: string, max: number): number | null {
  const value = text.trim();
  if (!/^\d+$/.test(value)) return null;
  const quantity = Number(value);
  return quantity >= 1 && quantity <= max ? quantity : null;
}

/** The return request, or null when nothing is picked or any picked line is not valid. */
export function returnBody(
  order: CustomerOrder,
  returned: readonly ReturnedLine[],
  drafts: readonly ReturnDraft[],
  reason: string,
): OrderReturnBody | null {
  const items = new Map(returnableItems(order).map((item) => [item.id, item]));
  const lines: OrderReturnBody['lines'] = [];
  for (const draft of drafts) {
    if (isBlankQuantity(draft.quantity)) continue;
    const item = items.get(draft.orderItemId);
    if (!item) return null;
    const quantity = parseReturnQuantity(draft.quantity, returnableQuantity(item, returned));
    const valueVnd = parseVnd(draft.value);
    if (quantity === null || valueVnd === null) return null;
    if (item.kind === 'product' && draft.handling === '') return null;
    const handling = item.kind === 'product' && draft.handling !== '' ? draft.handling : null;
    lines.push({ orderItemId: item.id, quantity, valueVnd, handling });
  }
  // The schema refuses an empty list, a value above the cap and a blank reason.
  const parsed = createOrderReturnBodySchema.safeParse({ reason, lines });
  return parsed.success ? parsed.data : null;
}
