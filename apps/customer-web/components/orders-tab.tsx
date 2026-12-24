'use client';
// The "Đơn hàng" tab of Phase 2: the customer's own treatment history (purchased packages and done
// single services), retail product orders, payment tree per order, payment history and balance
// history. With the flag off or loading no orders, history, payments or balance endpoint is called.
// Points, tier and saved stay empty ("—") until those exist.
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import {
  orderDate,
  useMyBalanceHistory,
  useMyOrders,
  useMyPayments,
  useMyTreatmentHistory,
  type MyBalanceEntry,
  type MyOrder,
  type OrderTab,
} from '../lib/portal/billing';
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

function lineFallback(kind: 'service' | 'package' | 'product' | 'voucher') {
  return kind === 'package'
    ? 'orders.packageLine'
    : kind === 'product'
      ? 'orders.productLine'
      : kind === 'voucher'
        ? 'orders.voucherLine'
        : 'orders.serviceLine';
}

function lineText(
  line: {
    name: string | null;
    kind: 'service' | 'package' | 'product' | 'voucher';
    quantity: number;
  },
  unitPriceVnd?: number,
) {
  const name = line.name ?? t(lineFallback(line.kind));
  const price = unitPriceVnd === undefined ? '' : ` ${formatVnd(unitPriceVnd)}`;
  return `${name}${price}${line.quantity > 1 ? ` × ${line.quantity}` : ''}`;
}

function EntryTitle({
  entry,
}: Readonly<{
  entry: NonNullable<
    ReturnType<typeof useMyTreatmentHistory>['data']
  >['pages'][number]['items'][number];
}>) {
  const name =
    entry.name ?? t(entry.kind === 'package' ? 'orders.packageLine' : 'orders.serviceLine');
  const price = entry.priceVnd === null ? '' : ` ${formatVnd(entry.priceVnd)}`;
  return entry.packageId === null ? (
    <>
      {name}
      {price}
    </>
  ) : (
    <Link className="khach-row-link" href={`/lieu-trinh/${entry.packageId}`}>
      {name}
      {price}
    </Link>
  );
}

