'use client';
// Everything the spa publishes on one page: packages, services and retail products. Public, so the
// same for guests and signed-in customers. No buy or payment action, only "Đặt lịch". All four
// filter chips always show once loaded; "Tất cả" keeps only sections with data, an empty tab says
// so, and a failed section offers its own retry.
import Link from 'next/link';
import { useState } from 'react';
import { t } from '../lib/i18n';
import {
  formatVnd,
  publicErrorKind,
  usePublicHome,
  usePublicPackages,
  usePublicProducts,
} from '../lib/portal/public';
import { CatalogPackageCard } from './catalog-packages';
import { CustomerShell, UnavailableNotice } from './customer-shell';
import { RowThumb } from './row-thumb';

const SECTIONS = ['packages', 'services', 'products'] as const;
type Section = (typeof SECTIONS)[number];

/** The message of an empty tab; a failed section shows the retry card instead, never this. */
const sectionEmpty = {
  packages: 'showcase.emptyPackages',
  services: 'showcase.emptyServices',
  products: 'showcase.emptyProducts',
} as const;

export function Showcase() {
  const home = usePublicHome();
  const packages = usePublicPackages(true);
  const products = usePublicProducts();
  const [selected, setSelected] = useState<Section | null>(null);
  const queries = [home, packages, products];
  const failed = queries.filter((query) => query.isError);
  const closed = failed.some((query) =>
    ['unavailable', 'notFound'].includes(publicErrorKind(query.error)),
  );
  const pending = queries.some((query) => query.isPending);
  const groups = home.data?.serviceGroups ?? [];
  const packageList = packages.data?.packages ?? [];
  const productList = products.data?.products ?? [];
  const counts = {
    packages: packageList.length,
    services: groups.length,
    products: productList.length,
  };
  const available = SECTIONS.filter((section) => counts[section] > 0);
  const shows = (section: Section) =>
    counts[section] > 0 && (selected === null || selected === section);
  const sectionQuery = { packages: packages, services: home, products: products };

  return (
    <CustomerShell logoUrl={home.data?.spa.logoUrl} title={t('showcase.title')}>
      {closed ? (
        <UnavailableNotice />
      ) : pending ? (
        <div aria-label={t('showcase.loading')} className="khach-skeleton" role="status">
          <div aria-hidden="true" className="khach-skeleton-block" />
          <div aria-hidden="true" className="khach-skeleton-block" />
        </div>
      ) : (
        <>
          {failed.length > 0 && (
            <section className="khach-card" role="alert">
              <p>
                <strong>{t('errors.generic')}</strong>
              </p>
              <button
                className="khach-action"
                onClick={() => failed.forEach((query) => void query.refetch())}
                type="button"
              >
                {t('errors.retry')}
              </button>
            </section>
          )}
          {failed.length === 0 && available.length === 0 && (
            <section className="khach-card">
              <p>{t('showcase.empty')}</p>
            </section>
          )}
          <div aria-label={t('showcase.filter')} className="khach-chips" role="group">
            {[null, ...SECTIONS].map((section) => (
              <button
                aria-pressed={selected === section}
                className="khach-chip"
                key={section ?? 'all'}
                onClick={() => setSelected(section)}
                type="button"
              >
                {t(section === null ? 'showcase.all' : `showcase.${section}`)}
              </button>
            ))}
          </div>
          {selected !== null && counts[selected] === 0 && !sectionQuery[selected].isError && (
            <section className="khach-card" role="status">
              <p>{t(sectionEmpty[selected])}</p>
            </section>
          )}
          {shows('packages') && (
            <section aria-labelledby="khach-gt-goi">
              <h2 className="khach-section-title" id="khach-gt-goi">
                {t('showcase.packages')}
              </h2>
              <ul className="khach-list">
                {packageList.map((pkg) => (
                  <li key={pkg.id}>
                    <CatalogPackageCard pkg={pkg} />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {shows('services') && (
            <section aria-labelledby="khach-gt-dich-vu">
              <h2 className="khach-section-title" id="khach-gt-dich-vu">
                {t('showcase.services')}
              </h2>
              <ul className="khach-list">
                {groups.map((group) =>
                  group.services.map((service) => (
                    <li
                      className={service.imageUrl ? 'khach-row khach-row-media' : 'khach-row'}
                      key={service.id}
                    >
                      {service.imageUrl && <RowThumb url={service.imageUrl} name={service.name} />}
                      <div className="khach-row-body">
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
                      </div>
                    </li>
                  )),
                )}
              </ul>
            </section>
          )}
          {shows('products') && (
            <section aria-labelledby="khach-gt-san-pham">
              <h2 className="khach-section-title" id="khach-gt-san-pham">
                {t('showcase.products')}
              </h2>
              <ul className="khach-list">
                {productList.map((product) => (
                  <li
                    className={product.imageUrl ? 'khach-row khach-row-media' : 'khach-row'}
                    key={product.id}
                  >
                    {product.imageUrl && <RowThumb url={product.imageUrl} name={product.name} />}
                    <div className="khach-row-body">
                      <p>
                        <strong>{product.name}</strong>
                      </p>
                      <p>
                        {product.category !== null && `${product.category} · `}
                        {t('showcase.unit', { unit: product.unit })}
                      </p>
                      {product.description !== null && <p>{product.description}</p>}
                      {product.referencePriceVnd != null && (
                        <p className="khach-row-price">
                          {t('showcase.price', { price: formatVnd(product.referencePriceVnd) })}
                        </p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {available.length > 0 && (
            <Link className="khach-action" href="/dat-lich">
              {t('booking.cta')}
            </Link>
          )}
        </>
      )}
    </CustomerShell>
  );
}
