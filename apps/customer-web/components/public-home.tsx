'use client';
// The public home of the spa behind the page's Host, without login: published brand, at most three
// branch cards, and published services with category chips. Every state answers without fake data:
// the skeleton carries no numbers, errors show their kind of failure and a retry, and an
// unavailable portal or unknown spa shows the notice without the spa's name.
import { useEffect, useRef, useState } from 'react';
import { t } from '../lib/i18n';
import { formatVnd, publicErrorKind, usePublicBranches, usePublicHome } from '../lib/portal/public';
import { CustomerShell, UnavailableNotice } from './customer-shell';

/** The home lists at most three branch cards; the contact sheet of the next phase shows the rest. */
const BRANCH_CARDS_MAX = 3;
/** Marked once when published content first renders; the FCP gate reads it in phase g. */
const HOME_CONTENT_MARK = 'khach:home-content';

export function PublicHome() {
  const home = usePublicHome();
  const data = home.data;
  // With exactly one published branch, its contact is the spa's contact. The home view carries no
  // phone or Zalo URL, so the single branch is looked up in the published branches view.
  const singleBranch = data !== undefined && data.branches.length === 1 ? data.branches[0]! : null;
  const contacts = usePublicBranches(singleBranch !== null);
  const [selected, setSelected] = useState<string | null>(null);
  const marked = useRef(false);

  useEffect(() => {
    if (!marked.current && data !== undefined) {
      marked.current = true;
      performance.mark(HOME_CONTENT_MARK);
    }
  }, [data]);

  if (home.isPending) {
    return (
      <CustomerShell title={t('tabs.home')}>
        <div aria-label={t('home.loading')} className="khach-skeleton" role="status">
          <div aria-hidden="true" className="khach-skeleton-block" />
          <div aria-hidden="true" className="khach-skeleton-block" />
          <div aria-hidden="true" className="khach-skeleton-block" />
        </div>
      </CustomerShell>
    );
  }

  if (home.isError) {
    const kind = publicErrorKind(home.error);
    return (
      <CustomerShell title={t('tabs.home')}>
        {kind === 'unavailable' || kind === 'notFound' ? (
          <UnavailableNotice />
        ) : (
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
            <button className="khach-action" onClick={() => void home.refetch()} type="button">
              {t('errors.retry')}
            </button>
          </section>
        )}
      </CustomerShell>
    );
  }

  if (data === undefined) return null;

  const { spa, branches, serviceGroups } = data;
  const categories = serviceGroups
    .map((group) => group.category)
    .filter((category): category is string => category !== null);
  const contact =
    singleBranch === null
      ? null
      : (contacts.data?.branches.find((branch) => branch.id === singleBranch.id) ?? null);
  const visibleGroups =
    selected === null
      ? serviceGroups
      : serviceGroups.filter((group) => group.category === selected);

  return (
    <CustomerShell logoUrl={spa.logoUrl} title={spa.displayName}>
      <section className="khach-hero">
        {spa.coverUrl !== null ? (
          <img
            alt=""
            className="khach-hero-cover"
            fetchPriority="high"
            height={439}
            src={spa.coverUrl}
            width={780}
          />
        ) : (
          <div aria-hidden="true" className="khach-hero-fallback" />
        )}
        {spa.intro !== null && <p>{spa.intro}</p>}
      </section>
      {contact !== null && (contact.publicPhoneE164 !== null || contact.zaloUrl !== null) && (
        <div className="khach-actions">
          {contact.publicPhoneE164 !== null && (
            <a className="khach-action" href={`tel:${contact.publicPhoneE164}`}>
              {t('home.call')}
            </a>
          )}
          {contact.zaloUrl !== null && (
            <a
              aria-label={`${t('home.zalo')} ${t('home.newTab')}`}
              className="khach-action"
              href={contact.zaloUrl}
              rel="noopener noreferrer"
              target="_blank"
            >
              {t('home.zalo')}
            </a>
          )}
        </div>
      )}
      {branches.length > 0 && (
        <section aria-labelledby="khach-co-so">
          <h2 className="khach-section-title" id="khach-co-so">
            {t('home.branches')}
          </h2>
          <ul className="khach-list">
            {branches.slice(0, BRANCH_CARDS_MAX).map((branch) => (
              <li className="khach-card" key={branch.id}>
                <p>
                  <strong>{branch.name}</strong>
                </p>
                {branch.address !== null && <p>{branch.address}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {serviceGroups.length > 0 && (
        <section aria-labelledby="khach-dich-vu">
          <h2 className="khach-section-title" id="khach-dich-vu">
            {t('home.services')}
          </h2>
          <div aria-label={t('home.filterServices')} className="khach-chips" role="group">
            <button
              aria-pressed={selected === null}
              className="khach-chip"
              onClick={() => setSelected(null)}
              type="button"
            >
              {t('home.all')}
            </button>
            {categories.map((category) => (
              <button
                aria-pressed={selected === category}
                className="khach-chip"
                key={category}
                onClick={() => setSelected(category)}
                type="button"
              >
                {category}
              </button>
            ))}
          </div>
          <ul className="khach-list">
            {visibleGroups.map((group) =>
              group.services.map((service) => (
                <li className="khach-row" key={service.id}>
                  <p>{service.name}</p>
                  <p>
                    {group.category !== null
                      ? `${group.category} · ${t('home.minutes', { n: service.durationMinutes })}`
                      : t('home.minutes', { n: service.durationMinutes })}
                  </p>
                  {service.referencePriceVnd != null && (
                    <p className="khach-row-price">
                      {t('home.priceFrom', { price: formatVnd(service.referencePriceVnd) })}
                    </p>
                  )}
                </li>
              )),
            )}
          </ul>
        </section>
      )}
      {branches.length === 0 && serviceGroups.length === 0 && (
        <section className="khach-card">
          <p>{t('home.empty')}</p>
        </section>
      )}
    </CustomerShell>
  );
}
