'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { Flower2 } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { Avatar } from '@/components/ui/avatar';
import { NotificationBell } from '@/components/app/notification-bell';
import { ThemeToggle } from '@/components/ui/theme-switch';

export function Topbar({ userName, actions }: Readonly<{ userName: string; actions?: ReactNode }>) {
  const t = useTranslations('shell');
  return (
    <header className="sticky top-0 z-20 flex h-[76px] shrink-0 items-center justify-end border-b border-line bg-surface-raised px-[34px] min-[761px]:max-[1350px]:px-[25px] phone:h-[calc(65px+env(safe-area-inset-top))] phone:justify-between phone:px-[17px] phone:pt-[env(safe-area-inset-top)]">
      <Link
        href="/"
        aria-label={t('logoHome')}
        className="hidden size-11 items-center justify-center rounded-control text-brand focus-visible:outline-2 focus-visible:outline-brand phone:flex"
      >
        <Flower2 aria-hidden="true" className="size-[30px]" />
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
