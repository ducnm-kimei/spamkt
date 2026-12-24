'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Avatar } from '@/components/ui/avatar';
import { NotificationBell } from '@/components/app/notification-bell';
import { ThemeToggle } from '@/components/ui/theme-switch';
import { TenantLogoTile } from './tenant-brand';

export function Topbar({
  userName,
  tenantName,
  tenantLogoUrl,
  actions,
}: Readonly<{
  userName: string;
  tenantName?: string;
  tenantLogoUrl?: string | null;
  actions?: ReactNode;
}>) {
  const t = useTranslations('shell');
  return (
    <header className="sticky top-0 z-20 flex h-[76px] shrink-0 items-center justify-end border-b border-line bg-surface-raised px-[34px] min-[761px]:max-[1350px]:px-[25px] phone:h-[calc(65px+env(safe-area-inset-top))] phone:justify-between phone:px-[17px] phone:pt-[env(safe-area-inset-top)]">
      <Link
        href="/"
        aria-label={tenantName ? t('logoHome', { name: tenantName }) : t('logoHomeNoName')}
        className="hidden size-11 items-center justify-center rounded-control focus-visible:outline-2 focus-visible:outline-brand phone:flex"
      >
        <TenantLogoTile name={tenantName} logoUrl={tenantLogoUrl} />
      </Link>
      <div className="flex items-center gap-4">
        {actions}
        <NotificationBell />
        <ThemeToggle />
        <span className="phone:hidden">
          <Avatar name={userName} decorative />
        </span>
      </div>
    </header>
  );
}
