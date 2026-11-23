'use client';
import { utcMsToLocal } from '@spamkt/shared';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { useAppointment } from '@/lib/appointments/detail';
import { AFFECTED_SHOWN } from '@/lib/shift/requests';

const hm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

export function AffectedList({ ids, count }: Readonly<{ ids: readonly string[]; count?: number }>) {
  const t = useTranslations('shiftRequests.affected');
  if (ids.length === 0) return null;
  const more = (count ?? ids.length) - AFFECTED_SHOWN;
  return (
    <div className="flex min-w-0 flex-col gap-2" aria-live="polite">
      <p className="text-sm font-medium">{t('heading')}</p>
      <ul className="flex flex-col gap-2">
        {ids.slice(0, AFFECTED_SHOWN).map((id) => (
          <AffectedRow key={id} id={id} />
        ))}
      </ul>
      {more > 0 ? <p className="text-sm text-ink-muted">{t('more', { n: more })}</p> : null}
    </div>
  );
}

function AffectedRow({ id }: Readonly<{ id: string }>) {
  const t = useTranslations('shiftRequests.affected');
  const query = useAppointment(id);
  if (query.isPending) return <li className="text-sm text-ink-muted">{t('loading')}</li>;
  if (query.isError || !query.data) return <li className="text-sm text-ink-muted">{t('gone')}</li>;
  const a = query.data;
  const start = utcMsToLocal(Date.parse(a.startsAt));
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm">
      <span className="font-medium">
        {start.date.slice(8, 10)}/{start.date.slice(5, 7)} {hm(start.minutes)}
      </span>
      <span className="break-words">{a.serviceName}</span>
      {a.customer.name ? (
        <span className="break-words text-ink-muted">{a.customer.name}</span>
      ) : null}
      <Link
        href={`/lich-hen?id=${id}`}
        className="inline-flex min-h-11 items-center text-brand underline"
      >
        {t('open')}
      </Link>
    </li>
  );
}
