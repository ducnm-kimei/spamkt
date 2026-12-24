'use client';
// The public home of the spa behind the page's Host, without login: published brand, at most three
// branch cards, and published services with category chips. Every state answers without fake data:
// the skeleton carries no numbers, errors show their kind of failure and a retry, and an
// unavailable portal or unknown spa shows the notice without the spa's name.
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { t } from '../lib/i18n';
import {
  formatVnd,
  publicErrorKind,
  usePublicBranches,
  usePublicHome,
  usePublicPackages,
} from '../lib/portal/public';
import { CatalogPackageCard } from './catalog-packages';
import { ContactSheet } from './contact-sheet';
import { CustomerShell, UnavailableNotice } from './customer-shell';
import { InstallBanner } from './install-banner';

/** The home lists at most three branch cards; "Xem ›" opens the full list at /co-so. */
const BRANCH_CARDS_MAX = 3;
/** The home shows the first two published packages; "Xem ›" opens /goi-dich-vu when there are more. */
const PACKAGE_CARDS_MAX = 2;
/** Marked once when published content first renders; the FCP gate reads it in phase g. */
const HOME_CONTENT_MARK = 'khach:home-content';

export function PublicHome() {
  const home = usePublicHome();
  const data = home.data;
  // The home view carries no phone or Zalo URL, so contacts come from the published branches view:
  // one branch is linked directly, several open the contact sheet to choose one.
  const singleBranch = data !== undefined && data.branches.length === 1 ? data.branches[0]! : null;
  const contacts = usePublicBranches(data !== undefined && data.branches.length > 0);
  // Loading and failures of the packages view render nothing: the block is optional on the home.
  const packages = usePublicPackages(data !== undefined);
  const [selected, setSelected] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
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
  const sheetBranches = singleBranch === null ? (contacts.data?.branches ?? []) : [];
  const sheetHasPhone = sheetBranches.some((branch) => branch.publicPhoneE164 !== null);
  const sheetHasZalo = sheetBranches.some((branch) => branch.zaloUrl !== null);
  const packageList = packages.data?.packages ?? [];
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
      {(sheetHasPhone || sheetHasZalo) && (
        <>
          <div className="khach-actions">
            {sheetHasPhone && (
              <button className="khach-action" onClick={() => setSheetOpen(true)} type="button">
                {t('home.call')}
              </button>
            )}
            {sheetHasZalo && (
              <button className="khach-action" onClick={() => setSheetOpen(true)} type="button">
                {t('home.zalo')}
              </button>
            )}
          </div>
          <ContactSheet
            branches={sheetBranches}
            onClose={() => setSheetOpen(false)}
            open={sheetOpen}
          />
        </>
      )}
      <Link className="khach-action khach-action-block" href="/gioi-thieu">
        {t('showcase.link')}
      </Link>
      {branches.length > 0 && (
        <section aria-labelledby="khach-co-so">
          <div className="khach-section-head">
            <h2 className="khach-section-title" id="khach-co-so">
              {t('home.branches')}
            </h2>
            {branches.length > BRANCH_CARDS_MAX && (
              <Link aria-describedby="khach-co-so" href="/co-so">
                {t('home.seeAll')} <span aria-hidden="true">›</span>
              </Link>
            )}
          </div>
          <ul className="khach-list">
            {branches.slice(0, BRANCH_CARDS_MAX).map((branch) => (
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
                  <p>
                    <Link className="khach-row-link" href={`/dich-vu/${service.id}`}>
                      {service.name}
                    </Link>
                  </p>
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
      {packageList.length > 0 && (
        <section aria-labelledby="khach-goi">
          <div className="khach-section-head">
            <h2 className="khach-section-title" id="khach-goi">
              {t('home.packages')}
            </h2>
            {packageList.length > PACKAGE_CARDS_MAX && (
              <Link aria-describedby="khach-goi" href="/goi-dich-vu">
                {t('home.seeAll')} <span aria-hidden="true">›</span>
              </Link>
            )}
          </div>
          <ul className="khach-list">
            {packageList.slice(0, PACKAGE_CARDS_MAX).map((pkg) => (
              <li key={pkg.id}>
                <CatalogPackageCard pkg={pkg} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {branches.length === 0 && serviceGroups.length === 0 && (
        <section className="khach-card">
          <p>{t('home.empty')}</p>
        </section>
      )}
      {/* Only once the published content shows (after the khach:home-content mark). */}
      <InstallBanner />
    </CustomerShell>
  );
}
