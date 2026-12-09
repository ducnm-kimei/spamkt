'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { shiftTemplatesKey, useShiftTemplates } from '@/lib/shift/templates';
import { dayVersion, segmentsText, type ShiftRow } from '@/lib/shifts/grid';
import {
  formatDayMonth,
  overlapDatesOf,
  shiftWriteErrorKey,
  useSetShiftDay,
  type ShiftWriteErrorKey,
} from '@/lib/shifts/mutations';

export type AssignCell = { userId: string; workDate: string };
const DAY_OFF = 'day-off';

/** Message of a failed shift write (never the server detail: it may echo data). */
export function ShiftWriteNotice({
  errorKey,
  error,
}: Readonly<{ errorKey: ShiftWriteErrorKey; error: unknown }>) {
  const t = useTranslations('schedule.assign');
  if (errorKey === 'forbidden' || errorKey === 'gone') return null;
  const text =
    errorKey === 'overlap'
      ? t('overlap', { dates: overlapDatesOf(error).map(formatDayMonth).join(', ') })
      : t(errorKey);
  return (
    <Notice tone={errorKey === 'conflict' ? 'warning' : 'danger'} live>
      {text}
    </Notice>
  );
}

export function AssignShiftDialog({
  branchId,
  cell,
  personName,
  shifts,
  onClose,
  onForbidden,
}: Readonly<{
  branchId: string;
  cell: AssignCell | null;
  personName: string;
  shifts: readonly ShiftRow[];
  onClose: () => void;
  onForbidden: () => void;
}>) {
  const t = useTranslations('schedule.assign');
  const { toast } = useToast();
  const client = useQueryClient();
  const templates = useShiftTemplates(branchId);
  const save = useSetShiftDay(branchId);
  const [choice, setChoice] = useState('');
  const active = (templates.data?.items ?? []).filter((item) => item.status === 'active');
  const errorKey = save.isError ? shiftWriteErrorKey(save.error) : null;

  const close = () => {
    save.reset();
    setChoice('');
    onClose();
  };

  const submit = () => {
    if (!cell || !choice) return;
    save.mutate(
      {
        userId: cell.userId,
        workDate: cell.workDate,
        version: dayVersion(shifts, cell.userId, cell.workDate),
        templateIds: choice === DAY_OFF ? [] : [choice],
      },
      {
        onSuccess: (result) => {
          if (result.affectedAppointmentIds.length > 0)
            toast({
              title: t('affected', { count: result.affectedAppointmentIds.length }),
              kind: 'info',
            });
          close();
        },
        onError: (error) => {
          const key = shiftWriteErrorKey(error);
          if (key === 'archived' || key === 'notEligible')
            void client.invalidateQueries({ queryKey: shiftTemplatesKey(branchId) });
          if (key === 'forbidden') {
            onForbidden();
            close();
          } else if (key === 'gone') close();
        },
      },
    );
  };

  return (
    <Dialog
      open={cell !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={t('title')}
      description={cell ? `${personName} · ${formatDayMonth(cell.workDate)}` : undefined}
      footer={
        <>
          <Button variant="outline" onClick={close}>
            {t('cancel')}
          </Button>
          <Button
            onClick={submit}
            disabled={!choice || save.isPending}
            aria-disabled={save.isPending}
          >
            {t('save')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {errorKey ? <ShiftWriteNotice errorKey={errorKey} error={save.error} /> : null}
        {templates.isPending ? (
          <p role="status" className="text-sm text-ink-muted">
            {t('templatesLoading')}
          </p>
        ) : (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">{t('choose')}</legend>
            {active.length === 0 ? (
              <p className="text-sm text-ink-muted">{t('noTemplates')}</p>
            ) : null}
            {active.map((item) => (
              <label key={item.id} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name="shift-choice"
                  className="mt-1"
                  checked={choice === item.id}
                  onChange={() => setChoice(item.id)}
                />
                <span>
                  <span className="font-medium">{item.name}</span>
                  <span className="block text-ink-muted">{segmentsText(item.segments)}</span>
                </span>
              </label>
            ))}
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="shift-choice"
                className="mt-1"
                checked={choice === DAY_OFF}
                onChange={() => setChoice(DAY_OFF)}
              />
              <span className="font-medium">{t('dayOff')}</span>
            </label>
          </fieldset>
        )}
      </div>
    </Dialog>
  );
}
