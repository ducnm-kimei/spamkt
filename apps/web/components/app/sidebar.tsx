'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Flower2,
  LayoutDashboard,
  CalendarCheck,
  CalendarClock,
  CalendarDays,
  Boxes,
  ChartColumn,
  Megaphone,
  MessageCircle,
  ScrollText,
  Settings,
  UserRoundCog,
  Users,
  UsersRound,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { avatarInitials } from '@/components/ui/avatar';
import type { BranchChoice } from '@/lib/auth/branch-selection';
import type { Me } from '@/lib/auth/use-me';
import { cn } from '@/lib/utils';
import { BranchSelector } from './branch-selector';
import { isNavCurrent, navGroups, visibleNavItems, type NavItem } from './nav';
import { ProfileMenu } from './profile-menu';
import { Badge } from '@/components/ui/badge';
import { can } from '@/lib/auth/use-me';
import { usePendingAppointmentCount } from '@/lib/appointments/queries';
import { useInventoryFeatures } from '@/lib/inventory/availability';

const icons = {
  overview: LayoutDashboard,
  inbox: MessageCircle,
  customers: Users,
  appointments: CalendarDays,
  schedule: CalendarClock,
  shiftRequests: CalendarDays,
  campaign: Megaphone,
  inventory: Boxes,
  myDay: CalendarCheck,
  reports: ChartColumn,
  staff: UsersRound,
  auditLog: ScrollText,
  settings: Settings,
  account: UserRoundCog,
};

export function NavList({
  items,
  onNavigate,
}: Readonly<{
  items: readonly (NavItem & { badge?: ReactNode })[];
  onNavigate?: () => void;
}>) {
  const t = useTranslations('shell');
  const pathname = usePathname();
  return navGroups(items).map((group) => (
    <ul
      key={group.key}
      className={cn('space-y-1', group.key === 'manage' && 'mt-4 border-t border-line pt-4')}
    >
      {group.items.map((item) => {
        const Icon = icons[item.key];
        const current = isNavCurrent(item, pathname);
        const badge = items.find((entry) => entry.key === item.key)?.badge;
        return (
          <li key={item.key}>
            <Link
              href={item.href}
              onClick={onNavigate}
              aria-current={current ? 'page' : undefined}
              className={cn(
                'flex min-h-11 items-center gap-3 rounded-control px-3 py-2 text-sm text-ink-muted hover:bg-surface focus-visible:outline-2 focus-visible:outline-brand',
                current && 'bg-brand-soft font-semibold text-brand',
              )}
            >
              <Icon aria-hidden="true" className="size-[19px] shrink-0" />
              <span className="flex-1">{t(`nav.${item.key}`)}</span>
              {badge}
            </Link>
          </li>
        );
      })}
    </ul>
  ));
}

export function Sidebar({
  me,
  tenantName,
  branch,
  onChoose,
  onLogout,
}: Readonly<{
  me: Me;
  tenantName?: string;
  branch: BranchChoice;
  onChoose: (choice: BranchChoice) => void;
  onLogout: () => void;
}>) {
  const t = useTranslations('shell');
  const pending = usePendingAppointmentCount(can(me, 'appointment.approve'));
  const inventoryFeatures = useInventoryFeatures(me);
  const navItems = visibleNavItems(me, undefined, inventoryFeatures).map((item) =>
    item.key === 'appointments' && pending.data?.count
      ? { ...item, badge: <Badge tone="warning">{pending.data.count}</Badge> }
      : item,
  );
  return (
    <aside className="fixed inset-y-0 left-0 z-30 flex w-[236px] flex-col border-r border-line bg-surface-raised px-[18px] pt-8 pb-4 min-[761px]:max-[1350px]:w-[212px] min-[761px]:max-[1350px]:px-3 phone:hidden">
      <Link
        href="/"
        aria-label={t('logoHome')}
        className="flex min-h-11 shrink-0 items-center gap-3 rounded-control px-2 text-brand focus-visible:outline-2 focus-visible:outline-brand"
      >
        <Flower2 aria-hidden="true" className="size-[30px]" />
        <span className="font-display text-3xl font-semibold">
          spamkt
          <span className="block font-sans text-xs tracking-widest text-ink-muted">
            {t('logoTagline')}
          </span>
        </span>
      </Link>
      <div className="my-7 flex shrink-0 items-start gap-3 rounded-card border border-line bg-surface p-3">
        <span
          aria-hidden="true"
          className="flex size-10 shrink-0 items-center justify-center rounded-control bg-brand-soft text-sm font-semibold text-brand"
        >
          {avatarInitials(tenantName ?? '')}
        </span>
        <div className="min-w-0 flex-1">
          {tenantName ? <p className="text-sm font-semibold break-words">{tenantName}</p> : null}
          <BranchSelector
            branches={me.branches}
            value={branch}
            onChange={onChoose}
            className="flex-col items-stretch gap-0 [&_label]:text-xs [&_select]:w-full [&_select]:min-w-0 [&_select]:max-w-full [&_select]:px-1"
          />
        </div>
      </div>
      <p className="mb-3 px-3 text-xs tracking-widest text-ink-muted uppercase">{t('workspace')}</p>
      <nav aria-label={t('mainNav')} className="min-h-0 flex-1 overflow-y-auto px-1 pb-4">
        <NavList items={navItems} />
      </nav>
      <ProfileMenu me={me} branchId={branch} onLogout={onLogout} />
    </aside>
  );
}
