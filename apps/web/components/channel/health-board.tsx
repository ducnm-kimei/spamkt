'use client';
// "Sức khỏe kết nối" (US-CH-06; wireframe channel-accounts.md notes 4, 5): one row per account the
// API returns for the user's scope (a removed account is not returned). A table from `sm` up, one
// card per account below it. Times in Asia/Ho_Chi_Minh through use-intl: the time alone on the day
// of `asOf`, the date and time otherwise. Reason codes become labels; a raw code is never shown.
import { useId, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { sessionStateKey, stateGlyph, statusReasonKey } from '@/lib/channel/labels';
import { useChannelHealth, type ChannelHealthRow } from '@/lib/channel/queries';

export function HealthBoard({
  renderActions,
}: Readonly<{ renderActions?: (branchId: string) => ReactNode }>) {
  const t = useTranslations('channel');
  const format = useFormatter();
  const headingId = useId();
  const health = useChannelHealth();
  const items = health.data?.items ?? [];
  const asOf = health.data ? new Date(health.data.asOf) : null;

  const day = (date: Date) => format.dateTime(date, { dateStyle: 'short' });
  const when = (iso: string | null) => {
    const date = iso === null ? null : new Date(iso);
    if (date === null || Number.isNaN(date.getTime())) return t('none');
    const today = asOf !== null && !Number.isNaN(asOf.getTime()) && day(date) === day(asOf);
    return format.dateTime(
      date,
      today ? { timeStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' },
    );
  };
  const unconfirmed = (row: ChannelHealthRow) =>
    row.sessionState === 'connected' && row.unconfirmed;
  const state = (row: ChannelHealthRow) => (
    <span className="whitespace-nowrap">
      <span aria-hidden="true">{stateGlyph(row.sessionState, unconfirmed(row))}</span>{' '}
      <span>
        {unconfirmed(row) ? t('state.unconfirmed') : t(sessionStateKey(row.sessionState))}
      </span>
    </span>
  );

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={headingId} className="text-lg font-semibold">
          {t('board.title')}
        </h2>
        {health.data ? (
          <p className="text-sm text-ink-muted">
            {t('board.updated', { time: when(health.data.asOf) })}
          </p>
        ) : null}
      </div>
      {health.isPending ? (
        <p role="status" className="text-sm text-ink-muted">
          {t('loading')}
        </p>
      ) : null}
      {health.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm font-medium">
            {t('loadError')}
          </p>
          <Button variant="outline" size="sm" onClick={() => void health.refetch()}>
            {t('retry')}
          </Button>
        </div>
      ) : null}
      {health.data && items.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('board.empty')}</p>
      ) : null}
      {items.length > 0 ? (
        <>
          <div className="hidden sm:block">
            <Table aria-label={t('board.title')}>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('board.branch')}</TableHead>
                  <TableHead>{t('board.state')}</TableHead>
                  <TableHead>{t('board.lastEvent')}</TableHead>
                  <TableHead>{t('board.lastProbe')}</TableHead>
                  <TableHead>{t('board.drops')}</TableHead>
                  <TableHead>{t('board.reason')}</TableHead>
                  <TableHead>{t('board.changedAt')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((row) => (
                  <TableRow key={row.id}>
                    <TableHead scope="row" className="font-medium text-ink">
                      {row.branchName}
                    </TableHead>
                    <TableCell>{state(row)}</TableCell>
                    <TableCell className="whitespace-nowrap">{when(row.lastEventAt)}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      {unconfirmed(row) ? (
                        <>
                          <span role="img" aria-label={t('board.probeStale')}>
                            ⚠
                          </span>{' '}
                        </>
                      ) : null}
                      {when(row.lastProbeAt)}
                    </TableCell>
                    <TableCell>{row.drops24h}</TableCell>
                    <TableCell>{t(statusReasonKey(row.statusReason))}</TableCell>
                    <TableCell className="whitespace-nowrap">{when(row.statusChangedAt)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <ul
            aria-label={t('board.cards')}
            className="flex flex-col divide-y divide-line rounded-lg border border-line bg-surface-raised sm:hidden"
          >
            {items.map((row) => (
              <li key={row.id} className="flex flex-col gap-1 p-4 text-sm">
                <span className="font-medium">{row.branchName}</span>
                <span>
                  {state(row)}
                  {row.displayName ? ` · ${row.displayName}` : null}
                </span>
                <span className="text-ink-muted">
                  {t('board.cardStats', { time: when(row.lastEventAt), count: row.drops24h })}
                </span>
                {renderActions ? <div className="pt-1">{renderActions(row.branchId)}</div> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
