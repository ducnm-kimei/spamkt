'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import type { RevenueReport } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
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
import { ApiError } from '@/lib/api/client';
import type { Me } from '@/lib/auth/use-me';
import { formatVnd } from '@/lib/public-booking/model';
import {
  billingBlocksAllowed,
  collectorFilterAllowed,
  type ReportFilters,
} from '@/lib/reports/model';
import { useCustomerDebt, useRevenueReport } from '@/lib/reports/queries';

const formatDay = (day: string): string => day.split('-').reverse().join('/');

type BlockProps = Readonly<{ me: Me; filters: ReportFilters }>;

const forbidden = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

function Heading({ children }: Readonly<{ children: ReactNode }>) {
  return <h2 className="text-lg font-semibold text-ink">{children}</h2>;
}

function LoadFailed({ title, retry }: Readonly<{ title: string; retry: () => void }>) {
  const t = useTranslations('reports');
  return (
    <section className="flex flex-col gap-2">
      <Heading>{title}</Heading>
      <Notice tone="danger" live>
        <span className="flex flex-wrap items-center gap-3">
          {t('loadError')}
          <Button variant="ghost" onClick={retry}>
            {t('retry')}
          </Button>
        </span>
      </Notice>
    </section>
  );
}

function Loading({ title }: Readonly<{ title: string }>) {
  return (
    <section className="flex flex-col gap-2">
      <Heading>{title}</Heading>
      <div role="status">
        <Skeleton className="h-24" />
      </div>
    </section>
  );
}

