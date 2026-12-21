'use client';
// The "Đơn hàng" tab of Phase 2: the customer's own treatment orders, product orders and payments
// with the server's total spend, split into three sub-tabs. With the flag off or loading no orders
// or payments endpoint is called. Points, tier and saved stay empty ("—") until those exist.
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { orderDate, useMyOrders, useMyPayments, type OrderTab } from '../lib/portal/billing';
import { ME_KEY, isUnauthenticated, useMe } from '../lib/portal/booking';
import { useFeatures } from '../lib/portal/features';
import { PUBLIC_KEYS, formatVnd, publicErrorKind } from '../lib/portal/public';
import { UnavailableNotice } from './customer-shell';
import { GuestTab } from './guest-tab';

function Loading() {
  return (
    <div aria-label={t('phase2.loading')} className="khach-skeleton" role="status">
      <div aria-hidden="true" className="khach-skeleton-block" />
    </div>
  );
}

function ErrorCard({ error, onRetry }: Readonly<{ error: unknown; onRetry: () => void }>) {
  const kind = publicErrorKind(error);
  let key: 'errors.generic' | 'errors.network' | 'errors.rateLimited' = 'errors.generic';
  if (kind === 'network') key = 'errors.network';
  else if (kind === 'rateLimited') key = 'errors.rateLimited';
  return (
    <section className="khach-card" role="alert">
      <p>
        <strong>{t(key)}</strong>
      </p>
      <button className="khach-action" onClick={onRetry} type="button">
        {t('errors.retry')}
      </button>
    </section>
  );
}

interface Paged {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => unknown;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => unknown;
}

function ListState({
  query,
  empty,
  count,
  children,
}: Readonly<{ query: Paged; empty: string; count: number; children: ReactNode }>) {
  if (query.isPending) return <Loading />;
  if (query.isError) return <ErrorCard error={query.error} onRetry={() => void query.refetch()} />;
  if (count === 0) {
    return (
      <div className="khach-card">
        <p>{empty}</p>
      </div>
    );
  }
  return (
    <>
      {children}
      {query.hasNextPage ? (
        <button
          className="khach-action"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
          type="button"
        >
          {t('appointments.more')}
        </button>
      ) : null}
    </>
  );
}

function OrderRows({
  tab,
  query,
}: Readonly<{ tab: OrderTab; query: ReturnType<typeof useMyOrders> }>) {
  const items = (query.data?.pages ?? []).flatMap((page) => page.items);
  return (
    <ListState
      count={items.length}
      empty={t(tab === 'product' ? 'phase2.productsEmpty' : 'phase2.packagesEmpty')}
      query={query}
    >
      <ul className="khach-list">
        {items.map((order) => {
          const lines = order.items.filter((line) =>
            tab === 'product' ? line.kind === 'product' : line.kind !== 'product',
          );
          const total =
            lines.length > 0
              ? lines.reduce((sum, line) => sum + line.unitPriceVnd * line.quantity, 0)
              : order.totalVnd;
          return (
            <li className="khach-row" key={order.id}>
              <div>
                <p>
                  {orderDate(order.createdAt)} · {order.branchName}
                </p>
                <ul>
                  {lines.map((line) => {
                    const fallback =
                      line.kind === 'package'
                        ? 'orders.packageLine'
                        : line.kind === 'product'
                          ? 'orders.productLine'
                          : 'orders.serviceLine';
                    return (
                      <li key={line.id}>
                        {line.name ?? t(fallback)} {formatVnd(line.unitPriceVnd)}
                        {line.quantity > 1 ? ` × ${line.quantity}` : ''}
                      </li>
                    );
                  })}
                </ul>
                {order.status === 'cancelled' ? (
                  <span className="khach-badge khach-tone-warn">{t('orders.cancelled')}</span>
                ) : null}
              </div>
              <p className="khach-row-price">{formatVnd(total)}</p>
            </li>
          );
        })}
      </ul>
    </ListState>
  );
}

