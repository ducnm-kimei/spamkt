'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { shiftTemplatesKey, useShiftTemplates } from '@/lib/shift/templates';
import { dayVersion, segmentsText, type ShiftDto } from '@/lib/shifts/grid';
import {
  formatDayMonth,
  overlapDatesOf,
  shiftWriteErrorKey,
  useSetShiftDay,
  type ShiftWriteErrorKey,
} from '@/lib/shifts/mutations';
import {
  hasTemplateOverlap,
  selectAllDayTemplateIds,
  SHIFT_DAY_TEMPLATES_MAX,
} from '@/lib/shifts/selection';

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
  shifts: readonly ShiftDto[];
  onClose: () => void;
  onForbidden: () => void;
}>) {
  const t = useTranslations('schedule.assign');
  const { toast } = useToast();
  const client = useQueryClient();
  const templates = useShiftTemplates(branchId);
  const save = useSetShiftDay(branchId);
  const [choice, setChoice] = useState<string[] | null>(null);
  const active = (templates.data?.items ?? []).filter((item) => item.status === 'active');
  const chosen = choice ?? [
    ...new Set(
      shifts
        .filter((shift) => shift.userId === cell?.userId && shift.workDate === cell?.workDate)
        .flatMap((shift) => (shift.templateId ? [shift.templateId] : [])),
    ),
  ];
  const dayOff = chosen.includes(DAY_OFF);
  const templateIds = chosen.filter((id) => active.some((item) => item.id === id));
  const selected = active.filter((item) => templateIds.includes(item.id));
  const overlap = hasTemplateOverlap(selected);
  const hasChoice = dayOff || templateIds.length > 0;
  const errorKey = save.isError ? shiftWriteErrorKey(save.error) : null;

  const close = () => {
    save.reset();
    setChoice(null);
    onClose();
  };

  const submit = () => {
    if (!cell || !hasChoice || save.isPending) return;
    save.mutate(
      {
        userId: cell.userId,
        workDate: cell.workDate,
        version: dayVersion(shifts, cell.userId, cell.workDate),
        templateIds: dayOff ? [] : templateIds,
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
            disabled={!hasChoice || save.isPending}
            aria-disabled={!hasChoice || save.isPending}
          >
            {t('save')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {errorKey ? <ShiftWriteNotice errorKey={errorKey} error={save.error} /> : null}
        {overlap ? (
          <Notice tone="warning" live>
            {t('selectedOverlap')}
          </Notice>
        ) : null}
        {templates.isPending ? (
          <p role="status" className="text-sm text-ink-muted">
            {t('templatesLoading')}
          </p>
        ) : (
          <fieldset className="flex flex-col gap-2" disabled={save.isPending}>
            <legend className="mb-1 text-sm font-medium">{t('choose')}</legend>
            <p className="text-sm text-ink-muted">
              {t('selectionHint', { count: SHIFT_DAY_TEMPLATES_MAX })}
            </p>
            <Button
              type="button"
              variant="outline"
              className="self-start"
              disabled={active.length === 0}
              onClick={() => setChoice(selectAllDayTemplateIds(active))}
            >
              {t('allDay')}
            </Button>
            {active.length === 0 ? (
              <p className="text-sm text-ink-muted">{t('noTemplates')}</p>
            ) : null}
            {active.map((item) => (
              <label key={item.id} className="flex min-h-11 items-start gap-2 py-2 text-sm">
                <input
                  type="checkbox"
                  name="shift-choice"
                  className="mt-1"
                  checked={templateIds.includes(item.id)}
                  disabled={
                    !templateIds.includes(item.id) && templateIds.length >= SHIFT_DAY_TEMPLATES_MAX
                  }
                  onChange={(event) =>
                    setChoice(
                      event.target.checked
                        ? [...templateIds, item.id]
                        : templateIds.filter((id) => id !== item.id),
                    )
                  }
                />
                <span>
                  <span className="font-medium">{item.name}</span>
                  <span className="block text-ink-muted">{segmentsText(item.segments)}</span>
                </span>
              </label>
            ))}
            <label className="flex min-h-11 items-start gap-2 py-2 text-sm">
              <input
                type="checkbox"
                name="shift-choice"
                className="mt-1"
                checked={dayOff}
                onChange={(event) => setChoice(event.target.checked ? [DAY_OFF] : [])}
              />
              <span className="font-medium">{t('dayOff')}</span>
            </label>
          </fieldset>
        )}
      </div>
    </Dialog>
  );
}
