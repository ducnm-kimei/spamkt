'use client';

import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { customerLabel } from '@/lib/appointments/customer-label';
import { Badge } from '@/components/ui/badge';
import type { Appointment } from '@/lib/appointments/model';
import { minuteLabel, vnMinutes, type CellState, type MobilePerson } from '@/lib/shifts/grid';
import { useScheduleMove } from './move-appointment-dialog';

export const timeRange = (startsAt: string, endsAt: string) =>
  `${minuteLabel(vnMinutes(startsAt))}–${minuteLabel(vnMinutes(endsAt))}`;

const statusTone = (status: string) =>
  status === 'pending' ? 'warning' : status === 'confirmed' ? 'success' : 'neutral';

export function ScheduleAppointment({
  appointment,
  draggable = false,
}: Readonly<{ appointment: Appointment; draggable?: boolean }>) {
  const t = useTranslations('appointments');
  const ts = useTranslations('schedule');
  const move = useScheduleMove();
  const movable = move?.canMove(appointment) ?? false;
  const drag = movable && draggable ? move : null;
  const time = timeRange(appointment.startsAt, appointment.endsAt);
  const card = (
    <Link
      href={`/lich-hen?id=${encodeURIComponent(appointment.id)}`}
      data-appointment-id={appointment.id}
      draggable={drag ? true : undefined}
      onDragStart={
        drag
          ? (event) => {
              event.dataTransfer.setData('text/plain', appointment.id);
              event.dataTransfer.effectAllowed = 'move';
              drag.dragRef.current = appointment.id;
            }
          : undefined
      }
      onDragEnd={
        drag
          ? () => {
              drag.dragRef.current = null;
            }
          : undefined
      }
      className="block rounded-control border border-line bg-surface-raised p-2 text-left text-xs text-ink hover:border-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
    >
      <span className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-semibold">{time}</span>
        <Badge tone={statusTone(appointment.status)}>{t(`status.${appointment.status}`)}</Badge>
      </span>
      <span className="mt-1 block font-medium">
        {customerLabel(appointment.customer.name, t('unnamedCustomer'))}
      </span>
      <span className="block text-ink-muted">{appointment.serviceName}</span>
    </Link>
  );
  if (!movable || !move) return card;
  return (
    <div className="flex flex-col gap-1">
      {card}
      <button
        type="button"
        aria-label={ts('move.openAria', {
          time,
          name: appointment.performerName ?? ts('unassigned'),
        })}
        onClick={() => move.open(appointment)}
        className="self-start rounded-control border border-line px-2 py-1 text-xs font-medium text-ink hover:border-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
      >
        {ts('move.open')}
      </button>
    </div>
  );
}

export function StateBadge({ state }: Readonly<{ state: CellState }>) {
  const t = useTranslations('schedule');
  if (state === 'worked') return <Badge tone="success">{t('inShift')}</Badge>;
  if (state === 'time_off') return <Badge tone="danger">{t('timeOff')}</Badge>;
  if (state === 'time_off_pending') return <Badge tone="warning">{t('timeOffPending')}</Badge>;
  return <Badge tone="neutral">{t('offShift')}</Badge>;
}

export function ScheduleList({ people }: Readonly<{ people: MobilePerson[] }>) {
  const t = useTranslations('schedule');
  return (
    <div className="flex flex-col gap-3">
      {people.map((person) => (
        <section
          key={person.userId ?? 'unassigned'}
          aria-label={person.name}
          className="rounded-card border border-line bg-surface p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-ink">{person.name}</h3>
            {person.userId ? <StateBadge state={person.state} /> : null}
          </div>
          {person.entries.length === 0 ? (
            <p className="mt-2 text-sm text-ink-muted">{t('noEntries')}</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-2">
              {person.entries.map((entry, index) => (
                <li key={`${entry.kind}-${entry.startsAt}-${index}`} className="flex gap-3 text-sm">
                  <span className="w-24 shrink-0 font-medium text-ink">
                    {entry.kind === 'time_off' || entry.kind === 'time_off_pending'
                      ? entry.allDay
                        ? ''
                        : timeRange(entry.startsAt, entry.endsAt)
                      : timeRange(entry.startsAt, entry.endsAt)}
                  </span>
                  <span className="min-w-0 flex-1">
                    {entry.kind === 'shift' ? (
                      <span className="text-ink-muted">{t('shift')}</span>
                    ) : entry.kind === 'appointment' ? (
                      <ScheduleAppointment appointment={entry.appointment} />
                    ) : (
                      <StateBadge state={entry.kind} />
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}
