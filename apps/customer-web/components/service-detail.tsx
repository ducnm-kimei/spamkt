'use client';
// The public page of one published service: duration, the reference price when the spa shows
// prices, the public description and the branches offering it. No booking action yet (S11).
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { t } from '../lib/i18n';
import { saveDraft } from '../lib/return-flow';
import { call, formatVnd, portalClient, publicErrorKind } from '../lib/portal/public';
import { CustomerShell, UnavailableNotice } from './customer-shell';
import { ServiceCover } from './row-thumb';

/** One published service by a lower-case id; the id only travels in the path. */
export function useService(id: string) {
  return useQuery({
    queryKey: ['portal', 'public', 'service', id],
    queryFn: () =>
      call(() => portalClient().GET('/portal/public/services/{id}', { params: { path: { id } } })),
  });
}

type PublicService = NonNullable<ReturnType<typeof useService>['data']>;

function ServiceContent({ service }: Readonly<{ service: PublicService }>) {
  const minutes = t('home.minutes', { n: service.durationMinutes });
  // The schema marks the price optional; a null from the API is treated as absent too.
  const price = service.referencePriceVnd as number | null | undefined;

  return (
    <>
      {service.imageUrl !== null && <ServiceCover url={service.imageUrl} name={service.name} />}
      <section className="khach-card">
        <p>{service.category !== null ? `${service.category} · ${minutes}` : minutes}</p>
        {price != null && (
          <p className="khach-price">{t('service.priceRef', { price: formatVnd(price) })}</p>
        )}
        {service.publicDescription !== null && (
          <p className="khach-description">{service.publicDescription}</p>
        )}
      </section>
      <Link
        className="khach-action"
        href="/dat-lich"
        onClick={() =>
          saveDraft({
            serviceId: service.id,
            branchId: service.branches.length === 1 ? service.branches[0]!.id : undefined,
          })
        }
      >
        {t('booking.cta')}
      </Link>
      {service.branches.length > 0 && (
        <section aria-labelledby="khach-co-tai">
          <h2 className="khach-section-title" id="khach-co-tai">
            {t('service.availableAt')}
          </h2>
          <ul aria-labelledby="khach-co-tai" className="khach-list">
            {service.branches.map((branch) => (
              <li key={branch.id}>
                <Link className="khach-card khach-card-link" href={`/co-so/${branch.id}`}>
                  {branch.name}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/** `id` is a lower-case UUID; the route checked its shape before rendering this. */
export function ServiceDetail({ id }: Readonly<{ id: string }>) {
  const query = useService(id);
  const kind = query.isError ? publicErrorKind(query.error) : null;

  return (
    <CustomerShell title={query.data?.name ?? t('home.services')}>
      <Link aria-label={t('service.back')} className="khach-back" href="/">
        <span aria-hidden="true">‹</span>
      </Link>
      {query.isPending ? (
        <div aria-label={t('service.loading')} className="khach-skeleton" role="status">
          <div aria-hidden="true" className="khach-skeleton-block" />
          <div aria-hidden="true" className="khach-skeleton-block" />
        </div>
      ) : query.isError ? (
        kind === 'unavailable' ? (
          <UnavailableNotice />
        ) : kind === 'notFound' ? (
          <section className="khach-card" role="status">
            <p>
              <strong>{t('service.notFound')}</strong>
            </p>
            <Link href="/">{t('notFound.back')}</Link>
          </section>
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
            <button className="khach-action" onClick={() => void query.refetch()} type="button">
              {t('errors.retry')}
            </button>
          </section>
        )
      ) : (
        <ServiceContent service={query.data} />
      )}
    </CustomerShell>
  );
}
