'use client';
// S20-01b; invariants 2, 7: the read-only "Đơn & thu" tab. Any failed read (403, 404, other) hides
// every amount: no partial or fake zero figures.
import { useTranslations } from 'use-intl';
import { OrderCard, PaymentList } from '@/components/billing/order-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { splitPayments, unpaidOrderCount } from '@/lib/billing/model';
import { useCustomerBilling, useCustomerOrders, useCustomerPayments } from '@/lib/billing/queries';
import { formatVnd } from '@/lib/booking/services';

export function BillingTab({ customerId }: Readonly<{ customerId: string }>) {
  const t = useTranslations('customers.billing');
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
  const unpaid = unpaidOrderCount(list, ledger, {
    orders: !orders.hasNextPage,
    payments: payments.complete,
  });
  const { debtVnd, creditVnd } = summary.data;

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
        </CardContent>
      </Card>
      {list.map((order) => (
        <OrderCard
          key={order.id}
          order={order}
          linked={byOrder.get(order.id) ?? []}
          complete={payments.complete}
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
            <PaymentList payments={general} />
          </CardContent>
        </Card>
      ) : null}
      {payments.complete && list.length === 0 && !orders.hasNextPage ? (
        <EmptyState title={t('emptyTitle')} description={t('empty')} />
      ) : null}
    </div>
  );
}