function PaymentRows({ query }: Readonly<{ query: ReturnType<typeof useMyPayments> }>) {
  const items = (query.data?.pages ?? []).flatMap((page) => page.items);
  return (
    <ListState count={items.length} empty={t('orders.paymentsEmpty')} query={query}>
      <ul className="khach-list">
        {items.map((pay) => {
          const reversal = pay.kind === 'reversal';
          return (
            <li className="khach-row" key={pay.id}>
              <div>
                <p>{reversal ? t('orders.reversal') : t(`orders.method.${pay.method}`)}</p>
                <p>
                  {orderDate(pay.createdAt)} · {pay.branchName}
                </p>
                {pay.reversed ? (
                  <span className="khach-badge khach-tone-done">{t('orders.reversed')}</span>
                ) : null}
              </div>
              <p className={reversal ? 'khach-money khach-money-neg' : 'khach-money'}>
                {formatVnd(reversal ? -pay.amountVnd : pay.amountVnd)}
              </p>
            </li>
          );
        })}
      </ul>
    </ListState>
  );
}

type OrdersPane = OrderTab | 'payment';

function OrdersLedger() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<OrdersPane>('treatment');
  const orderTab: OrderTab = tab === 'product' ? 'product' : 'treatment';
  const orders = useMyOrders(orderTab);
  const payments = useMyPayments(tab === 'payment');
  const failure = orders.error ?? (tab === 'payment' ? payments.error : undefined);
  const unauthenticated = isUnauthenticated(failure);
  const errorKind = failure ? publicErrorKind(failure) : null;

  useEffect(() => {
    if (unauthenticated) void queryClient.resetQueries({ queryKey: ME_KEY, exact: true });
  }, [unauthenticated, queryClient]);
  useEffect(() => {
    if (errorKind === 'notFound') {
      void queryClient.invalidateQueries({ queryKey: PUBLIC_KEYS.home });
    }
  }, [errorKind, queryClient]);

  if (errorKind === 'unavailable') return <UnavailableNotice />;

  const total = orders.data?.pages[0]?.totalSpentVnd;
  return (
    <>
      <section
        aria-label={t('phase2.ordersTotal')}
        className="khach-card khach-summary khach-summary-single"
      >
        <dl>
          <div>
            <dt>{t('phase2.ordersTotal')}</dt>
            <dd>{total === undefined ? t('phase2.none') : formatVnd(total)}</dd>
          </div>
        </dl>
      </section>
      <div aria-label={t('phase2.ordersFilter')} className="khach-chips" role="group">
        {(
          [
            ['treatment', 'phase2.ordersPackages'],
            ['product', 'phase2.ordersProducts'],
            ['payment', 'phase2.ordersPayments'],
          ] as const
        ).map(([value, label]) => (
          <button
            aria-pressed={tab === value}
            className="khach-chip"
            key={value}
            onClick={() => setTab(value)}
            type="button"
          >
            {t(label)}
          </button>
        ))}
      </div>
      {tab === 'payment' ? (
        <PaymentRows query={payments} />
      ) : (
        <OrderRows query={orders} tab={tab} />
      )}
    </>
  );
}

function OrdersBody() {
  const me = useMe();

  if (me.isPending) return <Loading />;
  if (me.isError) {
    const status = (me.error as { status?: number }).status;
    if (isUnauthenticated(me.error) || status === 404) return <GuestTab tab="don-hang" />;
    return (
      <section className="khach-card" role="alert">
        <p>
          <strong>{t('errors.generic')}</strong>
        </p>
        <button className="khach-action" onClick={() => void me.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  }
  return <OrdersLedger />;
}

export function OrdersTab() {
  const f = useFeatures();
  if (f.pending) return <Loading />;
  if (!f.phase2) {
    return (
      <section className="khach-card">
        <p>
          <strong>{t('notFound.title')}</strong>
        </p>
        <p>{t('notFound.body')}</p>
        <Link className="khach-action" href="/">
          {t('notFound.back')}
        </Link>
      </section>
    );
  }
  return <OrdersBody />;
}

/** Member rows of the home page (phase c): tier, points, visits, saved, all empty. */
export function Phase2HomeRows() {
  return (
    <section aria-label={t('phase2.tier')} className="khach-card khach-summary">
      <p>
        {t('phase2.tier')}: {t('phase2.none')}
      </p>
      <dl>
        {(['points', 'visits', 'saved'] as const).map((key) => (
          <div key={key}>
            <dt>{t(`phase2.${key}`)}</dt>
            <dd>{t('phase2.none')}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function OffersEmpty() {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h2 className="khach-section-title" id={id}>
        {t('phase2.offers')}
      </h2>
      <div className="khach-card">
        <p>{t('phase2.offersEmpty')}</p>
      </div>
    </section>
  );
}
