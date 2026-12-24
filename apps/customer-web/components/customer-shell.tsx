'use client';

import { CalendarDays, House, ShoppingBag, Sparkles, UserRound } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { t } from '../lib/i18n';
import { useFeatures } from '../lib/portal/features';
import { activeTab, tabsFor } from '../lib/tabs';

const icons = {
  home: House,
  treatments: Sparkles,
  appointments: CalendarDays,
  account: UserRound,
  orders: ShoppingBag,
};

export function CustomerShell({
  title,
  logoUrl,
  children,
}: {
  title: string;
  /** Published logo of the spa; null or absent keeps the bare title. */
  logoUrl?: string | null;
  children: ReactNode;
}) {
  const { phase2 } = useFeatures();
  const tabs = tabsFor(phase2);
  const current = activeTab(usePathname(), phase2);

  return (
    <>
      <header className="khach-topbar">
        {logoUrl != null && (
          <img alt="" className="khach-topbar-logo" height={32} src={logoUrl} width={32} />
        )}
        <h1>{title}</h1>
      </header>
      <main id="noi-dung" className="khach-main">
        {children}
      </main>
      <nav aria-label={t('nav.label')} className="khach-tabbar">
        {tabs.map((tab) => {
          const Icon = icons[tab.id];
          return (
            <Link
              key={tab.id}
              href={tab.href}
              aria-current={current === tab.id ? 'page' : undefined}
            >
              <Icon size={22} aria-hidden="true" />
              <span>{t(tab.labelKey)}</span>
            </Link>
          );
        })}
      </nav>
    </>
  );
}

export function UnavailableNotice() {
  return (
    <section role="status" className="khach-card">
      <p>
        <strong>{t('unavailable.title')}</strong>
      </p>
      <p>{t('unavailable.body')}</p>
    </section>
  );
}
