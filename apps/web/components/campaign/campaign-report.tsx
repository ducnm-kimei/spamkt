'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { CampaignReport as Report } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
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
import { reportAllowed, type Campaign } from '@/lib/campaign/model';
import { useCampaignReport } from '@/lib/campaign/queries';
import { labelCounts, rangeState, reportable, unknownCodeLabel } from '@/lib/campaign/report';
import { formatRate } from '@/lib/reports/model';

const fieldClass =
  'h-11 min-w-0 rounded-control border border-line bg-surface-raised px-2 text-base text-ink';
const METRICS = [
  'expected',
  'sent',
  'unknown',
  'failed',
  'skipped',
  'waiting',
  'replied',
  'repliedRate',
  'bookings',
  'bookingsCompleted',
] as const;
const COLUMNS = [
  'step',
  'atStep',
  'expected',
  'sent',
  'unknown',
  'failed',
  'skipped',
  'waiting',
  'repliedRow',
  'bookingsRow',
] as const;
type MessageKey = Parameters<ReturnType<typeof useTranslations<'campaign'>>>[0];

export function CampaignReport({ campaign, me }: Readonly<{ campaign: Campaign; me: Me }>) {
  const t = useTranslations('campaign');
  const id = useId();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const state = rangeState(from, to);
  const allowed = reportAllowed(me, campaign.branchId) && reportable(campaign.status);
  const query = useCampaignReport(campaign.id, { from, to }, allowed && state === 'ok');
  const { data, error } = query;
  if (!allowed || (error instanceof ApiError && (error.status === 403 || error.status === 404)))
    return null;
  const totals = data?.totals;
  const empty =
    totals &&
    (['expected', 'sent', 'waiting', 'replied', 'bookings'] as const).every(
      (k) => totals[k] === 0,
    ) &&
    totals.unknown.total === 0 &&
    totals.failed.total === 0 &&
    totals.skipped.total === 0;
  return (
    <section aria-labelledby={`${id}-title`}>
      <Card>
        <CardHeader>
          <CardTitle id={`${id}-title`}>{t('report.title')}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-3">
            {(['from', 'to'] as const).map((key) => (
              <div key={key} className="flex flex-col gap-1">
                <label htmlFor={`${id}-${key}`} className="text-sm font-medium">
                  {t(`report.${key}`)}
                </label>
                <input
                  id={`${id}-${key}`}
                  type="date"
                  className={fieldClass}
                  value={key === 'from' ? from : to}
                  onChange={(event) => (key === 'from' ? setFrom : setTo)(event.target.value)}
                  aria-invalid={state !== 'ok'}
                  aria-describedby={`${id}-tz${state !== 'ok' ? ` ${id}-range` : ''}`}
                />
              </div>
            ))}
            <p id={`${id}-tz`} className="text-sm text-ink-muted">
              {t('report.tz')}
            </p>
          </div>
          {state !== 'ok' ? (
            <Notice tone="warning">
              <span id={`${id}-range`}>{t(`report.range.${state}`)}</span>
            </Notice>
          ) : query.isError ? (
            <Notice tone="warning">
              <span className="flex flex-wrap items-center gap-3">
                {t('report.loadError')}
                <Button variant="outline" onClick={() => void query.refetch()}>
                  {t('retry')}
                </Button>
              </span>
            </Notice>
          ) : !data ? (
            <div role="status" aria-label={t('loading')}>
              <Skeleton className="h-40" />
            </div>
          ) : empty ? (
            <p className="text-sm text-ink-muted">{t('report.empty')}</p>
          ) : (
            <ReportContent report={data} />
          )}
        </CardContent>
      </Card>
    </section>
  );
}

function ReportContent({ report }: Readonly<{ report: Report }>) {
  const t = useTranslations('campaign');
  const id = useId();
  const { totals } = report;
  const values = {
    ...totals,
    unknown: totals.unknown.total,
    failed: totals.failed.total,
    skipped: totals.skipped.total,
    repliedRate: formatRate(totals.repliedRate),
  };
  const labelled = (group: 'error' | 'skip', items: { code: string; count: number }[]) =>
    labelCounts(group, items).map(({ key, count }) => ({
      key,
      label: t(key as MessageKey),
      count,
    }));
  const groups = [
    {
      group: 'unknown',
      title: 'unknowns',
      total: totals.unknown.total,
      items: totals.unknown.byCode.map(({ code, count }) => {
        const label = unknownCodeLabel(code);
        return {
          key: code,
          label: label.key === 'unknownCode.sdk' ? t(label.key, { code: label.sdk }) : t(label.key),
          count,
        };
      }),
    },
    {
      group: 'error',
      title: 'failures',
      total: totals.failed.total,
      items: labelled('error', totals.failed.byCode),
    },
    {
      group: 'skip',
      title: 'skips',
      total: totals.skipped.total,
      items: labelled('skip', totals.skipped.byReason),
    },
  ] as const;
  return (
    <>
      <dl className="grid grid-cols-3 gap-4 phone:grid-cols-2">
        {METRICS.map((key) => (
          <div key={key} className="flex flex-col gap-1">
            <dt className="text-sm text-ink-muted">{t(`report.${key}`)}</dt>
            <dd className="text-3xl font-semibold text-ink">{values[key]}</dd>
          </div>
        ))}
      </dl>
      <p className="text-sm text-ink-muted">{t('report.repliedNote')}</p>
      <p className="text-sm text-ink-muted">{t('report.bookingsNote')}</p>
      {groups.map(({ group, title, total, items }) =>
        total > 0 ? (
          <div key={group} className="flex flex-col gap-2">
            <h3 id={`${id}-${group}`} className="font-semibold text-ink">
              {t(`report.${title}`)}
            </h3>
            <ul aria-labelledby={`${id}-${group}`} className="flex flex-col gap-1 text-sm">
              {items.map(({ key, label, count }) => (
                <li key={key}>
                  {label} · {count}
                </li>
              ))}
            </ul>
          </div>
        ) : null,
      )}
      {report.steps.length >= 2 ? (
        <Table stackOnPhone aria-label={t('report.byStep')}>
          <TableHeader>
            <TableRow>
              {COLUMNS.map((key) => (
                <TableHead key={key}>{t(`report.${key}`)}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {report.steps.map((row) => {
              const cells = [
                row.customersAtStep ?? '—',
                row.expected,
                row.sent,
                row.unknown.total,
                row.failed.total,
                row.skipped.total,
                row.waiting,
                `${row.replied} / ${formatRate(row.repliedRate)}`,
                `${row.bookings} / ${row.bookingsCompleted}`,
              ];
              return (
                <TableRow key={row.stepNo}>
                  <TableHead scope="row">{row.stepNo}</TableHead>
                  {COLUMNS.slice(1).map((key, index) => (
                    <TableCell key={key} label={t(`report.${key}`)}>
                      {cells[index]}
                    </TableCell>
                  ))}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : null}
    </>
  );
}
