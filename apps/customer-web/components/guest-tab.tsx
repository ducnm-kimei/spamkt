'use client';
// A private tab (treatments, appointments, account) for a guest: one card asking to sign in with
// a single sign-in link and no figures. A closed portal shows its notice instead.
import { CalendarDays, ShoppingBag, Sparkles, UserRound } from 'lucide-react';
import Link from 'next/link';
import { t } from '../lib/i18n';
import { publicErrorKind, usePublicHome } from '../lib/portal/public';
import { UnavailableNotice } from './customer-shell';

export type GuestTabSegment = 'lieu-trinh' | 'lich-hen' | 'tai-khoan' | 'don-hang';

const icons = {
  'lieu-trinh': Sparkles,
  'lich-hen': CalendarDays,
  'tai-khoan': UserRound,
  'don-hang': ShoppingBag,
};

export function GuestTab({ tab }: Readonly<{ tab: GuestTabSegment }>) {
  const home = usePublicHome();

  if (home.isPending) {
    return (
      <div aria-label={t('guest.loading')} className="khach-skeleton" role="status">
        <div aria-hidden="true" className="khach-skeleton-block" />
      </div>
    );
  }

  if (home.isError) {
    const kind = publicErrorKind(home.error);
    if (kind === 'unavailable' || kind === 'notFound') return <UnavailableNotice />;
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
        <button className="khach-action" onClick={() => void home.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  }

  const Icon = icons[tab];
  const titleId = `khach-guest-${tab}`;
  return (
    <section aria-labelledby={titleId} className="khach-card khach-guest">
      <Icon aria-hidden="true" className="khach-guest-icon" size={40} />
      <h2 className="khach-section-title" id={titleId}>
        {t(`guest.${tab}.title`)}
      </h2>
      <p>{t('guest.body')}</p>
      <Link className="khach-action" href={`/dang-nhap?tiep-tuc=/${tab}`}>
        {t('guest.signIn')}
      </Link>
    </section>
  );
}
