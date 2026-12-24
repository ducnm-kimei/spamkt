'use client';
// One package of the signed-in customer: progress, the timeline of done sessions, the upcoming
// appointments and the sessions still to do. The server filters by owner and never sends
// reasons, staff names or prices, so none can show here.
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect } from 'react';
import { vnTime } from '../lib/booking/time';
import { bookingErrorKind } from '../lib/booking/errors';
import { t } from '../lib/i18n';
import { ME_KEY, isUnauthenticated } from '../lib/portal/booking';
import {
  dayOfInstant,
  expiryBadge,
  formatDate,
  packageStatusView,
} from '../lib/portal/package-view';
import { usePackage, usePackageSessions } from '../lib/portal/packages';
import { ClinicalSection } from './clinical-section';
import { CustomerShell, UnavailableNotice } from './customer-shell';
import { GuestTab } from './guest-tab';

type Detail = NonNullable<ReturnType<typeof usePackage>['data']>;

function Timeline({ id }: Readonly<{ id: string }>) {
  const query = usePackageSessions(id);
  const rows = query.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section aria-labelledby="khach-timeline-t">
      <h2 className="khach-section-title" id="khach-timeline-t">
        {t('treatments.timeline')}
      </h2>
      {query.isError && (
        <div className="khach-card" role="alert">
          <p>
            <strong>{t('treatments.timelineError')}</strong>
          </p>
          <button className="khach-action" onClick={() => void query.refetch()} type="button">
            {t('errors.retry')}
          </button>
        </div>
      )}
      {query.isPending ? (
        <div aria-label={t('treatments.loadingDetail')} className="khach-skeleton" role="status">
          <div aria-hidden="true" className="khach-skeleton-block" />
        </div>
      ) : rows.length === 0 ? (
        !query.isError && <p className="khach-description">{t('treatments.timelineEmpty')}</p>
      ) : (
        <ol className="khach-timeline">
          {rows.map((row) => (
            <li key={row.id}>
              <span aria-hidden="true" className="khach-timeline-mark">
                ✓
              </span>
              <span>
                {dayOfInstant(row.at)} {row.serviceName} (
                {t(row.source === 'auto' ? 'treatments.sourceAuto' : 'treatments.sourceManual')})
              </span>
            </li>
          ))}
        </ol>
      )}
      {query.hasNextPage && rows.length > 0 && (
        <button
          className="khach-action"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
          type="button"
        >
          {t('treatments.moreSessions')}
        </button>
      )}
      <p aria-live="polite" className="khach-visually-hidden">
        {query.isFetchingNextPage ? t('treatments.loadingMore') : ''}
      </p>
    </section>
  );
}

function Upcoming({ pkg }: Readonly<{ pkg: Detail }>) {
  return (
    <section aria-labelledby="khach-upcoming-t">
      <h2 className="khach-section-title" id="khach-upcoming-t">
        {t('treatments.upcoming')}
      </h2>
      {pkg.upcoming.length === 0 ? (
        <p className="khach-description">{t('treatments.upcomingEmpty')}</p>
      ) : (
        <>
          <ul className="khach-timeline">
            {pkg.upcoming.map((u) => (
              <li key={u.id}>
                <span aria-hidden="true" className="khach-timeline-mark" />
                <span>
                  {t('treatments.upcomingAt', {
                    date: dayOfInstant(u.startsAt),
                    time: vnTime(u.startsAt),
                    branch: u.branchName,
                  })}{' '}
                  · {u.serviceName}
                </span>
              </li>
            ))}
          </ul>
          {pkg.reminderText !== null && <p className="khach-description">{pkg.reminderText}</p>}
        </>
      )}
    </section>
  );
}

