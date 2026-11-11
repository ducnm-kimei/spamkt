'use client';
// S3-17d; US-INB-12; brainstorm §3.8; invariant 2: the bell in the top bar. From 761 px it opens a
// drop-down with the list (the profile menu's disclosure pattern); up to 760 px it is a link to
// /thong-bao. Notifications are the caller's own, so it shows for everyone signed in.
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Bell } from 'lucide-react';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'use-intl';
import { unreadLabel } from '@/lib/inbox/model';
import { useNotifications, useNotificationsRealtime } from '@/lib/notifications/queries';
import { NotificationList } from './notification-list';

const PHONE_QUERY = '(max-width: 760px)';
const watchPhone = (notify: () => void) => {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const media = window.matchMedia(PHONE_QUERY);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
};
const isPhone = () =>
  typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches;

const buttonClass =
  'relative inline-flex size-11 items-center justify-center rounded-control text-ink-muted hover:bg-brand-soft hover:text-brand focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand';

export function NotificationBell() {
  const t = useTranslations('shell.notifications');
  const pathname = usePathname();
  const phone = useSyncExternalStore(watchPhone, isPhone, () => false);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const open = openPath === pathname && !phone;
  const id = useId();
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useNotificationsRealtime();
  const unread = useNotifications().data?.pages[0]?.unreadCount ?? 0;
  const badge = unreadLabel(unread);
  const label = unread > 0 ? t('labelUnread', { count: unread }) : t('label');

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) {
        setOpenPath(null);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpenPath(null);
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
    setOpenPath(null);
  }, [pathname]);

  const icon = (
    <>
      <Bell aria-hidden="true" className="size-5" />
      {badge ? (
        <span
          aria-hidden="true"
          className="absolute top-1 right-1 min-w-4 rounded-full bg-danger px-1 text-center text-[10px] leading-4 font-semibold text-brand-ink"
        >
          {badge}
        </span>
      ) : null}
    </>
  );

  if (phone) {
    return (
      <Link href="/thong-bao" aria-label={label} className={buttonClass}>
        {icon}
      </Link>
    );
  }
  return (
    <div ref={container} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpenPath(open ? null : pathname)}
        className={buttonClass}
      >
        {icon}
      </button>
      <div
        id={id}
        hidden={!open}
        className="absolute top-full right-0 z-30 mt-2 max-h-[70vh] w-[360px] overflow-y-auto rounded-card border border-line bg-surface-raised p-2 shadow-lg"
      >
        {open ? <NotificationList onNavigate={() => setOpenPath(null)} /> : null}
      </div>
    </div>
  );
}
