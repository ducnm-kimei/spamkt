'use client';

import { useTranslations } from 'use-intl';
import type { CustomerBalanceReport } from '@spamkt/shared';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatVnd } from '@/lib/public-booking/model';
import { useCustomerBalanceReport } from '@/lib/reports/queries';
import {
  forbidden,
  formatDay,
  Heading,
  LoadFailed,
  Loading,
  type BlockProps,
} from './billing-block-parts';

const SUMMARY = [
  ['opening', 'openingVnd'],
  ['issued', 'issuedVnd'],
  ['spent', 'spentVnd'],
  ['expired', 'expiredVnd'],
  ['voided', 'voidedVnd'],
] as const;

const COLUMNS = [
  ['issued', 'issuedVnd'],
  ['spent', 'spentVnd'],
  ['expired', 'expiredVnd'],
  ['voided', 'voidedVnd'],
  ['remaining', 'closingVnd'],
] as const;

function BranchTable({ rows }: Readonly<{ rows: CustomerBalanceReport['byBranch'] }>) {
  const t = useTranslations('reports.balance');
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium text-ink">{t('byBranch')}</h3>
      <Table aria-label={t('byBranch')} stackOnPhone>
        <TableHeader>
          <TableRow>
            <TableHead>{t('branch')}</TableHead>
            {COLUMNS.map(([label]) => (
              <TableHead key={label}>{t(label)}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.branchId}>
              <TableHead scope="row">{row.branchName}</TableHead>
              {COLUMNS.map(([label, field]) => (
                <TableCell key={label} label={t(label)} className="tabular-nums">
                  {formatVnd(row[field])}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function BalanceContent({ data }: Readonly<{ data: CustomerBalanceReport }>) {
  const t = useTranslations('reports.balance');
  return (
    <>
      <div>
        <p className="text-sm text-ink-muted">{t('closing')}</p>
        <p className="text-3xl font-semibold text-ink tabular-nums">{formatVnd(data.closingVnd)}</p>
      </div>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm text-ink">
        {SUMMARY.map(([label, field]) => (
          <div key={label} className="contents">
            <dt className="text-ink-muted">{t(label)}</dt>
            <dd className="text-right tabular-nums">{formatVnd(data[field])}</dd>
          </div>
        ))}
      </dl>
      {/* One branch would only repeat the totals above. */}
      {data.byBranch.length >= 2 ? <BranchTable rows={data.byBranch} /> : null}
      <p className="text-xs text-ink-muted">{t('note')}</p>
    </>
  );
}

/** Grant balance over the filter range. It is an obligation to serve, not revenue. */
export function BalanceBlock({ me, filters }: BlockProps) {
  const t = useTranslations('reports.balance');
  const query = useCustomerBalanceReport(filters, true, JSON.stringify(me.permissions));
  const data = query.data;
  if (forbidden(query.error)) return null;
  if (query.isError) return <LoadFailed title={t('title')} retry={() => void query.refetch()} />;
  if (!data) return <Loading title={t('title')} />;
  return (
    <section className="flex flex-col gap-3">
      <Heading>{t('title')}</Heading>
      <p className="text-xs text-ink-muted">
        {t('range', { from: formatDay(data.from), to: formatDay(data.to) })}
      </p>
      {filters.performer ? <p className="text-sm text-ink-muted">{t('performerNote')}</p> : null}
      {data.byBranch.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('empty')}</p>
      ) : (
        <BalanceContent data={data} />
      )}
    </section>
  );
}
