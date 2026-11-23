'use client';

import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import type { Appointment } from '@/lib/appointments/model';
import { minuteLabel, vnMinutes, type CellState, type MobilePerson } from '@/lib/shifts/grid';

export const timeRange = (startsAt: string, endsAt: string) =>
  `${minuteLabel(vnMinutes(startsAt))}–${minuteLabel(vnMinutes(endsAt))}`;

const statusTone = (status: string) =>
  status === 'pending' ? 'warning' : status === 'confirmed' ? 'success' : 'neutral';

export function ScheduleAppointment({ appointment }: Readonly<{ appointment: Appointment }>) {
  const t = useTranslations('appointments');
  return (
    <Link
      href={`/lich-hen?id=${encodeURIComponent(appointment.id)}`}
      className="block rounded-control border border-line bg-surface-raised p-2 text-left text-xs text-ink hover:border-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
    >
      <span className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-semibold">{timeRange(appointment.startsAt, appointment.endsAt)}</span>
        <Badge tone={statusTone(appointment.status)}>{t(`status.${appointment.status}`)}</Badge>
      </span>
      <span className="mt-1 block font-medium">{appointment.customer.name}</span>
      <span className="block text-ink-muted">{appointment.serviceName}</span>
    </Link>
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
