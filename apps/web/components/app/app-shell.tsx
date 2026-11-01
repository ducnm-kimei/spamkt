'use client';
// The frame of the signed-in area. Waits for the session (a reload has no access token until the
// refresh cookie is exchanged), sends anonymous visitors to /dang-nhap?next=<here>, then draws the
// top bar, the menu by permission and the branch selector around the page.
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { useAuthSession, useAuthStatus } from '@/lib/auth/auth-provider';
import { rememberBranch, resolveBranch, type BranchChoice } from '@/lib/auth/branch-selection';
import { loginUrl } from '@/lib/auth/safe-next';
import { useMe, type Me } from '@/lib/auth/use-me';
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

  useEffect(() => {
    if (status === 'anonymous')
      router.replace(loginUrl(search ? `${pathname}?${search}` : pathname));
  }, [status, router, pathname, search]);

  if (status === 'unavailable') {
    return (
      <Notice
        title={t('unavailable.title')}
        body={t('unavailable.body')}
        action={t('unavailable.retry')}
        onAction={() => void session.ensure()}
      />
    );
  }
  if (status === 'authenticated' && me.isError) {
    return (
      <Notice
        title={t('meError.title')}
        body={t('meError.body')}
        action={t('meError.retry')}
        onAction={() => void me.refetch()}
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
  return <Frame me={me.data}>{children}</Frame>;
}

function Notice({
  title,
  body,
  action,
  onAction,
}: Readonly<{ title: string; body: string; action: string; onAction: () => void }>) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-4">
      <h1 className="text-xl font-bold text-balance">{title}</h1>
      <p className="text-ink-muted">{body}</p>
      <div>
        <Button onClick={onAction}>{action}</Button>
      </div>
    </main>
  );
}

function Frame({ me, children }: Readonly<{ me: Me; children: ReactNode }>) {
  const t = useTranslations('shell');
  const session = useAuthSession();
  const pathname = usePathname();
  const [branch, setBranch] = useState<BranchChoice>(() => resolveBranch(me.user.id, me.branches));
  const choose = (choice: BranchChoice) => {
    setBranch(choice);
    rememberBranch(me.user.id, choice);
  };

  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:m-2 focus:rounded-md focus:bg-brand focus:px-3 focus:py-2 focus:text-brand-ink"
      >
        {t('skipToContent')}
      </a>
      <header className="border-b border-line bg-surface-raised">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-2">
          <nav aria-label={t('mainNav')} className="flex items-center gap-1">
            {visibleNavItems(me).map((item) => (
              <Link
                key={item.href}
                href={item.href}
                aria-current={pathname === item.href ? 'page' : undefined}
                className={cn(
                  'rounded-md px-3 py-2 text-sm font-medium text-ink hover:bg-line/50',
                  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand',
                  pathname === item.href && 'bg-line/50',
                )}
              >
                {t(`nav.${item.key}`)}
              </Link>
            ))}
          </nav>
          <div className="flex flex-wrap items-center gap-3">
            <BranchSelector branches={me.branches} value={branch} onChange={choose} />
            <span className="text-sm text-ink-muted">{me.user.fullName}</span>
            <Button variant="outline" size="sm" onClick={() => void session.logout()}>
              {t('logout')}
            </Button>
          </div>
        </div>
      </header>
      <div id="main" tabIndex={-1} className="flex-1">
        {children}
      </div>
    </div>
  );
}