function TreatmentRows({ query }: Readonly<{ query: ReturnType<typeof useMyTreatmentHistory> }>) {
  const items = (query.data?.pages ?? []).flatMap((page) => page.items);
  return (
    <ListState count={items.length} empty={t('orders.treatmentEmpty')} query={query}>
      <ul className="khach-list">
        {items.map((entry) => (
          <li className="khach-row" key={entry.id}>
            <div className="khach-row-head">
              <div>
                <p>
                  <EntryTitle entry={entry} />
                </p>
                <p>
                  {orderDate(entry.at)} · {entry.branchName}
                </p>
                {entry.packageId !== null && <p>{t('orders.viewUsage')}</p>}
              </div>
            </div>
            <div className="khach-badges">
              {entry.kind === 'appointment' ? (
                <span className="khach-badge khach-tone-done">{t('orders.appointmentDone')}</span>
              ) : null}
              {entry.status === 'cancelled' ? (
                <span className="khach-badge khach-tone-warn">{t('orders.cancelled')}</span>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </ListState>
  );
}

function ProductRows({ query }: Readonly<{ query: ReturnType<typeof useMyOrders> }>) {
  const items = (query.data?.pages ?? []).flatMap((page) => page.items);
  return (
    <ListState count={items.length} empty={t('phase2.productsEmpty')} query={query}>
      <ul className="khach-list">
        {items.map((order) => {
          const lines = order.items.filter((line) => line.kind === 'product');
          const total = lines.reduce((sum, line) => sum + line.unitPriceVnd * line.quantity, 0);
          return (
            <li className="khach-row" key={order.id}>
              <div className="khach-row-head">
                <div>
                  <p>
                    {orderDate(order.createdAt)} · {order.branchName}
                  </p>
                  <ul className="khach-order-lines">
                    {lines.map((line) => (
                      <li key={line.id}>{lineText(line, line.unitPriceVnd)}</li>
                    ))}
                  </ul>
                </div>
                <p className="khach-row-price">{formatVnd(total)}</p>
              </div>
              {order.status === 'cancelled' ? (
                <span className="khach-badge khach-tone-warn">{t('orders.cancelled')}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </ListState>
  );
}

function PaymentLine({ pay }: Readonly<{ pay: MyOrder['payments'][number] }>) {
  const reversal = pay.kind === 'reversal';
  return (
    <li className="khach-tree-row">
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
}

function paymentState(order: MyOrder): 'unpaid' | 'partial' | 'paid' | 'overpaid' {
  if (order.remainingVnd < 0) return 'overpaid';
  if (order.remainingVnd === 0) return 'paid';
  return order.paidVnd > 0 ? 'partial' : 'unpaid';
}

function PaymentTree({ query }: Readonly<{ query: ReturnType<typeof useMyOrders> }>) {
  const items = (query.data?.pages ?? []).flatMap((page) => page.items);
  return (
    <ListState count={items.length} empty={t('orders.paymentsEmpty')} query={query}>
      <ul className="khach-list">
        {items.map((order) => {
          const state = paymentState(order);
          const active = order.status === 'active';
          return (
            <li className="khach-row" key={order.id}>
              <div className="khach-row-head">
                <div>
                  <p>
                    {orderDate(order.createdAt)} · {order.branchName}
                  </p>
                  <ul className="khach-order-lines">
                    {order.items.map((line) => (
                      <li key={line.id}>{lineText(line, line.unitPriceVnd)}</li>
                    ))}
                  </ul>
                </div>
                <p className="khach-row-price">{formatVnd(order.totalVnd)}</p>
              </div>
              <div className="khach-badges">
                {active ? (
                  <span
                    className={`khach-badge khach-tone-${
                      state === 'paid' ? 'ok' : state === 'partial' ? 'soon' : 'warn'
                    }`}
                  >
                    {t(`orders.paymentState.${state}`)}
                  </span>
                ) : (
                  <span className="khach-badge khach-tone-warn">{t('orders.cancelled')}</span>
                )}
              </div>
              <p>{t('orders.paymentPaid', { amount: formatVnd(order.paidVnd) })}</p>
              {active && order.remainingVnd > 0 ? (
                <p className="khach-row-price">
                  {t('orders.paymentRemaining', { amount: formatVnd(order.remainingVnd) })}
                </p>
              ) : null}
              {active && order.remainingVnd < 0 ? (
                <p className="khach-row-price">
                  {t('orders.paymentOverpaid', { amount: formatVnd(-order.remainingVnd) })}
                </p>
              ) : null}
              {order.payments.length > 0 ? (
                <ul className="khach-tree">
                  {order.payments.map((pay) => (
                    <PaymentLine key={pay.id} pay={pay} />
                  ))}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>
    </ListState>
  );
}

function PaymentRows({ query }: Readonly<{ query: ReturnType<typeof useMyPayments> }>) {
  // Payment history only lists money collected or returned (cash, transfer, card). Credit applied
  // from the customer's balance is shown in the order tree of the Thanh toán tab.
  const items = (query.data?.pages ?? [])
    .flatMap((page) => page.items)
    .filter((pay) => pay.kind !== 'credit');
  return (
    <ListState count={items.length} empty={t('orders.paymentHistoryEmpty')} query={query}>
      <ul className="khach-list">
        {items.map((pay) => {
          const reversal = pay.kind === 'reversal';
          const lines = pay.orderItems.map((line) => lineText(line)).join(', ');
          return (
            <li className="khach-row" key={pay.id}>
              <div className="khach-row-head">
                <div>
                  <p>{reversal ? t('orders.reversal') : t(`orders.method.${pay.method}`)}</p>
                  <p>
                    {orderDate(pay.createdAt)} · {pay.branchName}
                  </p>
                  {lines.length > 0 ? (
                    <p>{t('orders.forItems', { items: lines })}</p>
                  ) : pay.orderId === null ? (
                    <p>{t('orders.generalPayment')}</p>
                  ) : null}
                </div>
                <p className={reversal ? 'khach-money khach-money-neg' : 'khach-money'}>
                  {formatVnd(reversal ? -pay.amountVnd : pay.amountVnd)}
                </p>
              </div>
              {pay.reversed ? (
                <span className="khach-badge khach-tone-done">{t('orders.reversed')}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </ListState>
  );
}

function balanceTitle(entry: MyBalanceEntry): string {
  if (entry.kind === 'spend') return t('orders.balanceSpend');
  if (entry.kind === 'expired') return t('orders.balanceExpired');
  if (entry.kind === 'voided') return t('orders.balanceVoided');
  return t(`orders.balanceSource.${entry.source ?? 'adjustment'}`);
}

function BalanceRows({ query }: Readonly<{ query: ReturnType<typeof useMyBalanceHistory> }>) {
  const items = (query.data?.pages ?? []).flatMap((page) => page.items);
  return (
    <ListState count={items.length} empty={t('orders.balanceEmpty')} query={query}>
      <ul className="khach-list">
        {items.map((entry) => {
          // The API says the order was cancelled, not whether the spend was given back (a spend from
          // an expired or closed grant is not), so the amount is shown without a sign.
          const negative = entry.kind !== 'grant' && !entry.orderCancelled;
          return (
            <li className="khach-row" key={entry.id}>
              <div className="khach-row-head">
                <div>
                  <p>{balanceTitle(entry)}</p>
                  <p>
                    {orderDate(entry.at)} · {entry.branchName}
                  </p>
                  {entry.kind === 'grant' && entry.expiresOn !== null ? (
                    <p>
                      {t('orders.balanceExpiresOn', {
                        date: orderDate(`${entry.expiresOn}T00:00:00+07:00`),
                      })}
                    </p>
                  ) : null}
                </div>
                <p className={negative ? 'khach-money khach-money-neg' : 'khach-money'}>
                  {formatVnd(negative ? -entry.amountVnd : entry.amountVnd)}
                </p>
              </div>
              {entry.orderCancelled ? (
                <span className="khach-badge khach-tone-done">
                  {t('orders.balanceOrderCancelled')}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
      <p>{t('orders.balanceCashNote')}</p>
    </ListState>
  );
}

type OrdersPane = OrderTab | 'payment' | 'paymentHistory' | 'balanceHistory';

function OrdersLedger() {
  const queryClient = useQueryClient();
  const treatment = useMyTreatmentHistory();
  const [tab, setTab] = useState<OrdersPane>('treatment');
  const productOrders = useMyOrders('product', tab === 'product');
  const paymentOrders = useMyOrders(undefined, tab === 'payment');
  const payments = useMyPayments(tab === 'paymentHistory');
  const balanceHistory = useMyBalanceHistory(tab === 'balanceHistory');
  const activeQuery =
    tab === 'treatment'
      ? treatment
      : tab === 'product'
        ? productOrders
        : tab === 'payment'
          ? paymentOrders
          : tab === 'paymentHistory'
            ? payments
            : balanceHistory;
  const failure = activeQuery.error;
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

  const total =
    treatment.data?.pages[0]?.totalSpentVnd ??
    productOrders.data?.pages[0]?.totalSpentVnd ??
    paymentOrders.data?.pages[0]?.totalSpentVnd;
  const firstPageValue = (
    pick: (page: {
      creditAvailableVnd: number;
      cashCreditVnd: number;
      grantCreditVnd: number;
    }) => number | undefined,
  ) =>
    [treatment, productOrders, paymentOrders]
      .map((query) => {
        const page = query.data?.pages[0];
        return page === undefined ? undefined : pick(page);
      })
      .find((value) => value !== undefined);
  const balance = firstPageValue((page) => page.creditAvailableVnd);
  const cashCredit = firstPageValue((page) => page.cashCreditVnd);
  const grantCredit = firstPageValue((page) => page.grantCreditVnd);
  return (
    <>
      <section
        aria-label={t('phase2.ordersSummary')}
        className="khach-card khach-summary khach-summary-pair"
      >
        <dl>
          <div>
            <dt>{t('phase2.ordersTotal')}</dt>
            <dd>{total === undefined ? t('phase2.none') : formatVnd(total)}</dd>
          </div>
          <div>
            <dt>{t('phase2.ordersBalance')}</dt>
            <dd>{balance === undefined ? t('phase2.none') : formatVnd(balance)}</dd>
          </div>
        </dl>
        {grantCredit !== undefined && grantCredit > 0 ? (
          <p className="khach-summary-note">
            {t('phase2.ordersBalanceSplit', {
              cash: formatVnd(cashCredit ?? 0),
              grant: formatVnd(grantCredit),
            })}
          </p>
        ) : null}
      </section>
      <div aria-label={t('phase2.ordersFilter')} className="khach-chips" role="group">
        {(
          [
            ['treatment', 'phase2.ordersPackages'],
            ['product', 'phase2.ordersProducts'],
            ['payment', 'phase2.ordersPayments'],
            ['paymentHistory', 'phase2.ordersPaymentHistory'],
            ['balanceHistory', 'phase2.ordersBalanceHistory'],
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
      {tab === 'treatment' ? (
        <TreatmentRows query={treatment} />
      ) : tab === 'product' ? (
        <ProductRows query={productOrders} />
      ) : tab === 'payment' ? (
        <PaymentTree query={paymentOrders} />
      ) : tab === 'paymentHistory' ? (
        <PaymentRows query={payments} />
      ) : (
        <BalanceRows query={balanceHistory} />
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
