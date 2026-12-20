'use client';
// S20-01b, S20-01c; invariants 2, 7: the "Đơn & thu" tab. Any failed read (403, 404, other) hides
// every amount: no partial or fake zero figures.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { CreateOrderDialog } from '@/components/billing/create-order-dialog';
import { OrderCard, PaymentList } from '@/components/billing/order-card';
import { PaymentDialog } from '@/components/billing/payment-dialog';
import { CancelOrderDialog, ReversePaymentDialog } from '@/components/billing/reason-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, useMe } from '@/lib/auth/use-me';
import {
  orderMoney,
  payableOrders,
  refundableOrderVnd,
  splitPayments,
  unpaidOrderCount,
  type CustomerOrder,
  type CustomerPayment,
} from '@/lib/billing/model';
import { useCustomerBilling, useCustomerOrders, useCustomerPayments } from '@/lib/billing/queries';
import { formatVnd } from '@/lib/booking/services';

type OpenDialog =
  | { kind: 'order' }
  | { kind: 'payment'; orderId: string | null; suggestedVnd: number }
  | { kind: 'cancel'; order: CustomerOrder; refundableVnd: number }
  | { kind: 'reverse'; payment: CustomerPayment };

export function BillingTab({
  customerId,
  customerName,
}: Readonly<{ customerId: string; customerName: string }>) {
  const t = useTranslations('customers.billing');
  const me = useMe();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const summary = useCustomerBilling(customerId);
  const orders = useCustomerOrders(customerId);
  const payments = useCustomerPayments(customerId);

  if (summary.isError || orders.isError || payments.isError) {
    return (
      <Notice tone="danger" live>
        <p className="font-medium">{t('loadError')}</p>
        <Button
          variant="outline"
          className="mt-2"
          onClick={() => {
            void summary.refetch();
            void orders.refetch();
            void payments.refetch();
          }}
        >
          {t('retry')}
        </Button>
      </Notice>
    );
  }
  if (!summary.data || !orders.data) {
    return (
      <div role="status" className="flex flex-col gap-3">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-20" />
        <Skeleton className="h-40" />
      </div>
    );
  }

  const list = orders.data.pages.flatMap((page) => page.items);
  const ledger = payments.data?.pages.flatMap((page) => page.items) ?? [];
  const { byOrder, general } = splitPayments(ledger);
  const payable = payableOrders(list, ledger, payments.complete);
  const remainingByOrder = new Map(
    list.map((order) => [
      order.id,
      Math.max(0, orderMoney(order, byOrder.get(order.id) ?? []).remainingVnd),
    ]),
  );
  const unpaid = unpaidOrderCount(list, ledger, {
    orders: !orders.hasNextPage,
    payments: payments.complete,
  });
  const { debtVnd, creditVnd } = summary.data;
  // Display only: the API checks each write again.
  const canPay = me.data !== undefined && can(me.data, 'customer.payment');
  const pay = (orderId: string | null, suggestedVnd: number) =>
    setDialog({ kind: 'payment', orderId, suggestedVnd });
  const canOrder = me.data !== undefined && can(me.data, 'customer.order');
  const reverse = canPay
    ? (payment: CustomerPayment) => setDialog({ kind: 'reverse', payment })
    : undefined;
  const createButton = canOrder ? (
    <Button onClick={() => setDialog({ kind: 'order' })}>{t('form.order.title')}</Button>
  ) : null;
  const empty = payments.complete && list.length === 0 && !orders.hasNextPage;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="flex flex-wrap items-baseline gap-2">
          <p className="text-lg font-semibold">
            {creditVnd > 0
              ? t('debt.credit', { amount: formatVnd(creditVnd) })
              : t('debt.current', { amount: formatVnd(debtVnd) })}
          </p>
          {creditVnd <= 0 && unpaid !== null && unpaid > 0 ? (
            <p className="text-sm text-ink-muted">{t('debt.unpaid', { count: unpaid })}</p>
          ) : null}
          {canPay ? (
            <Button
              variant="outline"
              className="ml-auto"
              aria-busy={!payments.complete}
              disabled={!payments.complete}
              onClick={() => pay(null, debtVnd)}
            >
              {t('order.pay')}
            </Button>
          ) : null}
        </CardContent>
      </Card>
      {!empty && createButton ? <div className="flex justify-end">{createButton}</div> : null}
      {list.map((order) => (
        <OrderCard
          key={order.id}
          order={order}
          linked={byOrder.get(order.id) ?? []}
          complete={payments.complete}
          onPay={canPay ? (suggestedVnd) => pay(order.id, suggestedVnd) : undefined}
          onCancel={
            canOrder
              ? () =>
                  setDialog({
                    kind: 'cancel',
                    order,
                    refundableVnd: payments.complete
                      ? refundableOrderVnd(byOrder.get(order.id) ?? [])
                      : 0,
                  })
              : undefined
          }
          onReverse={reverse}
        />
      ))}
      {orders.hasNextPage ? (
        <div className="flex justify-center">
          <Button
            variant="outline"
            aria-disabled={orders.isFetchingNextPage}
            onClick={() => void orders.fetchNextPage()}
          >
            {t('loadMore')}
          </Button>
        </div>
      ) : null}
      {payments.complete && general.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('payments.general')}</CardTitle>
          </CardHeader>
          <CardContent>
            <PaymentList payments={general} onReverse={reverse} />
          </CardContent>
        </Card>
      ) : null}
      {empty ? (
        <EmptyState title={t('emptyTitle')} description={t('empty')} actions={createButton} />
      ) : null}
      {dialog?.kind === 'order' ? (
        <CreateOrderDialog
          customerId={customerId}
          customerName={customerName}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'payment' ? (
        <PaymentDialog
          customerId={customerId}
          orders={payable}
          orderId={dialog.orderId}
          suggestedVnd={dialog.suggestedVnd}
          availableCreditVnd={summary.data.creditAvailableVnd ?? 0}
          remainingByOrder={remainingByOrder}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'cancel' ? (
        <CancelOrderDialog
          customerId={customerId}
          orderId={dialog.order.id}
          hasPackageLine={dialog.order.items.some((i) => i.kind === 'package')}
          refundableVnd={
            payments.complete
              ? refundableOrderVnd(byOrder.get(dialog.order.id) ?? [])
              : dialog.refundableVnd
          }
          canRefund={canPay}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'reverse' ? (
        <ReversePaymentDialog
          customerId={customerId}
          paymentId={dialog.payment.id}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </div>
  );
}
