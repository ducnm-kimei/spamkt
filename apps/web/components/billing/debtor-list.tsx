'use client';
// S20-01d; US-CUS-19; invariants 2, 7: the "Đang nợ" view of the customer list. The API scopes the
// rows and masks the names; there is no phone, export or reminder here.
import { HandCoins } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { can, type Me } from '@/lib/auth/use-me';
import { useDebtors } from '@/lib/billing/queries';
import { formatVnd } from '@/lib/public-booking/model';

const SELECT_CLASS =
  'h-11 rounded-control border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

/** The report answers empty for an own-only scope, so the view is not offered to it. */
export function canSeeDebtors(me: Me): boolean {
  const report = me.permissions['report.view'];
  return (
    can(me, 'customer.view') && report !== undefined && (report.all || report.branchIds.length > 0)
  );
}

export function DebtorList({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('customers');
  const [branchId, setBranchId] = useState('');
  const list = useDebtors(branchId);
  const scope = me.permissions['report.view'];
  const branches = me.branches.filter(
    (branch) => scope?.all || scope?.branchIds.includes(branch.id),
  );
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const totals = list.data?.pages[0];

  return (
    <>
      <Card>
        <CardContent className="flex flex-col gap-4">
          {branches.length >= 2 ? (
            <select
              aria-label={t('debtors.branch')}
              value={branchId}
              onChange={(event) => setBranchId(event.target.value)}
              className={`${SELECT_CLASS} w-full sm:w-80`}
            >
              <option value="">{t('debtors.allBranches')}</option>
              {branches.map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name}
                </option>
              ))}
            </select>
          ) : null}
          {list.isPending ? (
            <div role="status" className="flex flex-col gap-3">
              <span className="sr-only">{t('debtors.loading')}</span>
              {[0, 1, 2].map((key) => (
                <Skeleton key={key} className="h-12" />
              ))}
            </div>
          ) : null}
          {list.isError ? (
            <Notice tone="danger" live>
              <p className="font-medium">{t('debtors.loadError')}</p>
              <Button variant="outline" className="mt-2" onClick={() => void list.refetch()}>
                {t('list.retry')}
              </Button>
            </Notice>
          ) : null}
          {!list.isError && totals?.count === 0 ? (
            <EmptyState
              as="h2"
              icon={HandCoins}
              title={t('debtors.emptyTitle')}
              description={t('debtors.empty')}
            />
          ) : null}
          {!list.isError && totals && items.length > 0 ? (
            <>
              <Table aria-label={t('debtors.aria')} stackOnPhone>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('debtors.columns.customer')}</TableHead>
                    <TableHead>{t('debtors.columns.debt')}</TableHead>
                    <TableHead>
                      <span className="sr-only">{t('debtors.view')}</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((item) => (
                    <TableRow key={item.customerId}>
                      <TableCell label={t('debtors.columns.customer')}>
                        <span className="font-medium break-words text-ink">
                          {item.name?.trim() || t('unnamed')}
                        </span>
                      </TableCell>
                      <TableCell label={t('debtors.columns.debt')}>
                        {formatVnd(item.debtVnd)}
                      </TableCell>
                      <TableCell>
                        <Link
                          href={`/khach-hang/${item.customerId}?tab=billing`}
                          className="inline-flex min-h-11 items-center font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                        >
                          {t('debtors.view')}
                        </Link>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <p className="font-medium text-ink">
                {t('debtors.footer', {
                  count: totals.count,
                  total: formatVnd(totals.totalDebtVnd),
                })}
              </p>
            </>
          ) : null}
        </CardContent>
      </Card>
      {!list.isError && list.hasNextPage ? (
        <div className="flex justify-center">
          <Button
            variant="outline"
            aria-disabled={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            {t('debtors.loadMore')}
          </Button>
        </div>
      ) : null}
    </>
  );
}
