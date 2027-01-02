'use client';
// The frame of the signed-in area. Waits for the session (a reload has no access token until the
// refresh cookie is exchanged), sends anonymous visitors to /dang-nhap?next=<here>, then draws the
// top bar, the menu by permission and the branch selector around the page.
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { CallBar } from '@/components/calls/call-bar';
import { CallDock } from '@/components/calls/call-dock';
import { ChannelAlertBar } from '@/components/channel/channel-alert-bar';
import { PushOnboarding } from '@/components/push/push-onboarding';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuthSession, useAuthStatus } from '@/lib/auth/auth-provider';
import {
  reconcileBranch,
  rememberBranch,
  resolveBranch,
  type BranchChoice,
} from '@/lib/auth/branch-selection';
import { LOGIN_PATH, loginUrl } from '@/lib/auth/safe-next';
import { useMe, type Me } from '@/lib/auth/use-me';
import { useBrandColour } from '@/lib/theme/brand-colour';
import { usePushOpenedReport } from '@/lib/push/opened';
import { RealtimeProvider } from '@/lib/realtime/realtime-provider';
import { useTenantProfile } from '@/lib/tenant/queries';
import { cn } from '@/lib/utils';
import { ContentSkeleton } from './content-skeleton';
import { MobileNav } from './mobile-nav';
import { MoreSheet } from './more-sheet';
import { Sidebar } from './sidebar';
import { Topbar } from './topbar';

export function AppShell({ children }: Readonly<{ children: ReactNode }>) {
  const t = useTranslations('shell');
  const session = useAuthSession();
  const status = useAuthStatus();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const me = useMe();
  usePushOpenedReport(); // S3-19a: reports a notification click (?push=<kind>) once, then strips it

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
      <ShellNotice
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
      <ShellNotice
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
      <div className="flex min-h-dvh">
        <div
          aria-hidden="true"
          className="fixed inset-y-0 left-0 w-[236px] border-r border-line bg-surface-raised p-[18px] min-[761px]:max-[1350px]:w-[212px] phone:hidden"
        >
          <Skeleton className="mt-8 h-14" />
          <Skeleton className="mt-7 h-20" />
          <Skeleton className="mt-7 h-64" />
        </div>
        <div className="ml-[236px] min-w-0 flex-1 min-[761px]:max-[1350px]:ml-[212px] phone:ml-0">
          <div aria-hidden="true" className="h-[76px] border-b border-line bg-surface-raised" />
          <div className="mx-auto max-w-[1720px] px-[34px] py-8 min-[761px]:max-[1350px]:px-[25px] min-[761px]:max-[1350px]:py-[27px]">
            <ContentSkeleton />
          </div>
        </div>
      </div>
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

function ShellNotice({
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
  const tenant = useTenantProfile();
  useBrandColour(tenant.data?.settings.brandColor);
  const [moreOpen, setMoreOpen] = useState(false);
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
        <Sidebar
          me={me}
          tenantName={tenant.data?.name}
          tenantLogoUrl={tenant.data?.logoUrl}
          branch={branch}
          onChoose={choose}
          onLogout={onLogout}
        />
        <div className="ml-[236px] box-border flex min-h-0 flex-1 flex-col pb-[var(--app-bottom-offset)] min-[761px]:max-[1350px]:ml-[212px] phone:ml-0">
          <Topbar
            userName={me.user.fullName}
            tenantName={tenant.data?.name}
            tenantLogoUrl={tenant.data?.logoUrl}
          />
          {/* The owner's Zalo alert on every page (US-CH-07); nothing for anyone else. */}
          <ChannelAlertBar me={me} />
          <CallBar me={me} tenantId={tenant.data?.id} />
          <div
            id="main"
            tabIndex={-1}
            className={cn(
              'mx-auto w-full max-w-[1720px] flex-1 px-[34px] py-8 min-[761px]:max-[1350px]:px-[25px] min-[761px]:max-[1350px]:py-[27px]',
              inbox &&
                'flex min-h-0 flex-col min-[761px]:overflow-y-auto phone:px-0 phone:pt-5 phone:pb-0',
            )}
          >
            {children}
          </div>
          <footer className="flex shrink-0 items-center justify-between gap-4 border-t border-line px-8 py-4 text-xs text-ink-muted phone:hidden">
            <span>{tenant.data?.name}</span>
            <span>{t('footer')}</span>
          </footer>
        </div>
        <MobileNav me={me} open={moreOpen} onOpenChange={setMoreOpen} />
        <MoreSheet
          me={me}
          tenantName={tenant.data?.name}
          tenantLogoUrl={tenant.data?.logoUrl}
          branch={branch}
          onChoose={choose}
          open={moreOpen}
          onOpenChange={setMoreOpen}
          onLogout={onLogout}
        />
        {/* S3-19e: the one-time "Bật thông báo" dialog; nothing until the device list is known. */}
        <PushOnboarding />
        <CallDock me={me} tenantId={tenant.data?.id} />
      </RealtimeProvider>
    </div>
  );
}
