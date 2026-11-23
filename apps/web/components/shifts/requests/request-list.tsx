'use client';
import { utcMsToLocal } from '@spamkt/shared';
import { useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';
import {
  errorKeyOf,
  ownRequests,
  useRequestLists,
  useRequestMutations,
  type RequestStatus,
  type SwapItem,
  type TimeOffItem,
} from '@/lib/shift/requests';

const TONES = {
  pending: 'warning',
  approved: 'success',
  rejected: 'neutral',
  cancelled: 'neutral',
} as const satisfies Record<RequestStatus, 'warning' | 'success' | 'neutral'>;

const dayLabel = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
const hm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const reasonOf = (value: unknown) => (typeof value === 'string' && value ? value : null);

type Target = { kind: 'time-off' | 'swap'; id: string; version: number };

export function RequestList({
  userId,
  branchId,
  today,
}: Readonly<{ userId: string; branchId: string; today: string }>) {
  const t = useTranslations('shiftRequests');
  const { timeOff, swaps } = useRequestLists(userId, branchId, today);
  const { cancel, refresh } = useRequestMutations(userId, branchId);
  const [target, setTarget] = useState<Target | null>(null);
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

  const offs = ownRequests(timeOff.data.items, userId);
  const swapRows = ownRequests(swaps.data.items, userId);
  if (offs.length === 0 && swapRows.length === 0)
    return <EmptyState title={t('empty')} description={t('emptyHint')} />;

  const cancelButton = (
    item: { status: RequestStatus; id: string; version: number },
    kind: Target['kind'],
  ) =>
    item.status === 'pending' ? (
      <Button
        variant="outline"
        className="phone:w-full"
        onClick={() => {
          cancel.reset();
          setTarget({ kind, id: item.id, version: item.version });
        }}
      >
        {t('cancelRequest')}
      </Button>
    ) : null;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {offs.length > 0 ? (
        <section aria-labelledby="req-off" className="flex min-w-0 flex-col gap-3">
          <h2 id="req-off" className="text-lg font-semibold">
            {t('timeOffHeading')}
          </h2>
          <ul className="flex flex-col gap-3">
            {offs.map((item) => (
              <li key={item.id}>
                <Row
                  title={timeOffTitle(item, t)}
                  reason={reasonOf(item.reason)}
                  status={item.status}
                  decision={reasonOf(item.decisionReason)}
                  action={cancelButton(item, 'time-off')}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {swapRows.length > 0 ? (
        <section aria-labelledby="req-swap" className="flex min-w-0 flex-col gap-3">
          <h2 id="req-swap" className="text-lg font-semibold">
            {t('swapHeading')}
          </h2>
          <ul className="flex flex-col gap-3">
            {swapRows.map((item) => (
              <li key={item.id}>
                <Row
                  title={t('swapRow', {
                    from: dayLabel(item.sourceWorkDate),
                    to: dayLabel(item.targetWorkDate),
                  })}
                  reason={reasonOf(item.reason)}
                  status={item.status}
                  decision={reasonOf(item.decisionReason)}
                  action={cancelButton(item, 'swap')}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <ConfirmDialog
        open={target !== null}
        title={t('cancelTitle')}
        body={t('cancelBody')}
        confirmLabel={t('cancelConfirm')}
        pending={cancel.isPending}
        error={cancel.isError ? t(`errors.${errorKeyOf(cancel.error)}`) : null}
        onClose={() => setTarget(null)}
        onConfirm={() => {
          if (!target || cancel.isPending) return;
          cancel.mutate(target, { onSuccess: () => setTarget(null) });
        }}
      />
    </div>
  );
}

function timeOffTitle(item: TimeOffItem, t: ReturnType<typeof useTranslations>) {
  const start = utcMsToLocal(Date.parse(item.startsAt));
  if (!item.allDay)
    return t('timeOffHourly', {
      day: dayLabel(start.date),
      from: hm(start.minutes),
      to: hm(utcMsToLocal(Date.parse(item.endsAt)).minutes),
    });
  // The end is exclusive (midnight after the last day).
  const last = utcMsToLocal(Date.parse(item.endsAt) - 1).date;
  return last === start.date
    ? t('timeOffAllDay', { day: dayLabel(start.date) })
    : t('timeOffRange', { from: dayLabel(start.date), to: dayLabel(last) });
}

function Row({
  title,
  reason,
  status,
  decision,
  action,
}: Readonly<{
  title: string;
  reason: string | null;
  status: SwapItem['status'];
  decision: string | null;
  action: ReactNode;
}>) {
  const t = useTranslations('shiftRequests');
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-surface-raised p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-ink">{title}</span>
          <Badge tone={TONES[status]}>{t(`status.${status}`)}</Badge>
        </div>
        {reason ? <p className="text-sm break-words text-ink-muted">{reason}</p> : null}
        {decision ? (
          <p className="text-sm break-words text-ink-muted">
            {t('decision', { reason: decision })}
          </p>
        ) : null}
      </div>
      {action}
    </div>
  );
}
