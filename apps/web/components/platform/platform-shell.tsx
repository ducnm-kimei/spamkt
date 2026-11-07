'use client';
// Frame of the Super Admin area: waits for the platform session (a reload has no access token until
// the platform refresh cookie is exchanged), sends anonymous visitors to the login page, and has a
// way out. The tenant app's shell is not used here: nothing in this area calls a tenant endpoint
// or shows tenant data. The menu marks the current area with aria-current (S2-18d).
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { useAuthSession, useAuthStatus } from '@/lib/auth/auth-provider';
import { cn } from '@/lib/utils';

export const PLATFORM_LOGIN_PATH = '/quan-tri/dang-nhap';

const under = (pathname: string, root: string) =>
  pathname === root || pathname.startsWith(`${root}/`);
const NAV = [
  {
    key: 'tenants',
    href: '/quan-tri',
    current: (p: string) => p === '/quan-tri' || under(p, '/quan-tri/tenant'),
  },
  {
    key: 'channels',
    href: '/quan-tri/kenh-zalo',
    current: (p: string) => under(p, '/quan-tri/kenh-zalo'),
  },
] as const;

export function PlatformShell({ children }: Readonly<{ children?: ReactNode }>) {
  const t = useTranslations('platform');
  const session = useAuthSession();
  const status = useAuthStatus();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    void session.ensure();
  }, [session]);
  useEffect(() => {
    if (status === 'anonymous') router.replace(PLATFORM_LOGIN_PATH);
  }, [status, router]);

  if (status === 'unavailable') {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-4">
        <p role="alert" className="font-medium">
          {t('shell.unavailable')}
        </p>
        <div>
          <Button onClick={() => void session.ensure()}>{t('shell.retry')}</Button>
        </div>
      </main>
    );
  }
  if (status !== 'authenticated') {
    return (
      <p role="status" className="p-6 text-ink-muted">
        {t('shell.loading')}
      </p>
    );
  }
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-line bg-surface-raised">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-semibold">{t('brand')}</span>
            <nav aria-label={t('nav.label')} className="flex items-center gap-1">
              {NAV.map((item) => {
                const current = item.current(pathname);
                return (
                  <Link
                    key={item.key}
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
          </div>
          <Button variant="outline" size="sm" onClick={() => void session.logout()}>
            {t('shell.logout')}
          </Button>
        </div>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-6">{children}</main>
    </div>
  );
}