function Remaining({ pkg }: Readonly<{ pkg: Detail }>) {
  // Lines of a time package have no session count, so nothing is "left to do" on them. `remaining`
  // already leaves out sessions converted to balance; included minus used would still count them.
  const todo = pkg.items.flatMap(({ id, serviceName, used, remaining }) =>
    remaining !== null && remaining > 0
      ? [{ id, serviceName, from: used + 1, to: used + remaining }]
      : [],
  );
  if (todo.length === 0) return null;
  return (
    <section aria-labelledby="khach-remaining-t">
      <h2 className="khach-section-title" id="khach-remaining-t">
        {t('treatments.remaining')}
      </h2>
      <ul className="khach-timeline">
        {todo.map(({ id, serviceName, from, to }) => (
          <li className="khach-timeline-todo" key={id}>
            {from === to
              ? t('treatments.remainingOne', { n: from, name: serviceName })
              : t('treatments.remainingRange', { from, to, name: serviceName })}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Content({ pkg }: Readonly<{ pkg: Detail }>) {
  const view = packageStatusView(pkg.displayStatus);
  const expiry = expiryBadge(pkg.daysLeft);
  const open = pkg.displayStatus === 'active' || pkg.displayStatus === 'near_empty';
  return (
    <>
      <section className="khach-card khach-package">
        <div className="khach-package-head">
          <span className="khach-badges">
            <span className={`khach-badge khach-tone-${view.tone}`}>{t(view.labelKey)}</span>
            {expiry && (
              <span className="khach-badge khach-tone-warn">
                {t(expiry.labelKey, { days: expiry.days })}
              </span>
            )}
          </span>
        </div>
        {pkg.totalSessions === null ? (
          <span>{t('treatments.progressUnlimited', { used: pkg.usedSessions })}</span>
        ) : (
          <>
            <progress
              aria-label={t('treatments.progressLabel', {
                title: pkg.title,
                used: pkg.usedSessions,
                total: pkg.totalSessions,
              })}
              className="khach-progress"
              max={pkg.totalSessions}
              value={pkg.usedSessions}
            />
            <span>
              {t('treatments.progress', { used: pkg.usedSessions, total: pkg.totalSessions })}
            </span>
          </>
        )}
        <ul className="khach-package-items">
          {pkg.items.map((item) => (
            <li key={item.id}>
              {item.sessionsIncluded === null ? (
                <span>
                  {t('treatments.itemUnlimited', { name: item.serviceName, used: item.used })}
                </span>
              ) : (
                <>
                  <span>
                    {t('treatments.item', {
                      name: item.serviceName,
                      used: item.used,
                      total: item.sessionsIncluded,
                    })}
                  </span>
                  <progress
                    aria-label={t('treatments.progressLabel', {
                      title: item.serviceName,
                      used: item.used,
                      total: item.sessionsIncluded,
                    })}
                    className="khach-progress"
                    max={item.sessionsIncluded}
                    value={item.used}
                  />
                </>
              )}
            </li>
          ))}
        </ul>
        {pkg.expiresOn && (
          <p className="khach-package-meta">
            {t('treatments.expires', { date: formatDate(pkg.expiresOn) })}
          </p>
        )}
      </section>
      <Timeline id={pkg.id} />
      {open && <Upcoming pkg={pkg} />}
      {open && <Remaining pkg={pkg} />}
      <ClinicalSection packageId={pkg.id} />
    </>
  );
}

function Body({ id }: Readonly<{ id: string }>) {
  const queryClient = useQueryClient();
  const query = usePackage(id);
  const unauthenticated = query.isError && isUnauthenticated(query.error);

  useEffect(() => {
    if (unauthenticated) void queryClient.resetQueries({ queryKey: ME_KEY });
  }, [unauthenticated, queryClient]);

  if (unauthenticated) return <GuestTab tab="lieu-trinh" />;
  if (query.isPending) {
    return (
      <div aria-label={t('treatments.loadingDetail')} className="khach-skeleton" role="status">
        <div aria-hidden="true" className="khach-skeleton-block" />
        <div aria-hidden="true" className="khach-skeleton-block" />
      </div>
    );
  }
  if (query.isError) {
    const kind = bookingErrorKind(query.error);
    if (kind === 'unavailable') return <UnavailableNotice />;
    if (kind === 'notFound') {
      return (
        <section className="khach-card" role="status">
          <p>
            <strong>{t('treatments.notFound')}</strong>
          </p>
          <Link href="/lieu-trinh">{t('treatments.notFoundBack')}</Link>
        </section>
      );
    }
    return (
      <section className="khach-card" role="alert">
        <p>
          <strong>{t('errors.generic')}</strong>
        </p>
        <button className="khach-action" onClick={() => void query.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  }
  return <Content pkg={query.data} />;
}

/** `id` is a lower-case UUID; the route checked its shape before rendering this. */
export function PackageDetail({ id }: Readonly<{ id: string }>) {
  const query = usePackage(id);
  return (
    <CustomerShell title={query.data?.title ?? t('tabs.treatments')}>
      <Link aria-label={t('treatments.back')} className="khach-back" href="/lieu-trinh">
        <span aria-hidden="true">‹</span>
      </Link>
      <Body id={id} />
    </CustomerShell>
  );
}
