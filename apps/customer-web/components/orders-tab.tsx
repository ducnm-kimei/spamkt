'use client';
// The "Đơn hàng" tab of Phase 2: an empty skeleton. It calls no orders or payments endpoint and
// shows no figures; every value is "—" until those features exist.
import Link from 'next/link';
import { useId, useState } from 'react';
import { t } from '../lib/i18n';
import { isUnauthenticated, useMe } from '../lib/portal/booking';
import { useFeatures } from '../lib/portal/features';
import { GuestTab } from './guest-tab';

function Loading() {
  return (
    <div aria-label={t('phase2.loading')} className="khach-skeleton" role="status">
      <div aria-hidden="true" className="khach-skeleton-block" />
    </div>
  );
}

function OrdersBody() {
  const me = useMe();
  const [kind, setKind] = useState<'packages' | 'products'>('packages');

  if (me.isPending) return <Loading />;
  if (me.isError) {
    const status = (me.error as { status?: number }).status;
    if (isUnauthenticated(me.error) || status === 404) return <GuestTab tab="don-hang" />;
    return (
      <section className="khach-card" role="alert">
        <p>
          <strong>{t('errors.generic')}</strong>
        </p>
        <button className="khach-action" onClick={() => void me.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  }

  return (
    <>
      <section aria-label={t('phase2.ordersTotal')} className="khach-card khach-summary">
        <dl>
          <div>
            <dt>{t('phase2.ordersTotal')}</dt>
            <dd>{t('phase2.none')}</dd>
          </div>
        </dl>
      </section>
      <div aria-label={t('phase2.ordersFilter')} className="khach-chips" role="group">
        <button
          aria-pressed={kind === 'packages'}
          className="khach-chip"
          onClick={() => setKind('packages')}
          type="button"
        >
          {t('phase2.ordersPackages')}
        </button>
        <button
          aria-pressed={kind === 'products'}
          className="khach-chip"
          onClick={() => setKind('products')}
          type="button"
        >
          {t('phase2.ordersProducts')}
        </button>
      </div>
      <section className="khach-card">
        <p>{t(kind === 'packages' ? 'phase2.packagesEmpty' : 'phase2.productsEmpty')}</p>
      </section>
    </>
  );
}

export function OrdersTab() {
  const f = useFeatures();
  if (f.pending) return <Loading />;
  if (!f.phase2) {
    return (
      <section className="khach-card">
        <p>
          <strong>{t('notFound.title')}</strong>
        </p>
        <p>{t('notFound.body')}</p>
        <Link className="khach-action" href="/">
          {t('notFound.back')}
        </Link>
      </section>
    );
  }
  return <OrdersBody />;
}

/** Member rows of the home page (phase c): tier, points, visits, saved, all empty. */
export function Phase2HomeRows() {
  return (
    <section aria-label={t('phase2.tier')} className="khach-card khach-summary">
      <p>
        {t('phase2.tier')}: {t('phase2.none')}
      </p>
      <dl>
        {(['points', 'visits', 'saved'] as const).map((key) => (
          <div key={key}>
            <dt>{t(`phase2.${key}`)}</dt>
            <dd>{t('phase2.none')}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function OffersEmpty() {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h2 className="khach-section-title" id={id}>
        {t('phase2.offers')}
      </h2>
      <div className="khach-card">
        <p>{t('phase2.offersEmpty')}</p>
      </div>
    </section>
  );
}
