'use client';
// S20-01b: one order with its linked payment history, and the payment list it shares with the
// general payments. Until every payment page is read no sum is shown, never a 0.
import { useId, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatVnd } from '@/lib/booking/services';
import {
  billingDate,
  canReverse,
  orderMoney,
  orderNo,
  orderPaymentState,
  returnableItems,
  type CustomerOrder,
  type CustomerPayment,
} from '@/lib/billing/model';

/** The frozen name of an order line, or the label of its kind. */
export function orderItemName(
  item: CustomerOrder['items'][number],
  t: ReturnType<typeof useTranslations<'customers.billing.order'>>,
): string {
  switch (item.kind) {
    case 'package':
      return item.packageTitle ?? t('package');
    case 'voucher':
      return item.voucherName ?? t('voucher');
    case 'product':
      return item.productName ?? t('product');
    default:
      return item.serviceName ?? t('service');
  }
}

export function PaymentList({
  payments,
  onReverse,
}: Readonly<{
  payments: readonly CustomerPayment[];
  /** Absent without `customer.payment`. */
  onReverse?: (payment: CustomerPayment) => void;
}>) {
  const t = useTranslations('customers.billing.payments');
  const baseId = useId();
  return (
    <ul className="flex flex-col gap-2 text-sm">
      {payments.map((payment) => {
        const reversal = payment.kind === 'reversal';
        return (
          <li key={payment.id} className="flex flex-col gap-1">
            <div
              id={`${baseId}-${payment.id}`}
              className="flex flex-wrap items-center gap-x-2 gap-y-1"
            >
              <span>{billingDate(payment.createdAt)}</span>
              {reversal ? <Badge tone="warning">{t('reversal')}</Badge> : null}
              <span>{t(`method.${payment.method}`)}</span>
              <span className="font-semibold">
                {reversal ? '−' : ''}
                {formatVnd(payment.amountVnd)}
              </span>
              {payment.actorName ? (
                <span className="text-ink-muted">{payment.actorName}</span>
              ) : null}
              <span className="text-ink-muted">{payment.branchName}</span>
              {payment.reversed ? <Badge>{t('reversed')}</Badge> : null}
            </div>
            {reversal && payment.reason ? (
              <p className="break-words text-ink-muted">
                {t('reason', { reason: payment.reason })}
              </p>
            ) : null}
            {onReverse && canReverse(payment) ? (
              <Button
                variant="outline"
                className="self-start"
                aria-describedby={`${baseId}-${payment.id}`}
                onClick={() => onReverse(payment)}
              >
                {t('reverse')}
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function OrderCard({
  order,
  linked,
  complete,
  onPay,
  onCorrect,
  onCancel,
  onReturn,
  onReverse,
  history,
}: Readonly<{
  order: CustomerOrder;
  linked: readonly CustomerPayment[];
  complete: boolean;
  /** Absent without `customer.payment`. Gets the amount to suggest, 0 while unknown. */
  onPay?: (suggestedVnd: number) => void;
  /** Absent without `customer.payment`. */
  onCorrect?: () => void;
  /** Absent without `customer.order`. */
  onCancel?: () => void;
  /** Absent without `customer.refund` at the branch of the order. */
  onReturn?: () => void;
  onReverse?: (payment: CustomerPayment) => void;
  /** The return history, last in the card. Gets the id of the card title. */
  history?: (titleId: string) => ReactNode;
}>) {
  const t = useTranslations('customers.billing.order');
  const terms = useTranslations('customers.billing.voucherTerms');
  const titleId = useId();
  const loadingId = useId();
  const active = order.status === 'active';
  const remaining = complete ? orderMoney(order, linked).remainingVnd : null;
  const payable = remaining === null || remaining > 0;
  // A mistyped payment is fixed by recording the right one first, then reversing the wrong one.
  const canCorrect =
    onCorrect !== undefined &&
    active &&
    remaining !== null &&
    remaining <= 0 &&
    linked.some(canReverse);
  // The server refuses a return until the order is paid in full.
  const returnable =
    onReturn !== undefined && active && remaining !== null && returnableItems(order).length > 0;
  const canReturn = returnable && remaining <= 0;
  // Display only: the server grants the balance once a voucher order is paid in full.
  const awaitingGrant =
    active && remaining !== null && remaining > 0 && order.items.some((i) => i.kind === 'voucher');
  return (
    <Card role="group" aria-labelledby={titleId}>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle id={titleId} className="text-base break-words">
          {t('title', {
            no: orderNo(order.id),
            date: billingDate(order.createdAt),
            branch: order.branchName,
          })}
        </CardTitle>
        <Badge tone={active ? 'success' : 'neutral'}>{t(`status.${order.status}`)}</Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ul className="flex flex-col gap-1">
          {order.items.map((item) => (
            <li key={item.id} className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="flex min-w-0 flex-wrap items-center gap-2 break-words">
                  <span className="min-w-0 break-words">{orderItemName(item, t)}</span>
                  {item.quantity > 1 ? (
                    <span className="text-ink-muted">
                      {t('quantity', { count: item.quantity })}
                    </span>
                  ) : null}
                  {item.kind === 'package' ? <Badge tone="brand">{t('package')}</Badge> : null}
                  {item.kind === 'voucher' ? <Badge tone="brand">{t('voucher')}</Badge> : null}
                </span>
                {item.kind === 'voucher' && item.faceValueVnd !== null ? (
                  <span className="text-xs text-ink-muted">
                    {terms('faceValue', { amount: formatVnd(item.faceValueVnd) })}
                    {' · '}
                    {item.validDays === null
                      ? terms('noExpiry')
                      : terms('validDays', { days: item.validDays })}
                  </span>
                ) : null}
              </div>
              <span className="shrink-0">
                {formatVnd(
                  item.quantity > 1 ? item.unitPriceVnd * item.quantity : item.unitPriceVnd,
                )}
              </span>
            </li>
          ))}
        </ul>
        {awaitingGrant ? <p className="text-sm text-ink-muted">{t('awaitingGrant')}</p> : null}
        {!active && order.cancelReason ? (
          <p className="text-sm break-words text-ink-muted">
            {t('cancelReason', { reason: order.cancelReason })}
          </p>
        ) : null}
        {complete ? (
          <OrderMoney order={order} linked={linked} onReverse={onReverse} />
        ) : (
          <div role="status" id={loadingId}>
            <span className="sr-only">{t('paymentsLoading')}</span>
            <Skeleton className="h-10" />
          </div>
        )}
        {returnable && !canReturn ? (
          <p className="text-sm text-ink-muted">{t('returnUnpaid')}</p>
        ) : null}
        {active && ((onPay && payable) || canCorrect || canReturn || onCancel) ? (
          <div className="flex flex-wrap gap-2">
            {onPay && payable ? (
              <Button
                variant="outline"
                aria-describedby={complete ? undefined : loadingId}
                aria-busy={!complete}
                disabled={!complete}
                onClick={() => onPay(remaining ?? 0)}
              >
                {t('pay')}
              </Button>
            ) : null}
            {canCorrect ? (
              <Button variant="outline" aria-describedby={titleId} onClick={onCorrect}>
                {t('correct')}
              </Button>
            ) : null}
            {canReturn ? (
              <Button variant="outline" aria-describedby={titleId} onClick={onReturn}>
                {t('return')}
              </Button>
            ) : null}
            {onCancel ? (
              <Button
                variant="outline"
                aria-describedby={complete ? titleId : `${titleId} ${loadingId}`}
                aria-busy={!complete}
                disabled={!complete}
                onClick={onCancel}
              >
                {t('cancel')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {history?.(titleId)}
      </CardContent>
    </Card>
  );
}

function OrderMoney({
  order,
  linked,
  onReverse,
}: Readonly<{
  order: CustomerOrder;
  linked: readonly CustomerPayment[];
  onReverse?: (payment: CustomerPayment) => void;
}>) {
  const t = useTranslations('customers.billing.order');
  const { collectedVnd, remainingVnd } = orderMoney(order, linked);
  const state = orderPaymentState(order, linked);
  const active = state !== 'cancelled';
  return (
    <div className="flex flex-col gap-2 border-t border-line pt-3">
      {linked.length > 0 ? <PaymentList payments={linked} onReverse={onReverse} /> : null}
      {state !== 'cancelled' ? (
        <div>
          <Badge tone={state === 'paid' || state === 'overpaid' ? 'success' : 'warning'}>
            {t(`paymentState.${state}`)}
          </Badge>
        </div>
      ) : null}
      <p className="flex flex-wrap justify-between gap-2 font-semibold">
        <span>
          {active
            ? t('paidLabel', { amount: formatVnd(collectedVnd) })
            : t('collected', { amount: formatVnd(collectedVnd) })}
        </span>
        {active ? (
          <span>
            {remainingVnd < 0
              ? t('overpaid', { amount: formatVnd(-remainingVnd) })
              : t('remaining', { amount: formatVnd(remainingVnd) })}
          </span>
        ) : null}
      </p>
      <p className="text-xs text-ink-muted">{t('linkedHint')}</p>
    </div>
  );
}
