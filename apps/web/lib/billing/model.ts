// S20-01b: pure helpers of the "Đơn & thu" tab. Money sums come from `@spamkt/shared`.
import { DISPLAY_TIME_ZONE, netCollectedVnd } from '@spamkt/shared';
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
  const collectedVnd = netCollectedVnd(linked);
  return { collectedVnd, remainingVnd: order.totalVnd - collectedVnd };
}

/** Null when it cannot be told: something not loaded, or general money not tied to any order. */
export function unpaidOrderCount(
  orders: readonly CustomerOrder[],
  payments: readonly CustomerPayment[],
  loaded: { orders: boolean; payments: boolean },
): number | null {
  if (!loaded.orders || !loaded.payments) return null;
  const { byOrder, general } = splitPayments(payments);
  if (netCollectedVnd(general) !== 0) return null;
  return orders.filter(
    (order) =>
      order.status === 'active' && orderMoney(order, byOrder.get(order.id) ?? []).remainingVnd > 0,
  ).length;
}

export const canReverse = (payment: CustomerPayment) =>
  payment.kind === 'payment' && !payment.reversed;
