'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { APPOINTMENT_SOURCES, type AppointmentReport } from '@spamkt/shared';
import { ForbiddenPage } from '@/components/app/status-page';
import { BillingBlocks } from '@/components/reports/billing-blocks';
import { CampaignBookingsCard } from '@/components/reports/campaign-bookings-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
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
import {
  formatHours,
  formatRate,
  isEmptyReport,
  parseReportFilters,
  STATUS_ORDER,
  validateRange,
  type ReportFilters,
} from '@/lib/reports/model';
import { useAppointmentReport } from '@/lib/reports/queries';

const fieldClass =
  'h-11 min-w-0 rounded-control border border-line bg-surface-raised px-2 text-base text-ink';

type Performer = { userId: string; name: string | null };

function Field({
  id,
  label,
  children,
}: Readonly<{ id: string; label: string; children: ReactNode }>) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-sm font-medium" htmlFor={id}>
        {label}
      </label>
      {children}
    </div>
  );
}

function Stat({ title, value, note }: Readonly<{ title: string; value: string; note?: string }>) {
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2" className="text-sm font-medium text-ink-muted">
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-3xl font-semibold text-ink">{value}</p>
        {note ? <p className="mt-1 text-xs text-ink-muted">{note}</p> : null}
      </CardContent>
    </Card>
  );
}

