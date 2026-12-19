'use client';
// The public service packages of the spa: a card for the home and the list, and the detail page.
// A reference price only when the spa shows prices; no buy or payment action, only "Đặt lịch".
import Link from 'next/link';
import { t } from '../lib/i18n';
import { packageSummary } from '../lib/portal/catalog-package';
import {
  formatVnd,
  publicErrorKind,
  usePublicPackage,
  usePublicPackages,
  type PublicPackage,
} from '../lib/portal/public';
import { CustomerShell, UnavailableNotice } from './customer-shell';

function Cover({ url }: Readonly<{ url: string | null }>) {
  return url !== null ? (
    <img alt="" className="khach-package-cover" height={439} loading="lazy" src={url} width={780} />
  ) : (
    <div aria-hidden="true" className="khach-package-cover khach-package-fallback" />
  );
}

function priceOf(pkg: { referencePriceVnd?: number | null }): string | null {
  return pkg.referencePriceVnd != null
    ? t('catalogPackages.priceRef', { price: formatVnd(pkg.referencePriceVnd) })
    : null;
}

export function CatalogPackageCard({ pkg }: Readonly<{ pkg: PublicPackage }>) {
  const price = priceOf(pkg);
  return (
    <Link className="khach-card khach-card-link khach-package" href={`/goi-dich-vu/${pkg.id}`}>
      <Cover url={pkg.imageUrl} />
      <strong>{pkg.name}</strong>
      <p>{packageSummary(pkg.items)}</p>
      {price !== null && <p className="khach-price">{price}</p>}
    </Link>
  );
}

function Skeleton() {
  return (
    <div aria-label={t('catalogPackages.loading')} className="khach-skeleton" role="status">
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

export function CatalogPackageList() {
  const query = usePublicPackages(true);

  return (
    <CustomerShell title={t('catalogPackages.title')}>
      {query.isPending ? (
        <Skeleton />
      ) : query.isError ? (
        ['unavailable', 'notFound'].includes(publicErrorKind(query.error)) ? (
          <UnavailableNotice />
        ) : (
          <RetryNotice error={query.error} onRetry={() => void query.refetch()} />
        )
      ) : query.data.packages.length === 0 ? (
        <section className="khach-card">
          <p>{t('catalogPackages.empty')}</p>
        </section>
      ) : (
        <ul className="khach-list">
          {query.data.packages.map((pkg) => (
            <li key={pkg.id}>
              <CatalogPackageCard pkg={pkg} />
            </li>
          ))}
        </ul>
      )}
    </CustomerShell>
  );
}

function DetailContent({ pkg }: Readonly<{ pkg: PublicPackage }>) {
  const price = priceOf(pkg);
  return (
    <>
      <section className="khach-card khach-package">
        <Cover url={pkg.imageUrl} />
        {pkg.description !== null && <p className="khach-description">{pkg.description}</p>}
        <h2 className="khach-section-title">{t('catalogPackages.includes')}</h2>
        <ul className="khach-package-lines">
          {pkg.items.map((item) => (
            <li key={item.serviceName}>
              {t('catalogPackages.sessionLine', {
                n: item.sessionsIncluded,
                name: item.serviceName,
              })}
            </li>
          ))}
        </ul>
        {price !== null && <p className="khach-price">{price}</p>}
      </section>
      <Link className="khach-action" href="/dat-lich">
        {t('booking.cta')}
      </Link>
    </>
  );
}

/** `id` is a lower-case UUID; the route checked its shape before rendering this. */
export function CatalogPackageDetail({ id }: Readonly<{ id: string }>) {
  const query = usePublicPackage(id);
  const kind = query.isError ? publicErrorKind(query.error) : null;

  return (
    <CustomerShell title={query.data?.name ?? t('catalogPackages.title')}>
      <Link aria-label={t('catalogPackages.back')} className="khach-back" href="/goi-dich-vu">
        <span aria-hidden="true">‹</span>
      </Link>
      {query.isPending ? (
        <Skeleton />
      ) : query.isError ? (
        kind === 'unavailable' ? (
          <UnavailableNotice />
        ) : kind === 'notFound' ? (
          <section className="khach-card" role="status">
            <p>
              <strong>{t('catalogPackages.notFound')}</strong>
            </p>
            <Link href="/">{t('notFound.back')}</Link>
          </section>
        ) : (
          <RetryNotice error={query.error} onRetry={() => void query.refetch()} />
        )
      ) : (
        <DetailContent pkg={query.data} />
      )}
    </CustomerShell>
  );
}
