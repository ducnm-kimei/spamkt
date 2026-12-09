'use client';

import { CalendarDays, House, Sparkles, UserRound } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { t } from '../lib/i18n';
import { activeTab, TABS } from '../lib/tabs';

const icons = { home: House, treatments: Sparkles, appointments: CalendarDays, account: UserRound };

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
  const current = activeTab(usePathname());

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
        {TABS.map((tab) => {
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