function Report({ report }: Readonly<{ report: AppointmentReport }>) {
  const t = useTranslations('reports');
  const { totals } = report;
  const statuses = STATUS_ORDER.filter((status) => totals.byStatus[status] > 0);
  const sources = APPOINTMENT_SOURCES.filter((source) => report.bySource[source] > 0);
  const completed = (row: { byStatus: AppointmentReport['totals']['byStatus'] }) =>
    String(row.byStatus.completed);
  return (
    <div className="flex flex-col gap-5">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {statuses.length > 0 ? (
          <Card className="sm:col-span-2 lg:col-span-3">
            <CardHeader>
              <CardTitle as="h2" className="text-sm font-medium text-ink-muted">
                {t('cards.byStatus')}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="flex flex-wrap gap-x-8 gap-y-3">
                {statuses.map((status) => (
                  <li key={status} className="flex flex-col">
                    <span className="text-2xl font-semibold text-ink">
                      {totals.byStatus[status]}
                    </span>
                    <span className="text-xs text-ink-muted">{t(`status.${status}`)}</span>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        ) : null}
        {sources.length > 0 ? (
          <Card className="sm:col-span-2 lg:col-span-3">
            <CardHeader>
              <CardTitle as="h2" className="text-sm font-medium text-ink-muted">
                {t('cards.bySource')}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="flex flex-wrap gap-x-8 gap-y-3">
                {sources.map((source) => (
                  <li key={source} className="flex flex-col">
                    <span className="text-2xl font-semibold text-ink">
                      {report.bySource[source]}
                    </span>
                    <span className="text-xs text-ink-muted">{t(`source.${source}`)}</span>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        ) : null}
        <Stat title={t('cards.customers')} value={String(totals.customerCount)} />
        <Stat title={t('cards.worked')} value={formatHours(totals.workedMinutes)} />
        <Stat title={t('cards.scheduled')} value={formatHours(totals.scheduledMinutes)} />
        <Stat
          title={t('cards.noShowRate')}
          value={formatRate(totals.noShowRate)}
          note={t('cards.noShowNote')}
        />
        {totals.unassignedCount > 0 ? (
          <Stat title={t('cards.unassigned')} value={String(totals.unassignedCount)} />
        ) : null}
      </div>
      <section className="flex flex-col gap-2">
        <h2 className="text-lg font-semibold text-ink">{t('table.byPerformer')}</h2>
        <Table aria-label={t('table.byPerformer')} stackOnPhone>
          <TableHeader>
            <TableRow>
              <TableHead>{t('table.performer')}</TableHead>
              <TableHead>{t('table.completed')}</TableHead>
              <TableHead>{t('table.worked')}</TableHead>
              <TableHead>{t('table.scheduled')}</TableHead>
              <TableHead>{t('table.noShow')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {report.byPerformer.map((row) => (
              <TableRow key={row.userId}>
                <TableHead scope="row">{row.name ?? t('table.unnamed')}</TableHead>
                <TableCell label={t('table.completed')}>{completed(row)}</TableCell>
                <TableCell label={t('table.worked')}>{formatHours(row.workedMinutes)}</TableCell>
                <TableCell label={t('table.scheduled')}>
                  {formatHours(row.scheduledMinutes)}
                </TableCell>
                <TableCell label={t('table.noShow')}>{row.byStatus.no_show}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>
      {report.byBranch.length >= 2 ? (
        <section className="flex flex-col gap-2">
          <h2 className="text-lg font-semibold text-ink">{t('table.byBranch')}</h2>
          <Table aria-label={t('table.byBranch')} stackOnPhone>
            <TableHeader>
              <TableRow>
                <TableHead>{t('table.branch')}</TableHead>
                <TableHead>{t('table.completed')}</TableHead>
                <TableHead>{t('table.worked')}</TableHead>
                <TableHead>{t('table.scheduled')}</TableHead>
                <TableHead>{t('table.noShow')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {report.byBranch.map((row) => (
                <TableRow key={row.branchId}>
                  <TableHead scope="row">{row.branchName}</TableHead>
                  <TableCell label={t('table.completed')}>{completed(row)}</TableCell>
                  <TableCell label={t('table.worked')}>{formatHours(row.workedMinutes)}</TableCell>
                  <TableCell label={t('table.scheduled')}>
                    {formatHours(row.scheduledMinutes)}
                  </TableCell>
                  <TableCell label={t('table.noShow')}>{row.byStatus.no_show}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </section>
      ) : null}
    </div>
  );
}

export function ReportPage({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('reports');
  const router = useRouter();
  const search = useSearchParams();
  const ids = useId();
  const filters = parseReportFilters(new URLSearchParams(search.toString()));
  const scope = me.permissions['report.view'];
  const [performers, setPerformers] = useState<Performer[]>([]);
  const urlRange = validateRange(filters.from, filters.to);
  const query = useAppointmentReport(filters, scope !== undefined);
  const data = query.data;
  // A single date typed in the URL is paired with the server default of the other end.
  const warning =
    urlRange !== 'ok'
      ? urlRange
      : validateRange(filters.from ?? data?.from, filters.to ?? data?.to);

  useEffect(() => {
    if (data && !filters.performer) {
      setPerformers(data.byPerformer.map(({ userId, name }) => ({ userId, name })));
    }
  }, [data, filters.performer]);

  if (!scope || (query.error instanceof ApiError && query.error.status === 403)) {
    return <ForbiddenPage />;
  }

  const branchChoices = me.branches.filter(
    (branch) => scope.all || scope.branchIds.includes(branch.id),
  );
  const canPickPerformer = scope.all || scope.branchIds.length > 0;

  const update = (next: Partial<Record<keyof ReportFilters, string>>) => {
    const params = new URLSearchParams(search.toString());
    for (const [key, value] of Object.entries(next)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    const qs = params.toString();
    router.replace(qs ? `/bao-cao?${qs}` : '/bao-cao', { scroll: false });
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeading title={t('title')} description={t('description')} />
      <form
        aria-label={t('filters.label')}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => event.preventDefault()}
      >
        <Field id={`${ids}-from`} label={t('filters.from')}>
          <input
            id={`${ids}-from`}
            className={fieldClass}
            type="date"
            value={filters.from ?? data?.from ?? ''}
            onChange={(event) => update({ from: event.target.value })}
          />
        </Field>
        <Field id={`${ids}-to`} label={t('filters.to')}>
          <input
            id={`${ids}-to`}
            className={fieldClass}
            type="date"
            value={filters.to ?? data?.to ?? ''}
            onChange={(event) => update({ to: event.target.value })}
          />
        </Field>
        {branchChoices.length >= 2 ? (
          <Field id={`${ids}-branch`} label={t('filters.branch')}>
            <select
              id={`${ids}-branch`}
              className={fieldClass}
              value={filters.branch ?? ''}
              onChange={(event) => update({ branch: event.target.value })}
            >
              <option value="">{t('filters.allBranches')}</option>
              {branchChoices.map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        {canPickPerformer && performers.length > 0 ? (
          <Field id={`${ids}-performer`} label={t('filters.performer')}>
            <select
              id={`${ids}-performer`}
              className={fieldClass}
              value={filters.performer ?? ''}
              onChange={(event) => update({ performer: event.target.value })}
            >
              <option value="">{t('filters.allPerformers')}</option>
              {performers.map((performer) => (
                <option key={performer.userId} value={performer.userId}>
                  {performer.name ?? t('table.unnamed')}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
      </form>
      {warning !== 'ok' ? (
        <Notice tone="warning">{t(`range.${warning}`)}</Notice>
      ) : query.isError ? (
        <Notice tone="danger" live>
          <span className="flex flex-wrap items-center gap-3">
            {t('loadError')}
            <Button variant="ghost" onClick={() => void query.refetch()}>
              {t('retry')}
            </Button>
          </span>
        </Notice>
      ) : !data ? (
        <div role="status">
          <Skeleton className="h-24" />
          <Skeleton className="mt-4 h-40" />
        </div>
      ) : isEmptyReport(data) ? (
        <p className="text-sm text-ink-muted">{t('empty')}</p>
      ) : (
        <Report report={data} />
      )}
      <CampaignBookingsCard me={me} filters={filters} />
      <BillingBlocks me={me} filters={filters} rangeOk={warning === 'ok'} />
    </div>
  );
}
