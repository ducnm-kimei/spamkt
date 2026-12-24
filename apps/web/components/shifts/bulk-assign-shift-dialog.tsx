'use client';

import type { ShiftBulkPut } from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { shiftTemplatesKey, useShiftTemplates } from '@/lib/shift/templates';
import { segmentsText } from '@/lib/shifts/grid';
import { formatDayMonth, shiftWriteErrorKey, useBulkPutShifts } from '@/lib/shifts/mutations';
import {
  hasTemplateOverlap,
  selectAllDayTemplateIds,
  SHIFT_DAY_TEMPLATES_MAX,
} from '@/lib/shifts/selection';
import { ShiftWriteNotice } from './assign-shift-dialog';

const DAY_OFF = 'day-off';
type StaffMode = 'all' | 'some';
type Person = Readonly<{ id: string; name: string }>;

export function BulkAssignShiftDialog({
  open,
  onClose,
  branchId,
  roster,
  weekDates,
  defaultDates,
  defaultUserIds,
  onForbidden,
}: Readonly<{
  open: boolean;
  onClose: () => void;
  branchId: string;
  roster: readonly Person[];
  weekDates: readonly string[];
  defaultDates: readonly string[];
  defaultUserIds: readonly string[] | null;
  onForbidden: () => void;
}>) {
  const t = useTranslations('schedule.bulk');
  const ta = useTranslations('schedule.assign');
  const { toast } = useToast();
  const client = useQueryClient();
  const templates = useShiftTemplates(branchId);
  const save = useBulkPutShifts(branchId);
  const [staffMode, setStaffMode] = useState<StaffMode>('all');
  const [selectedUsers, setSelectedUsers] = useState<string[]>([]);
  const [selectedDates, setSelectedDates] = useState<string[]>([]);
  const [choice, setChoice] = useState<string[]>([]);

  const reset = () => {
    setStaffMode(defaultUserIds === null ? 'all' : 'some');
    setSelectedUsers(defaultUserIds === null ? [] : [...defaultUserIds]);
    setSelectedDates(defaultDates.filter((date) => weekDates.includes(date)));
    setChoice([]);
    save.reset();
  };
  // Re-initialise from the defaults every time the dialog opens.
  useEffect(() => {
    if (open) reset();
  }, [open]);

  const active = (templates.data?.items ?? []).filter((item) => item.status === 'active');
  const dayOff = choice.includes(DAY_OFF);
  const templateIds = choice.filter((id) => active.some((item) => item.id === id));
  const overlap = hasTemplateOverlap(active.filter((item) => templateIds.includes(item.id)));
  const hasChoice = dayOff || templateIds.length > 0;
  const userCount = staffMode === 'all' ? roster.length : selectedUsers.length;
  const canSave =
    userCount > 0 && selectedDates.length > 0 && hasChoice && !overlap && !save.isPending;
  const errorKey = save.isError ? shiftWriteErrorKey(save.error) : null;

  const close = () => {
    reset();
    onClose();
  };

  const submit = () => {
    if (!canSave) return;
    const body: ShiftBulkPut = {
      ...(staffMode === 'all' ? {} : { userIds: selectedUsers }),
      dates: selectedDates.toSorted(),
      templateIds: dayOff ? [] : templateIds,
    };
    save.mutate(body, {
      onSuccess: (result) => {
        if (result.created > 0)
          toast({ title: t('created', { count: result.created }), kind: 'info' });
        if (result.removed > 0)
          toast({ title: t('removed', { count: result.removed }), kind: 'info' });
        if (result.created === 0 && result.removed === 0)
          toast({ title: t('noChange'), kind: 'info' });
        if (result.affectedAppointmentIds.length > 0)
          toast({
            title: ta('affected', { count: result.affectedAppointmentIds.length }),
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
    });
  };

  const toggle = (list: string[], id: string): string[] =>
    list.includes(id) ? list.filter((item) => item !== id) : [...list, id];

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={t('title')}
      footer={
        <>
          <Button variant="outline" onClick={close}>
            {t('cancel')}
          </Button>
          <Button onClick={submit} disabled={!canSave} aria-disabled={!canSave}>
            {t('save')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {errorKey ? <ShiftWriteNotice errorKey={errorKey} error={save.error} /> : null}
        {overlap ? (
          <Notice tone="warning" live>
            {ta('selectedOverlap')}
          </Notice>
        ) : null}

        <fieldset className="flex flex-col gap-1" disabled={save.isPending}>
          <legend className="mb-1 text-sm font-medium">{t('staffLegend')}</legend>
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="radio"
              name="bulk-staff-mode"
              checked={staffMode === 'all'}
              onChange={() => setStaffMode('all')}
            />
            {t('staffAll', { count: roster.length })}
          </label>
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="radio"
              name="bulk-staff-mode"
              checked={staffMode === 'some'}
              onChange={() => setStaffMode('some')}
            />
            {t('staffSome')}
          </label>
          {staffMode === 'some' ? (
            <div className="flex flex-col gap-1 pl-6">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setSelectedUsers(roster.map((person) => person.id))}
                >
                  {t('selectAll')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setSelectedUsers([])}
                >
                  {t('clearAll')}
                </Button>
                <span role="status" className="text-sm text-ink-muted">
                  {t('selectedCount', { count: selectedUsers.length })}
                </span>
              </div>
              {roster.map((person) => (
                <label key={person.id} className="flex min-h-11 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={selectedUsers.includes(person.id)}
                    onChange={() => setSelectedUsers(toggle(selectedUsers, person.id))}
                  />
                  {person.name}
                </label>
              ))}
            </div>
          ) : null}
        </fieldset>

        <fieldset className="flex flex-col gap-2" disabled={save.isPending}>
          <legend className="mb-1 text-sm font-medium">{t('daysLegend')}</legend>
          <div className="flex flex-wrap gap-2">
            {weekDates.map((date, index) => {
              const on = selectedDates.includes(date);
              return (
                <button
                  key={date}
                  type="button"
                  aria-pressed={on}
                  className={`min-h-11 rounded-control border px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 ${
                    on ? 'border-brand bg-brand text-white' : 'border-line bg-surface-raised'
                  }`}
                  onClick={() => setSelectedDates(toggle(selectedDates, date))}
                >
                  {t('dayLabel', {
                    weekday: t(`weekday.d${index}` as 'weekday.d0'),
                    date: formatDayMonth(date),
                  })}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setSelectedDates([...weekDates])}
            >
              {t('wholeWeek')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setSelectedDates(defaultDates.filter((d) => weekDates.includes(d)))}
            >
              {t('viewedDay')}
            </Button>
          </div>
        </fieldset>

        {templates.isPending ? (
          <p role="status" className="text-sm text-ink-muted">
            {ta('templatesLoading')}
          </p>
        ) : (
          <fieldset className="flex flex-col gap-2" disabled={save.isPending}>
            <legend className="mb-1 text-sm font-medium">{t('templatesLegend')}</legend>
            <p className="text-sm text-ink-muted">
              {ta('selectionHint', { count: SHIFT_DAY_TEMPLATES_MAX })}
            </p>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 self-start"
              disabled={active.length === 0}
              onClick={() => setChoice(selectAllDayTemplateIds(active))}
            >
              {ta('allDay')}
            </Button>
            {active.length === 0 ? (
              <p className="text-sm text-ink-muted">{ta('noTemplates')}</p>
            ) : null}
            {active.map((item) => (
              <label key={item.id} className="flex min-h-11 items-start gap-2 py-2 text-sm">
                <input
                  type="checkbox"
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
                className="mt-1"
                checked={dayOff}
                onChange={(event) => setChoice(event.target.checked ? [DAY_OFF] : [])}
              />
              <span className="font-medium">{ta('dayOff')}</span>
            </label>
          </fieldset>
        )}

        <p className="text-sm text-ink-muted">{t('replaceNote')}</p>
        <p role="status" className="text-sm font-medium">
          {t('summary', { staff: userCount, days: selectedDates.length })}
        </p>
      </div>
    </Dialog>
  );
}
