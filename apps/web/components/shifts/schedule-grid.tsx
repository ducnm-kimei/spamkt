'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import type { Appointment } from '@/lib/appointments/model';
import {
  cellState,
  columnBlocks,
  dayTimeOff,
  gridRows,
  weekMatrix,
  type Performer,
  type ShiftSegment,
  type TimeOffItem,
} from '@/lib/shifts/grid';
import { formatDayMonth } from '@/lib/shifts/mutations';
import { cn } from '@/lib/utils';
import { ScheduleAppointment } from './schedule-list';

type Column = { userId: string | null; name: string };
const cellBase = 'border border-line px-2 py-1 align-top text-xs';

function StateText({ state }: Readonly<{ state: 'time_off' | 'time_off_pending' | 'off_shift' }>) {
  const t = useTranslations('schedule');
  return (
    <span className="font-medium">
      {state === 'time_off'
        ? t('timeOff')
        : state === 'time_off_pending'
          ? t('timeOffPending')
          : t('offShift')}
    </span>
  );
}

function CellContent({
  onAssign,
  label,
  children,
}: Readonly<{ onAssign?: () => void; label: string; children: ReactNode }>) {
  if (!onAssign) return children;
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onAssign}
      className="block min-h-11 w-full text-left focus-visible:outline-2 focus-visible:outline-brand"
    >
      {children}
    </button>
  );
}

const stateClass = {
  worked: 'bg-surface',
  off_shift: 'bg-line/60 text-ink-muted',
  time_off: 'bg-danger-soft text-danger',
  time_off_pending: 'bg-warning-soft text-warning',
} as const;

export function DayGrid({
  date,
  roster,
  shifts,
  timeOff,
  appts,
  unassignedName,
  onAssign,
}: Readonly<{
  date: string;
  roster: readonly Performer[];
  shifts: readonly ShiftSegment[];
  timeOff: readonly TimeOffItem[];
  appts: readonly Appointment[];
  unassignedName: string | null;
  /** Only given to people with shift.manage: the cell becomes a button. */
  onAssign?: (cell: { userId: string; workDate: string }) => void;
}>) {
  const t = useTranslations('schedule');
  const rows = gridRows(date, shifts, appts);
  const columns: Column[] = [
    ...(unassignedName === null ? [] : [{ userId: null, name: unassignedName }]),
    ...roster.map((p) => ({ userId: p.userId, name: p.displayName })),
  ];
  const blocks = columns.map((column) =>
    columnBlocks(
      rows,
      appts.filter((a) => a.performerUserId === column.userId),
    ),
  );
  return (
    <div className="hidden overflow-x-auto lg:block">
      <table className="w-full min-w-[40rem] table-fixed border-collapse text-ink">
        <caption className="sr-only">{t('gridLabel')}</caption>
        <thead>
          <tr>
            <th scope="col" className={cn(cellBase, 'w-16 text-left')}>
              {t('time')}
            </th>
            {columns.map((column) => (
              <th
                key={column.userId ?? 'unassigned'}
                scope="col"
                className={cn(cellBase, 'text-left')}
              >
                {column.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={row.startMin}>
              <th scope="row" className={cn(cellBase, 'text-left font-normal text-ink-muted')}>
                {row.label}
              </th>
              {columns.map((column, c) => {
                const own = blocks[c] ?? [];
                const block = own.find((b) => b.rowIndex === rowIndex);
                const covered = own.some(
                  (b) => rowIndex > b.rowIndex && rowIndex < b.rowIndex + b.span,
                );
                if (covered) return null;
                const state =
                  column.userId === null
                    ? 'worked'
                    : cellState(
                        { userId: column.userId, date, rowStartMin: row.startMin },
                        shifts,
                        timeOff,
                      );
                return (
                  <td
                    key={column.userId ?? 'unassigned'}
                    rowSpan={block?.span}
                    className={cn(cellBase, stateClass[state])}
                  >
                    {block ? (
                      <div className="flex flex-col gap-1">
                        {block.items.map((a) => (
                          <ScheduleAppointment key={a.id} appointment={a} />
                        ))}
                      </div>
                    ) : (
                      <CellContent
                        onAssign={
                          column.userId && onAssign
                            ? () => onAssign({ userId: column.userId as string, workDate: date })
                            : undefined
                        }
                        label={t('assign.cellLabel', {
                          name: column.name,
                          date: formatDayMonth(date),
                        })}
                      >
                        {state === 'worked' ? (
                          <span className="sr-only">{column.userId ? t('inShift') : ''}</span>
                        ) : (
                          <StateText state={state} />
                        )}
                      </CellContent>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const dayHeader = (date: string) =>
  new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    weekday: 'short',
    day: '2-digit',
    month: '2-digit',
  }).format(new Date(`${date}T12:00:00+07:00`));

export function WeekGrid({
  monday,
  roster,
  shifts,
  timeOff,
  onSelectDay,
  onAssign,
}: Readonly<{
  monday: string;
  roster: readonly Performer[];
  shifts: readonly ShiftSegment[];
  timeOff: readonly TimeOffItem[];
  onSelectDay: (date: string) => string;
  /** Only given to people with shift.manage: the cell becomes a button. */
  onAssign?: (cell: { userId: string; workDate: string }) => void;
}>) {
  const t = useTranslations('schedule');
  const matrix = weekMatrix(roster, shifts, monday);
  return (
    <div className="hidden overflow-x-auto lg:block">
      <table className="w-full min-w-[40rem] table-fixed border-collapse text-ink">
        <caption className="sr-only">{t('weekLabel')}</caption>
        <thead>
          <tr>
            <th scope="col" className={cn(cellBase, 'w-36 text-left')}>
              {t('person')}
            </th>
            {(matrix[0]?.days ?? []).map((day) => (
              <th key={day.date} scope="col" className={cn(cellBase, 'text-left')}>
                <Link
                  href={onSelectDay(day.date)}
                  className="underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-brand"
                >
                  {dayHeader(day.date)}
                </Link>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {matrix.map((person) => (
            <tr key={person.userId}>
              <th scope="row" className={cn(cellBase, 'text-left')}>
                {person.name}
              </th>
              {person.days.map((day) => {
                const off = dayTimeOff(person.userId, day.date, timeOff);
                const state = off ?? (day.off ? 'off_shift' : 'worked');
                return (
                  <td key={day.date} className={cn(cellBase, stateClass[state])}>
                    <CellContent
                      onAssign={
                        onAssign
                          ? () => onAssign({ userId: person.userId, workDate: day.date })
                          : undefined
                      }
                      label={t('assign.cellLabel', {
                        name: person.name,
                        date: formatDayMonth(day.date),
                      })}
                    >
                      {off || day.off ? <StateText state={off ?? 'off_shift'} /> : null}
                      {day.labels.map((label) => (
                        <span key={label} className="block">
                          {label}
                        </span>
                      ))}
                    </CellContent>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
