'use client';
// The frame of the signed-in area. Waits for the session (a reload has no access token until the
// refresh cookie is exchanged), sends anonymous visitors to /dang-nhap?next=<here>, then draws the
// top bar, the menu by permission and the branch selector around the page.
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { ChannelAlertBar } from '@/components/channel/channel-alert-bar';
import { Button } from '@/components/ui/button';
import { useAuthSession, useAuthStatus } from '@/lib/auth/auth-provider';
import {
  reconcileBranch,
  rememberBranch,
  resolveBranch,
  type BranchChoice,
} from '@/lib/auth/branch-selection';
import { LOGIN_PATH, loginUrl } from '@/lib/auth/safe-next';
import { useMe, type Me } from '@/lib/auth/use-me';
import { RealtimeProvider } from '@/lib/realtime/realtime-provider';
import { cn } from '@/lib/utils';
import { BranchSelector } from './branch-selector';
import { visibleNavItems } from './nav';

export function AppShell({ children }: Readonly<{ children: ReactNode }>) {
  const t = useTranslations('shell');
  const session = useAuthSession();
  const status = useAuthStatus();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const me = useMe();

  useEffect(() => {
    void session.ensure();
  }, [session]);

  // True once the user pressed "Đăng xuất": that goes to a plain /dang-nhap. A session that ended on
  // its own (expired, revoked) keeps `next` so the user returns to where they were.
  const leaving = useRef(false);
  const logout = () => {
    leaving.current = true;
    void session.logout();
  };

  useEffect(() => {
    if (status !== 'anonymous') return;
    router.replace(
      leaving.current ? LOGIN_PATH : loginUrl(search ? `${pathname}?${search}` : pathname),
    );
  }, [status, router, pathname, search]);

  if (status === 'unavailable') {
    return (
      <Notice
        title={t('unavailable.title')}
        body={t('unavailable.body')}
        action={t('unavailable.retry')}
        onAction={() => void session.ensure()}
        logoutLabel={t('logout')}
        onLogout={logout}
      />
    );
  }
  // Only when there is nothing to show: a failed background refetch keeps the frame and its data.
  if (status === 'authenticated' && me.isError && !me.data) {
    return (
      <Notice
        title={t('meError.title')}
        body={t('meError.body')}
        action={t('meError.retry')}
        onAction={() => void me.refetch()}
        logoutLabel={t('logout')}
        onLogout={logout}
      />
    );
  }
  if (status !== 'authenticated' || !me.data) {
    return (
      <p role="status" className="p-6 text-ink-muted">
        {t('loading')}
      </p>
    );
  }
  return (
    <Frame me={me.data} onLogout={logout}>
      {children}
    </Frame>
  );
}

const isInboxPath = (pathname: string) =>
  pathname === '/hop-chat' || pathname.startsWith('/hop-chat/');

function Notice({
  title,
  body,
  action,
  onAction,
  logoutLabel,
  onLogout,
}: Readonly<{
  title: string;
  body: string;
  action: string;
  onAction: () => void;
  logoutLabel: string;
  onLogout: () => void;
}>) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-4">
      <h1 className="text-xl font-bold text-balance">{title}</h1>
      <p className="text-ink-muted">{body}</p>
      <div className="flex flex-wrap gap-2">
        <Button onClick={onAction}>{action}</Button>
        {/* A way out when retrying cannot help (suspended tenant, removed user). */}
        <Button variant="outline" onClick={onLogout}>
          {logoutLabel}
        </Button>
      </div>
    </main>
  );
}

function Frame({
  me,
  onLogout,
  children,
}: Readonly<{ me: Me; onLogout: () => void; children: ReactNode }>) {
  const t = useTranslations('shell');
  const pathname = usePathname();
  // The inbox scrolls inside its own columns: the frame gets a bounded height there only (D2).
  const inbox = isInboxPath(pathname);
  const [chosen, setChosen] = useState<BranchChoice>(() => resolveBranch(me.user.id, me.branches));
  // Checked against the branches of every /me answer: one that was removed falls back.
  const branch = reconcileBranch(chosen, me.branches);
  const choose = (choice: BranchChoice) => {
    setChosen(choice);
    rememberBranch(me.user.id, choice);
  };

  return (
    <div className={cn('flex flex-col', inbox ? 'h-dvh' : 'min-h-dvh')}>
      <RealtimeProvider>
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:m-2 focus:rounded-md focus:bg-brand focus:px-3 focus:py-2 focus:text-brand-ink"
        >
          {t('skipToContent')}
        </a>
        <header className="border-b border-line bg-surface-raised">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-2">
            <nav aria-label={t('mainNav')} className="flex items-center gap-1">
              {visibleNavItems(me).map((item) => {
                // "Hộp chat" stays current on an open conversation (/hop-chat/<id>).
                const current =
                  pathname === item.href || (item.key === 'inbox' && isInboxPath(pathname));
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={current ? 'page' : undefined}
                    className={cn(
                      'rounded-md px-3 py-2 text-sm font-medium text-ink hover:bg-line/50',
                      'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand',
                      current && 'bg-line/50',
                    )}
                  >
                    {t(`nav.${item.key}`)}
                  </Link>
                );
              })}
            </nav>
            <div className="flex flex-wrap items-center gap-3">
              <BranchSelector branches={me.branches} value={branch} onChange={choose} />
              <span className="text-sm text-ink-muted">{me.user.fullName}</span>
              <Button variant="outline" size="sm" onClick={onLogout}>
                {t('logout')}
              </Button>
            </div>
          </div>
        </header>
        {/* The owner's Zalo alert on every page (US-CH-07); nothing for anyone else. */}
        <ChannelAlertBar me={me} />
        <div id="main" tabIndex={-1} className={cn('flex-1', inbox && 'flex min-h-0 flex-col')}>
          {children}
        </div>
      </RealtimeProvider>
    </div>
  );
}
