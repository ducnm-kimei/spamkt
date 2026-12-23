'use client';
// The signed-in "Liệu trình" tab: a summary and one card per package with progress. The server
// filters by owner; this view never shows prices, notes or ids beyond the detail link.
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect } from 'react';
import { bookingErrorKind } from '../lib/booking/errors';
import { t } from '../lib/i18n';
import { ME_KEY, isUnauthenticated, useMe } from '../lib/portal/booking';
import {
  dayOfInstant,
  expiryBadge,
  formatDate,
  packageStatusView,
} from '../lib/portal/package-view';
import { usePackages } from '../lib/portal/packages';
import { UnavailableNotice } from './customer-shell';
import { GuestTab } from './guest-tab';

function Loading() {
  return (
    <div aria-label={t('treatments.loading')} className="khach-skeleton" role="status">
      <div aria-hidden="true" className="khach-skeleton-block" />
    </div>
  );
}

function ErrorCard({ onRetry }: Readonly<{ onRetry: () => void }>) {
  return (
    <section className="khach-card" role="alert">
      <p>
        <strong>{t('errors.generic')}</strong>
      </p>
      <button className="khach-action" onClick={onRetry} type="button">
        {t('errors.retry')}
      </button>
    </section>
  );
}

function PackageList() {
  const queryClient = useQueryClient();
  const query = usePackages();
  const unauthenticated = query.isError && isUnauthenticated(query.error);

  useEffect(() => {
    if (unauthenticated) void queryClient.resetQueries({ queryKey: ME_KEY });
  }, [unauthenticated, queryClient]);

  if (unauthenticated) return <Loading />;
  if (query.isError && bookingErrorKind(query.error) === 'unavailable') {
    return <UnavailableNotice />;
  }
  if (query.isPending) return <Loading />;
  if (query.isError) return <ErrorCard onRetry={() => void query.refetch()} />;

  const all = query.data.pages.flatMap((page) => page.items);
  const summary = query.data.pages[0]?.summary;
  if (all.length === 0 || summary === undefined) {
    return (
      <section className="khach-card">
        <p>{t('treatments.empty')}</p>
      </section>
    );
  }

  return (
    <>
      <section aria-label={t('treatments.summary.label')} className="khach-card khach-summary">
        <dl>
          <div>
            <dt>{t('treatments.summary.active')}</dt>
            <dd>{summary.activeCount}</dd>
          </div>
          <div>
            <dt>{t('treatments.summary.done')}</dt>
            <dd>{summary.usedSessions}</dd>
          </div>
          <div>
            <dt>{t('treatments.summary.left')}</dt>
            <dd>{summary.totalSessions - summary.usedSessions}</dd>
          </div>
        </dl>
      </section>
      <ul aria-label={t('treatments.listLabel')} className="khach-list">
        {all.map((p) => {
          const view = packageStatusView(p.displayStatus);
          const expiry = expiryBadge(p.daysLeft);
          const meta = [
            p.expiresOn ? t('treatments.expires', { date: formatDate(p.expiresOn) }) : null,
            p.nextSessionAt ? t('treatments.next', { date: dayOfInstant(p.nextSessionAt) }) : null,
          ].filter((part): part is string => part !== null);
          return (
            <li key={p.id}>
              <Link
                aria-labelledby={`pkg-${p.id}-t pkg-${p.id}-s${expiry ? ` pkg-${p.id}-e` : ''}`}
                className="khach-card khach-card-link khach-package"
                href={`/lieu-trinh/${p.id}`}
              >
                <div className="khach-package-head">
                  <h3 id={`pkg-${p.id}-t`}>{p.title}</h3>
                  <span className="khach-badges">
                    <span className={`khach-badge khach-tone-${view.tone}`} id={`pkg-${p.id}-s`}>
                      {t(view.labelKey)}
                    </span>
                    {expiry && (
                      <span className="khach-badge khach-tone-warn" id={`pkg-${p.id}-e`}>
                        {t(expiry.labelKey, { days: expiry.days })}
                      </span>
                    )}
                  </span>
                </div>
                {p.totalSessions === null ? (
                  <span>{t('treatments.progressUnlimited', { used: p.usedSessions })}</span>
                ) : (
                  <>
                    <progress
                      aria-label={t('treatments.progressLabel', {
                        title: p.title,
                        used: p.usedSessions,
                        total: p.totalSessions,
                      })}
                      className="khach-progress"
                      max={p.totalSessions}
                      value={p.usedSessions}
                    />
                    <span>
                      {t('treatments.progress', { used: p.usedSessions, total: p.totalSessions })}
                    </span>
                  </>
                )}
                <ul className="khach-package-items">
                  {p.items.map((item) => (
                    <li key={item.id}>
                      {item.sessionsIncluded === null ? (
                        <span>
                          {t('treatments.itemUnlimited', {
                            name: item.serviceName,
                            used: item.used,
                          })}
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
                {meta.length > 0 && <p className="khach-package-meta">{meta.join(' · ')}</p>}
              </Link>
            </li>
          );
        })}
      </ul>
      {query.hasNextPage && (
        <button
          className="khach-action"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
          type="button"
        >
          {t('treatments.more')}
        </button>
      )}
      <p aria-live="polite" className="khach-visually-hidden">
        {query.isFetchingNextPage ? t('treatments.loadingMore') : ''}
      </p>
    </>
  );
}

export function TreatmentsTab() {
  const me = useMe();
  if (me.isPending) return <Loading />;
  if (me.isError) {
    const status = (me.error as { status?: number }).status;
    if (isUnauthenticated(me.error) || status === 404) return <GuestTab tab="lieu-trinh" />;
    return <ErrorCard onRetry={() => void me.refetch()} />;
  }
  return <PackageList />;
}
