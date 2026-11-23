'use client';
import { utcMsToLocal } from '@spamkt/shared';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';
import {
  decidable,
  nameOf,
  useRequestLists,
  useRequestMutations,
  useRosterNames,
  useTemplateNames,
  type PendingRow,
} from '@/lib/shift/requests';
import { AffectedList } from './affected-list';
import { DecisionDialog } from './decision-dialog';
import { useRequestDetail } from '@/lib/shift/requests';

const dayLabel = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
const hm = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

type Active = { row: PendingRow; mode: 'approve' | 'reject' };

export function PendingTab({
  meId,
  branchId,
  today,
}: Readonly<{ meId: string; branchId: string; today: string }>) {
  const t = useTranslations('shiftRequests');
  const { timeOff, swaps } = useRequestLists(meId, branchId, today);
  const { refresh } = useRequestMutations(meId, branchId);
  const names = useRosterNames(branchId, today);
  const templates = useTemplateNames(branchId);
  const [active, setActive] = useState<Active | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  useRealtimeSync(['time_off.changed', 'shift.changed'], () => void refresh());

  if (timeOff.isPending || swaps.isPending)
    return (
      <SkeletonGroup className="flex flex-col gap-3" aria-label={t('loading')}>
        <Skeleton className="h-16" />
        <Skeleton className="h-16" />
      </SkeletonGroup>
    );
  if (timeOff.isError || swaps.isError)
    return (
      <Notice tone="danger" live>
        <div className="flex flex-wrap items-center gap-3">
          <span>{t('loadError')}</span>
          <Button
            variant="outline"
            onClick={() => {
              void timeOff.refetch();
              void swaps.refetch();
            }}
          >
            {t('retry')}
          </Button>
        </div>
      </Notice>
    );
  const rows = decidable(timeOff.data.items, swaps.data.items, meId);
  if (rows.length === 0)
    return <EmptyState title={t('pending.empty')} description={t('pending.emptyHint')} />;

  const title = (row: PendingRow) => {
    if (row.kind === 'swap')
      return `${dayLabel(row.item.sourceWorkDate)} → ${dayLabel(row.item.targetWorkDate)} · ${
        templates.get(row.item.targetTemplateId) ?? ''
      }`;
    const start = utcMsToLocal(Date.parse(row.item.startsAt));
    if (!row.item.allDay)
      return t('timeOffHourly', {
        day: dayLabel(start.date),
        from: hm(start.minutes),
        to: hm(utcMsToLocal(Date.parse(row.item.endsAt)).minutes),
      });
    const last = utcMsToLocal(Date.parse(row.item.endsAt) - 1).date;
    return last === start.date
      ? t('timeOffAllDay', { day: dayLabel(start.date) })
      : t('timeOffRange', { from: dayLabel(start.date), to: dayLabel(last) });
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <ul className="flex flex-col gap-3">
        {rows.map((row) => {
          const reason = typeof row.item.reason === 'string' ? row.item.reason : '';
          return (
            <li
              key={`${row.kind}-${row.item.id}`}
              className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-surface-raised p-4"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="font-medium text-ink">
                  {nameOf(names, row.item.userId, t('pending.someone'))}
                </span>
                <Badge tone="neutral">
                  {row.kind === 'swap' ? t('pending.kindSwap') : t('pending.kindOff')}
                </Badge>
                <span className="text-ink">{title(row)}</span>
              </div>
              {reason ? <p className="text-sm break-words text-ink-muted">{reason}</p> : null}
              {viewing === `${row.kind}-${row.item.id}` ? (
                <Viewer branchId={branchId} row={row} />
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  className="min-h-11 phone:w-full"
                  onClick={() => {
                    const key = `${row.kind}-${row.item.id}`;
                    setViewing(viewing === key ? null : key);
                  }}
                >
                  {t('pending.viewAffected')}
                </Button>
                <Button
                  className="min-h-11 phone:w-full"
                  onClick={() => setActive({ row, mode: 'approve' })}
                >
                  {t('decide.approve')}
                </Button>
                <Button
                  variant="outline"
                  className="min-h-11 phone:w-full"
                  onClick={() => setActive({ row, mode: 'reject' })}
                >
                  {t('decide.reject')}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      {active ? (
        <DecisionDialog
          key={`${active.row.kind}-${active.row.item.id}-${active.mode}`}
          branchId={branchId}
          kind={active.row.kind}
          id={active.row.item.id}
          mode={active.mode}
          onClose={() => setActive(null)}
          onDone={() => {
            setActive(null);
            void refresh();
          }}
        />
      ) : null}
    </div>
  );
}

function Viewer({ branchId, row }: Readonly<{ branchId: string; row: PendingRow }>) {
  const t = useTranslations('shiftRequests.affected');
  const detail = useRequestDetail(branchId, row.kind, row.item.id);
  if (detail.isPending) return <p className="text-sm text-ink-muted">{t('loading')}</p>;
  if (detail.isError || !detail.data)
    return <p className="text-sm text-ink-muted">{t('loadError')}</p>;
  if (detail.data.affectedAppointmentIds.length === 0)
    return <p className="text-sm text-ink-muted">{t('none')}</p>;
  return (
    <AffectedList ids={detail.data.affectedAppointmentIds} count={detail.data.affectedCount} />
  );
}
