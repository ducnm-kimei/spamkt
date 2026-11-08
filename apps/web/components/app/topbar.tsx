'use client';

import type { ReactNode } from 'react';
import { Avatar } from '@/components/ui/avatar';
import { ThemeToggle } from '@/components/ui/theme-switch';

export function Topbar({ userName, actions }: Readonly<{ userName: string; actions?: ReactNode }>) {
  return (
    <header className="sticky top-0 z-20 flex h-[76px] shrink-0 items-center justify-end border-b border-line bg-surface-raised px-[34px] min-[761px]:max-[1350px]:px-[25px]">
      <div className="flex items-center gap-4">
        {actions}
        <ThemeToggle />
        <Avatar name={userName} decorative />
      </div>
    </header>
  );
}
