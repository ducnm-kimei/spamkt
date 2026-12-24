'use client';
// The public branch pages: the list of published branches and one branch with its address, opening
// hours (today in bold with open/closed now, Vietnam time), closures of the next 30 days, its
// published contact and the services offered there. Each state answers without fake data.
import { MapPin } from 'lucide-react';
import Link from 'next/link';
import { t } from '../lib/i18n';
import {
  formatDateVn,
  groupOpeningHours,
  openState,
  upcomingClosures,
  type HoursGroup,
} from '../lib/portal/hours';
import {
  formatVnd,
  nationalPhone,
  publicErrorKind,
  useBranch,
  useBranches,
  type PublicBranchDetail,
} from '../lib/portal/public';
import { saveDraft } from '../lib/return-flow';
import { CustomerShell, UnavailableNotice } from './customer-shell';

type WeekdayKey = '1' | '2' | '3' | '4' | '5' | '6' | '7';

function dayLabel(weekday: number): string {
  return t(`hours.weekday.${String(weekday) as WeekdayKey}`);
}

function groupLabel(group: HoursGroup): string {
  return group.from === group.to
    ? dayLabel(group.from)
    : `${dayLabel(group.from)}–${dayLabel(group.to)}`;
}

function Skeleton() {
  return (
    <div aria-label={t('branch.loading')} className="khach-skeleton" role="status">
      <div aria-hidden="true" className="khach-skeleton-block" />
      <div aria-hidden="true" className="khach-skeleton-block" />
    </div>
  );
}

function RetryNotice({ error, onRetry }: Readonly<{ error: unknown; onRetry: () => void }>) {
  const kind = publicErrorKind(error);
  return (
    <section className="khach-card" role="alert">
      <p>
        <strong>
          {t(
            kind === 'network'
              ? 'errors.network'
              : kind === 'rateLimited'
                ? 'errors.rateLimited'
                : 'errors.generic',
          )}
        </strong>
      </p>
      <button className="khach-action" onClick={onRetry} type="button">
        {t('errors.retry')}
      </button>
    </section>
  );
}

function BackLink() {
  return (
    <Link aria-label={t('branch.back')} className="khach-back" href="/co-so">
      <span aria-hidden="true">‹</span>
    </Link>
  );
}

