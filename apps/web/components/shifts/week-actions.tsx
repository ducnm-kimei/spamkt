'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { copyWeekBody, isMonday, REPEAT_WEEKS_MAX, validRepeatWeeks } from '@/lib/shifts/grid';
import {
  formatDayMonth,
  shiftWriteErrorKey,
  useCopyShiftWeek,
  type ShiftCopyResult,
} from '@/lib/shifts/mutations';
import { ShiftWriteNotice } from './assign-shift-dialog';

const WEEK_OPTIONS = Array.from({ length: REPEAT_WEEKS_MAX }, (_, i) => i + 1);

export function WeekActions({
  branchId,
  monday,
  userId,
  allowCopy = true,
  onAssign,
  onForbidden,
}: Readonly<{
  branchId: string;
  monday: string;
  /** Person selected in the tab Theo người, else null (all people). */
  userId: string | null;
  /** Copy-week and repeat controls; hidden on the day tab. */
  allowCopy?: boolean;
  onAssign: () => void;
  onForbidden: () => void;
}>) {
  const t = useTranslations('schedule');
  const { toast } = useToast();
  const copy = useCopyShiftWeek(branchId);
  const [weeks, setWeeks] = useState(4);
  const [result, setResult] = useState<ShiftCopyResult | null>(null);
  const errorKey = copy.isError ? shiftWriteErrorKey(copy.error) : null;
  const canRun = isMonday(monday) && !copy.isPending;

  const run = (mode: 'previous' | 'repeat') => {
    setResult(null);
    copy.mutate(copyWeekBody(mode, monday, weeks, userId), {
      onSuccess: (data) => {
        setResult(data);
        if (data.affectedAppointmentIds.length > 0)
          toast({
            title: t('assign.affected', { count: data.affectedAppointmentIds.length }),
            kind: 'info',
          });
      },
      onError: (error) => {
        if (shiftWriteErrorKey(error) === 'forbidden') onForbidden();
      },
    });
  };

  return (
    <div role="group" aria-label={t('weekActions.label')} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={onAssign}>{t('assign.open')}</Button>
        {allowCopy ? (
          <>
            <Button variant="outline" disabled={!canRun} onClick={() => run('previous')}>
              {t('weekActions.copyPrevious')}
            </Button>
            <label className="flex items-center gap-2 text-sm font-medium">
              <span>{t('weekActions.repeatCount')}</span>
              <select
                className="h-11 rounded-control border border-line bg-surface-raised px-2 text-sm text-ink"
                value={weeks}
                onChange={(event) => setWeeks(Number(event.target.value))}
              >
                {WEEK_OPTIONS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <Button
              variant="outline"
              disabled={!canRun || !validRepeatWeeks(weeks)}
              onClick={() => run('repeat')}
            >
              {t('weekActions.repeat', { count: weeks })}
            </Button>
          </>
        ) : null}
      </div>
      {errorKey ? <ShiftWriteNotice errorKey={errorKey} error={copy.error} /> : null}
      {result ? (
        <Notice tone="info" live>
          <div>
            <p>{t('weekActions.copied', { count: result.created })}</p>
            {result.skipped.length > 0 ? (
              <p>
                {t('weekActions.skipped', {
                  dates: [...new Set(result.skipped.map((s) => s.workDate))]
                    .map(formatDayMonth)
                    .join(', '),
                })}
              </p>
            ) : null}
          </div>
        </Notice>
      ) : null}
    </div>
  );
}
