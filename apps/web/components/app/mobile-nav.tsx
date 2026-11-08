'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Ellipsis, MessageCircle } from 'lucide-react';
import { useTranslations } from 'use-intl';
import type { Me } from '@/lib/auth/use-me';
import { cn } from '@/lib/utils';
import { isNavCurrent, visibleNavItems } from './nav';

// Display only: every chat request still checks permissions and scope on the server.
export const mobileNavItems = (me: Pick<Me, 'permissions'>) =>
  visibleNavItems(me).filter((item) => item.key === 'inbox');

const itemClass =
  'flex min-h-11 min-w-11 flex-1 flex-col items-center justify-center gap-1 rounded-control px-3 py-2 text-xs focus-visible:outline-2 focus-visible:outline-brand';

export function MobileNav({
  me,
  open,
  onOpenChange,
}: Readonly<{ me: Me; open: boolean; onOpenChange: (open: boolean) => void }>) {
  const t = useTranslations('shell.mobileNav');
  const pathname = usePathname();
  return (
    <nav
      aria-label={t('label')}
      className="fixed inset-x-0 bottom-0 z-40 hidden min-h-[calc(70px+env(safe-area-inset-bottom))] items-center border-t border-line bg-surface-raised pb-[env(safe-area-inset-bottom)] text-ink-muted phone:flex"
    >
      {mobileNavItems(me).map((item) => {
        const current = isNavCurrent(item, pathname);
        return (
          <Link
            key={item.key}
            href={item.href}
            aria-current={current ? 'page' : undefined}
            className={cn(itemClass, current && 'text-brand')}
          >
            <span className={cn('rounded-control px-4 py-1', current && 'bg-brand-soft')}>
              <MessageCircle aria-hidden="true" className="size-[21px]" />
            </span>
            {t('chat')}
          </Link>
        );
      })}
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        className={itemClass}
      >
        <span className="px-4 py-1">
          <Ellipsis aria-hidden="true" className="size-[22px]" />
        </span>
        {t('more')}
      </button>
    </nav>
  );
}
