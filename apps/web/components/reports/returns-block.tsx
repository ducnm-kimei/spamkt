'use client';

import { useTranslations } from 'use-intl';
import type { ReturnsConversionsReport } from '@spamkt/shared';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatVnd } from '@/lib/public-booking/model';
import { useReturnsConversionsReport } from '@/lib/reports/queries';
import {
  forbidden,
  formatDay,
  Heading,
  LoadFailed,
  Loading,
  type BlockProps,
} from './billing-block-parts';

function Group({
  title,
  items,
}: Readonly<{ title: string; items: { label: string; value: string | number }[] }>) {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium text-ink">{title}</h3>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm text-ink">
        {items.map((item) => (
          <div key={item.label} className="contents">
            <dt className="text-ink-muted">{item.label}</dt>
            <dd className="text-right tabular-nums">{item.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function BranchTable({ rows }: Readonly<{ rows: ReturnsConversionsReport['byBranch'] }>) {
  const t = useTranslations('reports.returns');
  const reversed = rows.some((row) => row.reversedValueVnd > 0);
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium text-ink">{t('byBranch')}</h3>
      <Table aria-label={t('byBranch')} stackOnPhone>
        <TableHeader>
          <TableRow>
            <TableHead>{t('branch')}</TableHead>
            <TableHead>{t('returnValue')}</TableHead>
            <TableHead>{t('conversionValue')}</TableHead>
            {reversed ? <TableHead>{t('reversedValue')}</TableHead> : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.branchId}>
              <TableHead scope="row">{row.branchName}</TableHead>
              <TableCell label={t('returnValue')} className="tabular-nums">
                {formatVnd(row.returnValueVnd)}
              </TableCell>
              <TableCell label={t('conversionValue')} className="tabular-nums">
                {formatVnd(row.conversionValueVnd)}
              </TableCell>
              {reversed ? (
                <TableCell label={t('reversedValue')} className="tabular-nums">
                  {formatVnd(row.reversedValueVnd)}
                </TableCell>
              ) : null}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function ReturnsContent({ data }: Readonly<{ data: ReturnsConversionsReport }>) {
  const t = useTranslations('reports.returns');
  return (
    <>
      <Group
        title={t('returnsTitle')}
        items={[
          { label: t('restocked'), value: data.restockedQuantity },
          { label: t('discarded'), value: data.discardedQuantity },
          { label: t('service'), value: data.serviceQuantity },
          { label: t('returnValue'), value: formatVnd(data.returnValueVnd) },
        ]}
      />
      <Group
        title={t('conversionsTitle')}
        items={[
          { label: t('sessions'), value: data.convertedSessions },
          { label: t('conversionValue'), value: formatVnd(data.conversionValueVnd) },
          ...(data.reversedSessions > 0
            ? [{ label: t('reversedSessions'), value: data.reversedSessions }]
            : []),
          ...(data.reversedValueVnd > 0
            ? [{ label: t('reversedValue'), value: formatVnd(data.reversedValueVnd) }]
            : []),
        ]}
      />
      {/* One branch would only repeat the totals above. */}
      {data.byBranch.length > 1 ? <BranchTable rows={data.byBranch} /> : null}
      <p className="text-xs text-ink-muted">{t('note')}</p>
    </>
  );
}

/** Goods returned and sessions converted over the filter range. None of it is revenue. */
export function ReturnsBlock({ me, filters }: BlockProps) {
  const t = useTranslations('reports.returns');
  const query = useReturnsConversionsReport(filters, true, JSON.stringify(me.permissions));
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
        <ReturnsContent data={data} />
      )}
    </section>
  );
}
