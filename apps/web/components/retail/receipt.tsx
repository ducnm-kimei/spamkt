'use client';
// S25-05g: receipt of a created retail order. The order exists in `done` and `payFailed`; a failed
// payment is never retried automatically, only by the explicit button.
import Link from 'next/link';
import { useEffect, useRef } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { billingDate, orderNo } from '@/lib/billing/model';
import { formatVnd } from '@/lib/booking/services';
import type { SaleState } from '@/lib/retail/mutations';
import type { PaymentMethod } from './checkout-bar';

export function Receipt({
  state,
  method,
  canPay,
  customerId,
  pending,
  onRetryPay,
  onAgain,
}: Readonly<{
  state: Extract<SaleState, { phase: 'done' | 'payFailed' }>;
  method: PaymentMethod;
  canPay: boolean;
  customerId: string;
  pending: boolean;
  onRetryPay: (method: PaymentMethod) => void;
  onAgain: () => void;
}>) {
  const t = useTranslations('retail.receipt');
  const tCheckout = useTranslations('retail.checkout');
  const headingRef = useRef<HTMLHeadingElement>(null);
  const order = state.order;

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <section className="flex flex-col gap-4 rounded-card border border-line bg-surface-raised p-4">
      <div className="flex flex-col gap-1">
        <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold text-ink outline-none">
          {t('title')}
        </h2>
        <p className="font-medium text-ink">{t('order', { no: orderNo(order.id) })}</p>
        <p className="text-sm text-ink-muted">
          {t('meta', { branch: order.branchName, date: billingDate(order.createdAt) })}
        </p>
      </div>
      <ul className="flex flex-col gap-2">
        {order.items.map((item) => (
          <li key={item.id} className="flex items-start justify-between gap-2 text-sm text-ink">
            <span className="min-w-0">
              {item.productName ?? item.serviceName ?? item.packageTitle}
              {item.quantity > 1 ? ` x ${item.quantity}` : ''}
            </span>
            <span className="shrink-0">{formatVnd(item.unitPriceVnd)}</span>
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-between border-t border-line pt-3 text-base font-semibold text-ink">
        <span>{formatVnd(order.totalVnd)}</span>
      </div>
      {state.phase === 'done' && state.paid ? (
        <Notice tone="success">
          {t('paid', { amount: formatVnd(order.totalVnd), method: tCheckout(method) })}
        </Notice>
      ) : null}
      {state.phase === 'done' && !state.paid ? (
        <div className="flex flex-col gap-2">
          <Notice tone="info">{t('unpaid')}</Notice>
          {canPay ? (
            <Link
              href={`/khach-hang/${customerId}`}
              className="inline-flex min-h-11 min-w-11 w-fit items-center text-sm font-semibold text-brand underline-offset-4 hover:underline"
            >
              {t('openProfile')}
            </Link>
          ) : null}
        </div>
      ) : null}
      {state.phase === 'payFailed' ? (
        <div className="flex flex-col gap-2">
          <Notice tone="warning" live>
            {t('payFailed')}
          </Notice>
          <div>
            <Button
              className="min-h-11 min-w-11"
              disabled={pending}
              onClick={() => onRetryPay(method)}
            >
              {t('retryPay')}
            </Button>
          </div>
        </div>
      ) : null}
      <div>
        <Button variant="outline" className="min-h-11 min-w-11" onClick={onAgain}>
          {t('again')}
        </Button>
      </div>
    </section>
  );
}
