'use client';
// S25-05h; invariants 2, 7: the recent orders of the chosen branch with date and employee filters.
// Display only: the API checks customer.order and scope and masks every phone (none is shown here).
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { SELECT_CLASS } from '@/components/customers/custom-field-input';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { customerLabel } from '@/lib/appointments/customer-label';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';
import { cn } from '@/lib/utils';
import { orderNo } from '@/lib/billing/model';
import { formatVnd } from '@/lib/booking/services';
import {
  NO_FILTERS,
  filtersInvalid,
  itemSummary,
  orderTime,
  useBranchOrders,
  type OrderFilters,
} from '@/lib/retail/orders';

const STAFF_LIMIT = 100;
const MINE = 'mine';
const INPUT_CLASS = cn(SELECT_CLASS, 'w-auto');

function useStaffOptions(branchId: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: ['retail', 'staff', branchId],
    retry: false,
    enabled,
    queryFn: () =>
      unwrap(
        session
          .api()
          .GET('/users', { params: { query: { status: 'active', limit: STAFF_LIMIT, branchId } } }),
      ),
    select: (data) => data.items.map(({ id, fullName }) => ({ id, fullName })),
  });
}

export function RecentOrders({
  me,
  branchId,
  active,
}: Readonly<{ me: Me; branchId: string; active: boolean }>) {
  const t = useTranslations('retail.recent');
  const ids = { from: useId(), to: useId(), staff: useId() };
  const [filters, setFilters] = useState<OrderFilters>(NO_FILTERS);
  const invalid = filtersInvalid(filters);
  // GET /orders needs customer.view: without it nothing is fetched and a specific notice shows.
  const canView = can(me, 'customer.view');
  const orders = useBranchOrders({ branchId, filters, enabled: active && canView });
  const staff = useStaffOptions(branchId, active && can(me, 'user.manage'));
  const rows = useMemo(() => orders.data?.pages.flatMap((page) => page.items) ?? [], [orders.data]);

  const staffValue =
    filters.createdBy === '' ? '' : filters.createdBy === me.user.id ? MINE : filters.createdBy;
  const filtered = filters.from !== '' || filters.to !== '' || filters.createdBy !== '';

  if (!canView) {
    return (
      <section aria-label={t('list')} className="flex flex-col gap-4">
        <Notice tone="info">{t('noView')}</Notice>
      </section>
    );
  }

  return (
    <section aria-label={t('list')} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.from} className="text-sm font-medium">
            {t('from')}
          </label>
          <input
            id={ids.from}
            type="date"
            className={INPUT_CLASS}
            value={filters.from}
            onChange={(e) => setFilters({ ...filters, from: e.target.value })}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.to} className="text-sm font-medium">
            {t('to')}
          </label>
          <input
            id={ids.to}
            type="date"
            className={INPUT_CLASS}
            value={filters.to}
            onChange={(e) => setFilters({ ...filters, to: e.target.value })}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.staff} className="text-sm font-medium">
            {t('employee')}
          </label>
          <select
            id={ids.staff}
            className={INPUT_CLASS}
            value={staffValue}
            onChange={(e) => {
              const v = e.target.value;
              setFilters({ ...filters, createdBy: v === MINE ? me.user.id : v });
            }}
          >
            <option value="">{t('all')}</option>
            <option value={MINE}>{t('mine')}</option>
            {(staff.data ?? [])
              .filter((s) => s.id !== me.user.id)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.fullName}
                </option>
              ))}
          </select>
        </div>
        {filtered ? (
          <Button variant="outline" className="min-h-11" onClick={() => setFilters(NO_FILTERS)}>
            {t('clear')}
          </Button>
        ) : null}
      </div>

      {invalid ? (
        <Notice tone="danger" live>
          {t('invalidRange')}
        </Notice>
      ) : orders.isPending ? (
        <Skeleton role="status" aria-label={t('loading')} className="h-24 w-full" />
      ) : orders.isError ? (
        <Notice tone="danger">
          <div className="flex flex-col gap-2">
            <span>{t('error')}</span>
            <Button
              variant="outline"
              className="min-h-11 w-fit"
              onClick={() => void orders.refetch()}
            >
              {t('retry')}
            </Button>
          </div>
        </Notice>
      ) : rows.length === 0 ? (
        <EmptyState title={t('empty')} description={t('emptyHint')} />
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-line rounded-control border border-line">
            {rows.map((order) => {
              const summary = itemSummary(order);
              return (
                <li key={order.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 p-3">
                  <span className="font-semibold">{orderNo(order.id)}</span>
                  <Link
                    href={`/khach-hang/${order.customerId}`}
                    className="min-h-11 content-center text-brand underline"
                  >
                    {customerLabel(order.customerName, t('unnamed'))}
                  </Link>
                  <span className="text-sm text-ink-muted">{orderTime(order.createdAt)}</span>
                  <span className="text-sm text-ink-muted">
                    {order.createdByName ?? t('unknownStaff')}
                  </span>
                  <span className="min-w-0 flex-1 text-sm">
                    {summary.names.join(', ')}
                    {summary.more > 0 ? ` ${t('moreItems', { count: summary.more })}` : ''}
                  </span>
                  {order.status === 'cancelled' ? (
                    <Badge tone="danger">{t('cancelled')}</Badge>
                  ) : null}
                  <span className="font-semibold">{formatVnd(order.totalVnd)}</span>
                </li>
              );
            })}
          </ul>
          {orders.hasNextPage ? (
            <Button
              variant="outline"
              className="min-h-11 w-fit"
              disabled={orders.isFetchingNextPage}
              onClick={() => void orders.fetchNextPage()}
            >
              {t('more')}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