export function BranchList() {
  const query = useBranches();

  return (
    <CustomerShell title={t('branch.title')}>
      {query.isPending ? (
        <Skeleton />
      ) : query.isError ? (
        ['unavailable', 'notFound'].includes(publicErrorKind(query.error)) ? (
          <UnavailableNotice />
        ) : (
          <RetryNotice error={query.error} onRetry={() => void query.refetch()} />
        )
      ) : query.data.branches.length === 0 ? (
        <section className="khach-card">
          <p>{t('branch.empty')}</p>
        </section>
      ) : (
        <ul className="khach-list">
          {query.data.branches.map((branch) => (
            <li key={branch.id}>
              <Link className="khach-card khach-card-link" href={`/co-so/${branch.id}`}>
                <p>
                  <strong>{branch.name}</strong>
                </p>
                {branch.address !== null && <p>{branch.address}</p>}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </CustomerShell>
  );
}

function OpeningHours({ branch }: Readonly<{ branch: PublicBranchDetail }>) {
  const now = Date.now();
  const groups = groupOpeningHours(branch.openingHours);
  const today = openState(branch.openingHours, now, branch.closures);

  return (
    <dl className="khach-hours">
      {groups.map((group) => {
        const label = groupLabel(group);
        const hours = group.ranges.length === 0 ? t('hours.closed') : group.ranges.join(', ');
        const isToday = group.from <= today.weekday && today.weekday <= group.to;
        return (
          <div className={isToday ? 'khach-today' : undefined} key={group.from}>
            <dt>{isToday ? <strong>{label}</strong> : label}</dt>
            <dd>
              {isToday ? <strong>{hours}</strong> : hours}
              {isToday && (
                <span className={today.open ? 'khach-badge khach-badge-open' : 'khach-badge'}>
                  {t(today.open ? 'hours.openNow' : 'hours.closedNow')}
                </span>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function BranchContent({ branch }: Readonly<{ branch: PublicBranchDetail }>) {
  const closures = upcomingClosures(branch.closures, Date.now());

  return (
    <>
      <section className="khach-card">
        {branch.address !== null && (
          <p className="khach-address">
            <MapPin aria-hidden="true" size={18} />
            <span>
              <span className="khach-visually-hidden">{t('branch.address')}: </span>
              {branch.address}
            </span>
          </p>
        )}
        <h2 className="khach-section-title" id="khach-gio-mo-cua">
          {t('branch.hours')}
        </h2>
        <OpeningHours branch={branch} />
        {closures.length > 0 && (
          <>
            <h2 className="khach-section-title" id="khach-ngay-nghi">
              {t('branch.closures')}
            </h2>
            <ul aria-labelledby="khach-ngay-nghi" className="khach-closures">
              {closures.map((closure) => (
                <li key={closure.date}>{formatDateVn(closure.date)}</li>
              ))}
            </ul>
          </>
        )}
        {(branch.publicPhoneE164 !== null || branch.zaloUrl !== null) && (
          <div className="khach-actions">
            {branch.publicPhoneE164 !== null && (
              <a className="khach-action" href={`tel:${branch.publicPhoneE164}`}>
                {`${t('branch.call')} ${nationalPhone(branch.publicPhoneE164)}`}
              </a>
            )}
            {branch.zaloUrl !== null && (
              <a
                aria-label={`${t('branch.zalo')} ${t('home.newTab')}`}
                className="khach-action"
                href={branch.zaloUrl}
                rel="noopener noreferrer"
                target="_blank"
              >
                {t('branch.zalo')}
              </a>
            )}
          </div>
        )}
      </section>
      <Link
        className="khach-action"
        href="/dat-lich"
        onClick={() => saveDraft({ branchId: branch.id })}
      >
        {t('booking.cta')}
      </Link>
      {branch.services.length > 0 && (
        <section aria-labelledby="khach-dich-vu-co-so">
          <h2 className="khach-section-title" id="khach-dich-vu-co-so">
            {t('branch.servicesHere')}
          </h2>
          <ul className="khach-list">
            {branch.services.map((service) => (
              <li className="khach-row" key={service.id}>
                <p>
                  <Link className="khach-row-link" href={`/dich-vu/${service.id}`}>
                    {service.name}
                  </Link>
                </p>
                <p>
                  {service.category !== null
                    ? `${service.category} · ${t('home.minutes', { n: service.durationMinutes })}`
                    : t('home.minutes', { n: service.durationMinutes })}
                </p>
                {service.referencePriceVnd != null && (
                  <p className="khach-row-price">
                    {t('home.priceFrom', { price: formatVnd(service.referencePriceVnd) })}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/** `id` is a lower-case UUID; the route checked its shape before rendering this. */
export function BranchDetail({ id }: Readonly<{ id: string }>) {
  const query = useBranch(id);
  const kind = query.isError ? publicErrorKind(query.error) : null;

  return (
    <CustomerShell title={query.data?.name ?? t('branch.title')}>
      <BackLink />
      {query.isPending ? (
        <Skeleton />
      ) : query.isError ? (
        kind === 'unavailable' ? (
          <UnavailableNotice />
        ) : kind === 'notFound' ? (
          <section className="khach-card" role="status">
            <p>
              <strong>{t('branch.notFound')}</strong>
            </p>
            <Link href="/">{t('notFound.back')}</Link>
          </section>
        ) : (
          <RetryNotice error={query.error} onRetry={() => void query.refetch()} />
        )
      ) : (
        <BranchContent branch={query.data} />
      )}
    </CustomerShell>
  );
}
