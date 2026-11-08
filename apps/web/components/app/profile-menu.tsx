'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ChevronDown, ChevronUp, LogOut, UserRound } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Avatar } from '@/components/ui/avatar';
import type { Me } from '@/lib/auth/use-me';

export function roleLabel(me: Pick<Me, 'memberships'>, branchId: string | null): string {
  const chain = me.memberships.filter((membership) => membership.branch === null);
  const branches = me.memberships.filter(
    (membership) =>
      membership.branch !== null && (branchId === null || membership.branch.id === branchId),
  );
  return [...new Set([...chain, ...branches].map((membership) => membership.role.name))].join(', ');
}

const actionClass =
  'flex min-h-11 w-full items-center gap-3 rounded-control px-3 text-sm hover:bg-surface focus-visible:outline-2 focus-visible:outline-brand';

export function ProfileMenu({
  me,
  branchId,
  onLogout,
}: Readonly<{
  me: Me;
  branchId: string | null;
  onLogout: () => void;
}>) {
  const t = useTranslations('shell');
  const pathname = usePathname();
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const open = expandedPath === pathname;
  const id = useId();
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const roles = roleLabel(me, branchId);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) {
        setExpandedPath(null);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setExpandedPath(null);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  // Clear the disclosure on navigation, including a later return to the opening route.
  useEffect(() => {
    setExpandedPath(null);
  }, [pathname]);

  return (
    <div ref={container} className="relative border-t border-line pt-3">
      <div
        id={id}
        hidden={!open}
        className="absolute right-0 bottom-full left-0 mb-2 rounded-card border border-line bg-surface-raised p-2 shadow-lg"
      >
        <ul>
          <li>
            <Link href="/tai-khoan" className={actionClass}>
              <UserRound aria-hidden="true" className="size-4" />
              {t('nav.account')}
            </Link>
          </li>
          <li>
            <button type="button" onClick={onLogout} className={actionClass}>
              <LogOut aria-hidden="true" className="size-4" />
              {t('logout')}
            </button>
          </li>
        </ul>
      </div>
      <button
        ref={trigger}
        type="button"
        aria-label={t(open ? 'profile.close' : 'profile.open')}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setExpandedPath(open ? null : pathname)}
        className="flex min-h-11 w-full items-center gap-2 rounded-control py-2 text-left hover:bg-surface focus-visible:outline-2 focus-visible:outline-brand"
      >
        <Avatar name={me.user.fullName} decorative />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{me.user.fullName}</span>
          {roles ? <span className="block text-xs break-words text-ink-muted">{roles}</span> : null}
        </span>
        {open ? (
          <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
        ) : (
          <ChevronUp aria-hidden="true" className="size-4 shrink-0" />
        )}
      </button>
    </div>
  );
}
