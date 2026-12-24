'use client';
// S33-05c; invariant 2: the return history of one order, read only. Loads when it is opened.
import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { orderItemName } from '@/components/billing/order-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { billingDate, type CustomerOrder } from '@/lib/billing/model';
import { useOrderReturns } from '@/lib/billing/queries';
import { formatVnd } from '@/lib/booking/services';

export function OrderReturns({
  customerId,
  order,
  titleId,
}: Readonly<{
  customerId: string;
  order: CustomerOrder;
  /** The card title: tells the same-named buttons of two orders apart. */
  titleId: string;
}>) {
  const t = useTranslations('customers.billing.returns');
  const tOrder = useTranslations('customers.billing.order');
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const returns = useOrderReturns(customerId, order.id, open);
  const rows = returns.data?.pages.flatMap((page) => page.items) ?? [];
  const itemsById = new Map(order.items.map((item) => [item.id, item]));
  let body: ReactNode;
  if (returns.isError) {
    body = (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        <span>{t('loadError')}</span>
        <Button variant="outline" onClick={() => void returns.refetch()}>
          {t('retry')}
        </Button>
      </div>
    );
  } else if (!returns.data) {
    body = (
      <div role="status">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-12" />
      </div>
    );
  } else if (rows.length === 0) {
    body = <p className="text-sm text-ink-muted">{t('empty')}</p>;
  } else {
    // The server counts these over every return, so the first page is enough.
    const returned = new Map<string, number>(
      returns.data.pages[0]?.returned.map((line) => [line.orderItemId, line.quantity]),
    );
    body = (
      <>
        <ul className="flex flex-col gap-1 text-sm font-medium">
          {order.items.map((item) => {
            const count = returned.get(item.id);
            return count ? (
              <li key={item.id} className="break-words">
                {t('summary', {
                  name: orderItemName(item, tOrder),
                  returned: count,
                  quantity: item.quantity,
                })}
              </li>
            ) : null;
          })}
        </ul>
        <ul className="flex flex-col gap-2 text-sm">
          {rows.map((row) => {
            const item = itemsById.get(row.orderItemId);
            return (
              <li key={row.id} className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>{billingDate(row.createdAt)}</span>
                  <span className="min-w-0 break-words">
                    {item ? orderItemName(item, tOrder) : tOrder('service')}
                  </span>
                  <span>{tOrder('quantity', { count: row.quantity })}</span>
                  <span className="font-semibold">{formatVnd(row.valueVnd)}</span>
                  {row.handling ? <Badge>{t(`handling.${row.handling}`)}</Badge> : null}
                  {row.actorName ? <span className="text-ink-muted">{row.actorName}</span> : null}
                </div>
                {row.reason ? (
                  <p className="break-words text-ink-muted">
                    {t('reason', { reason: row.reason })}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      </>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <Button
        variant="ghost"
        className="self-start"
        aria-expanded={open}
        aria-controls={panelId}
        aria-describedby={titleId}
        onClick={() => setOpen((value) => !value)}
      >
        {t('toggle')}
      </Button>
      <div id={panelId} hidden={!open} className="flex flex-col gap-2">
        {open ? body : null}
        {open && !returns.isError && returns.hasNextPage ? (
          <Button
            variant="outline"
            className="self-start"
            aria-disabled={returns.isFetchingNextPage}
            onClick={() => void returns.fetchNextPage()}
          >
            {t('more')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