function AmountTable({
  label,
  column,
  rows,
}: Readonly<{
  label: string;
  column: string;
  rows: { key: string; name: string; netVnd: number }[];
}>) {
  const t = useTranslations('reports.revenue');
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium text-ink">{label}</h3>
      <Table aria-label={label} stackOnPhone>
        <TableHeader>
          <TableRow>
            <TableHead>{column}</TableHead>
            <TableHead>{t('amount')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.key}>
              <TableHead scope="row">{row.name}</TableHead>
              <TableCell label={t('amount')} className="tabular-nums">
                {formatVnd(row.netVnd)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

const KIND_KEYS = {
  service: 'kindService',
  package: 'kindPackage',
  product: 'kindProduct',
  voucher: 'kindVoucher',
} as const;

function BestSellersTable({ rows }: Readonly<{ rows: RevenueReport['bestSellers'] }>) {
  const t = useTranslations('reports.revenue');
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium text-ink">{t('bestSellers')}</h3>
      <Table aria-label={t('bestSellers')} stackOnPhone>
        <TableHeader>
          <TableRow>
            <TableHead>{t('product')}</TableHead>
            <TableHead>{t('collected')}</TableHead>
            <TableHead>{t('soldQuantity')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.productId}>
              <TableHead scope="row">{row.name}</TableHead>
              <TableCell label={t('collected')} className="tabular-nums">
                {formatVnd(row.collectedVnd)}
              </TableCell>
              <TableCell label={t('soldQuantity')} className="tabular-nums">
                {row.soldQuantity}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function ProfitSummary({
  profit,
}: Readonly<{ profit: NonNullable<RevenueReport['productProfit']> }>) {
  const t = useTranslations('reports.revenue');
  const items: { key: string; label: string; value: string }[] = [
    { key: 'revenue', label: t('profitRevenue'), value: formatVnd(profit.revenueWithCostVnd) },
    { key: 'cost', label: t('profitCost'), value: formatVnd(profit.costVnd) },
    { key: 'gross', label: t('profitGross'), value: formatVnd(profit.grossProfitVnd) },
  ];
  if (profit.linesWithoutCost > 0) {
    items.push({
      key: 'missing',
      label: t('profitMissing'),
      value: t('profitMissingValue', {
        lines: profit.linesWithoutCost,
        amount: formatVnd(profit.revenueWithoutCostVnd),
      }),
    });
  }
  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-medium text-ink">{t('profit')}</h3>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm text-ink">
        {items.map((item) => (
          <div key={item.key} className="contents">
            <dt className="text-ink-muted">{item.label}</dt>
            <dd className="text-right tabular-nums">{item.value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-ink-muted">{t('profitNote')}</p>
    </section>
  );
}

function RevenueContent({ me, filters, data }: BlockProps & Readonly<{ data: RevenueReport }>) {
  const t = useTranslations('reports.revenue');
  const selectId = useId();
  const [collector, setCollector] = useState('');
  const canFilter = collectorFilterAllowed(me) && data.byStaff.length >= 2;
  // A choice that left the report (new range, revoked grant) falls back to everyone.
  const selected =
    canFilter && data.byStaff.some((row) => row.userId === collector) ? collector : '';
  const staffRows = data.byStaff.filter((row) => !selected || row.userId === selected);
  return (
    <>
      <p className="text-3xl font-semibold text-ink tabular-nums">{formatVnd(data.totalVnd)}</p>
      <p className="text-xs text-ink-muted">
        {t('range', { from: formatDay(data.from), to: formatDay(data.to) })}
      </p>
      {filters.performer ? <p className="text-sm text-ink-muted">{t('performerNote')}</p> : null}
      {data.byBranch.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('empty')}</p>
      ) : (
        <>
          <AmountTable
            label={t('byBranch')}
            column={t('branch')}
            rows={data.byBranch.map((row) => ({
              key: row.branchId,
              name: row.branchName,
              netVnd: row.netVnd,
            }))}
          />
          <AmountTable
            label={t('byKind')}
            column={t('kind')}
            rows={[
              ...data.byKind.map((row) => ({
                key: row.kind,
                name: t(KIND_KEYS[row.kind]),
                netVnd: row.netVnd,
              })),
              ...(data.unallocatedVnd !== 0
                ? [{ key: 'unallocated', name: t('unallocated'), netVnd: data.unallocatedVnd }]
                : []),
            ]}
          />
          {data.bestSellers.length > 0 ? <BestSellersTable rows={data.bestSellers} /> : null}
          {data.productProfit !== undefined ? <ProfitSummary profit={data.productProfit} /> : null}
          {canFilter ? (
            <div className="flex flex-col gap-1 self-start">
              <label className="text-sm font-medium" htmlFor={selectId}>
                {t('staff')}
              </label>
              <select
                id={selectId}
                className="h-11 min-w-0 rounded-control border border-line bg-surface-raised px-2 text-base text-ink"
                value={selected}
                onChange={(event) => setCollector(event.target.value)}
              >
                <option value="">{t('allStaff')}</option>
                {data.byStaff.map((row) => (
                  <option key={row.userId} value={row.userId}>
                    {row.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <AmountTable
            label={t('byStaff')}
            column={t('staff')}
            rows={staffRows.map((row) => ({
              key: row.userId,
              name: row.name,
              netVnd: row.netVnd,
            }))}
          />
        </>
      )}
    </>
  );
}

function RevenueBlock({ me, filters }: BlockProps) {
  const t = useTranslations('reports.revenue');
  const query = useRevenueReport(filters, true, JSON.stringify(me.permissions));
  const data = query.data;
  const ref = useRef<HTMLElement>(null);
  const scrolled = useRef(false);
  const ready = data !== undefined && !query.isError;

  // The block loads after the page, so the browser cannot follow `#doanh-thu` by itself.
  useEffect(() => {
    if (!ready || scrolled.current) return;
    scrolled.current = true;
    if (window.location.hash === '#doanh-thu') ref.current?.scrollIntoView?.();
  }, [ready]);

  if (forbidden(query.error)) return null;
  if (query.isError) return <LoadFailed title={t('title')} retry={() => void query.refetch()} />;
  if (!data) return <Loading title={t('title')} />;
  return (
    <section ref={ref} id="doanh-thu" className="flex flex-col gap-3">
      <Heading>{t('title')}</Heading>
      <RevenueContent me={me} filters={filters} data={data} />
    </section>
  );
}

function DebtBlock({ me, filters }: BlockProps) {
  const t = useTranslations('reports.debt');
  const query = useCustomerDebt(filters, true, JSON.stringify(me.permissions));
  const data = query.data;
  if (forbidden(query.error)) return null;
  if (query.isError) return <LoadFailed title={t('title')} retry={() => void query.refetch()} />;
  if (!data) return <Loading title={t('title')} />;
  return (
    <section className="flex flex-col gap-1">
      <Heading>{t('title')}</Heading>
      <p className="text-3xl font-semibold text-ink tabular-nums">{formatVnd(data.totalDebtVnd)}</p>
      <p className="text-sm text-ink">{t('count', { count: data.count })}</p>
      <p className="text-xs text-ink-muted">{t('note')}</p>
    </section>
  );
}

/** Revenue and debt totals. A block is mounted, and so requested, only when the grants cover it. */
export function BillingBlocks({
  me,
  filters,
  rangeOk,
}: BlockProps & Readonly<{ rangeOk: boolean }>) {
  const allowed = billingBlocksAllowed(me, filters.branch);
  if (!rangeOk) return null;
  return (
    <>
      {allowed.revenue ? <RevenueBlock me={me} filters={filters} /> : null}
      {allowed.debt ? <DebtBlock me={me} filters={filters} /> : null}
    </>
  );
}
