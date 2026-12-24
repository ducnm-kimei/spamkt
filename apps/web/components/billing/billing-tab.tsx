'use client';
// S20-01b, S20-01c; invariants 2, 7: the "Đơn & thu" tab. Any failed read (403, 404, other) hides
// every amount: no partial or fake zero figures.
import type { Permission } from '@spamkt/shared';
import { useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslations } from 'use-intl';
import { BalanceCard } from '@/components/billing/balance-card';
import { CreateOrderDialog } from '@/components/billing/create-order-dialog';
import { OrderCard, PaymentList } from '@/components/billing/order-card';
import { OrderReturns } from '@/components/billing/order-returns';
import { PaymentDialog } from '@/components/billing/payment-dialog';
import { CancelOrderDialog, ReversePaymentDialog } from '@/components/billing/reason-dialog';
import { ReturnOrderDialog } from '@/components/billing/return-order-dialog';
import { SellVoucherDialog } from '@/components/billing/sell-voucher-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, permissionCovers, useMe } from '@/lib/auth/use-me';
import {
  billingTotals,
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
  | { kind: 'voucher' }
  | {
      kind: 'payment';
      orderId: string | null;
      suggestedVnd: number;
      /** The fully paid order to correct, kept here because the lists reload while it is open. */
      correct?: CustomerOrder;
    }
  | { kind: 'cancel'; order: CustomerOrder; refundableVnd: number }
  | { kind: 'return'; order: CustomerOrder }
  | { kind: 'reverse'; payment: CustomerPayment };

/** The return dialog lives outside the content: when a dropped connection turns the content into its
 * load error, an unconfirmed return keeps its Idempotency-Key and can still be sent again. */
export function BillingTab(props: Readonly<{ customerId: string; customerName: string }>) {
  const me = useMe().data;
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const covers = (permission: Permission, branchId: string) =>
    me !== undefined && permissionCovers(me, permission, branchId);
  return (
    <>
      <BillingContent {...props} dialog={dialog} setDialog={setDialog} covers={covers} />
      {dialog?.kind === 'return' ? (
        <ReturnOrderDialog
          customerId={props.customerId}
          order={dialog.order}
          canRestock={
            covers('inventory.view', dialog.order.branchId) ||
            covers('inventory.manage', dialog.order.branchId)
          }
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}

function BillingContent({
  customerId,
  customerName,
  dialog,
  setDialog,
  covers,
}: Readonly<{
  customerId: string;
  customerName: string;
  dialog: OpenDialog | null;
  setDialog: Dispatch<SetStateAction<OpenDialog | null>>;
  covers: (permission: Permission, branchId: string) => boolean;
}>) {
  const t = useTranslations('customers.billing');
  const me = useMe();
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
  const totals = billingTotals(summary.data);
  // Display only: the API checks each write again.
  const canPay = me.data !== undefined && can(me.data, 'customer.payment');
  const pay = (orderId: string | null, suggestedVnd: number) =>
    setDialog({ kind: 'payment', orderId, suggestedVnd });
  const canOrder = me.data !== undefined && can(me.data, 'customer.order');
  const reverse = canPay
    ? (payment: CustomerPayment) => setDialog({ kind: 'reverse', payment })
    : undefined;
  const createButton = canOrder ? (
    <div className="flex flex-wrap justify-center gap-2">
      <Button variant="outline" onClick={() => setDialog({ kind: 'voucher' })}>
        {t('form.voucher.title')}
      </Button>
      <Button onClick={() => setDialog({ kind: 'order' })}>{t('form.order.title')}</Button>
    </div>
  ) : null;
  const empty = payments.complete && list.length === 0 && !orders.hasNextPage;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <dl aria-label={t('summary.label')} className="grid flex-1 grid-cols-2 gap-3">
              <div>
                <dt className="text-xs text-ink-muted">{t('summary.paid')}</dt>
                <dd className="text-lg font-semibold">{formatVnd(totals.paidVnd)}</dd>
              </div>
              <div>
                <dt className="text-xs text-ink-muted">{t('summary.remaining')}</dt>
                <dd className="text-lg font-semibold">{formatVnd(totals.remainingVnd)}</dd>
              </div>
            </dl>
            {canPay ? (
              <Button
                variant="outline"
                aria-busy={!payments.complete}
                disabled={!payments.complete}
                onClick={() => pay(null, summary.data.debtVnd)}
              >
                {t('order.pay')}
              </Button>
            ) : null}
          </div>
          <BalanceCard summary={summary.data} />
          {/* The server's debt nets cash credit only, never grants. */}
          {totals.remainingVnd > 0 && totals.cashCreditVnd > 0 && totals.netCreditVnd > 0 ? (
            <p className="text-sm text-ink-muted">
              {t('debt.creditAfterDebt', { amount: formatVnd(totals.netCreditVnd) })}
            </p>
          ) : null}
          {totals.remainingVnd > 0 && totals.cashCreditVnd > 0 && totals.netDebtVnd > 0 ? (
            <p className="text-sm text-ink-muted">
              {t('debt.netDebt', { amount: formatVnd(totals.netDebtVnd) })}
            </p>
          ) : null}
          {unpaid !== null && unpaid > 0 ? (
            <p className="text-sm text-ink-muted">{t('debt.unpaid', { count: unpaid })}</p>
          ) : null}
          <p className="text-xs text-ink-muted">{t('summary.hint')}</p>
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
          onCorrect={
            canPay
              ? () =>
                  setDialog({
                    kind: 'payment',
                    orderId: order.id,
                    suggestedVnd: 0,
                    correct: order,
                  })
              : undefined
          }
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
          onReturn={
            covers('customer.refund', order.branchId)
              ? () => setDialog({ kind: 'return', order })
              : undefined
          }
          onReverse={reverse}
          history={
            order.items.some((item) => item.kind === 'service' || item.kind === 'product')
              ? (titleId) => (
                  <OrderReturns customerId={customerId} order={order} titleId={titleId} />
                )
              : undefined
          }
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
      {dialog?.kind === 'voucher' ? (
        <SellVoucherDialog
          customerId={customerId}
          customerName={customerName}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'payment' ? (
        <PaymentDialog
          customerId={customerId}
          orders={dialog.correct ? [dialog.correct] : payable}
          orderId={dialog.orderId}
          suggestedVnd={dialog.suggestedVnd}
          correction={dialog.correct !== undefined}
          availableCreditVnd={totals.availableCreditVnd}
          cashCreditVnd={totals.cashCreditVnd}
          grants={summary.data.grants ?? []}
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
