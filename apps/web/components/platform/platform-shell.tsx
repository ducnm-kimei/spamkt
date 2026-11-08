'use client';
// Frame of the Super Admin area: waits for the platform session (a reload has no access token until
// the platform refresh cookie is exchanged), sends anonymous visitors to the login page, and has a
// way out. The tenant app's shell is not used here: nothing in this area calls a tenant endpoint
// or shows tenant data. The menu marks the current area with aria-current (S2-18d). Every console
// page carries the lock strip: Super Admin sees no tenant customer, message or staff (S3-00e1).
import { Flower2, LockKeyhole, LogOut } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { ThemeToggle } from '@/components/ui/theme-switch';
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
    <div className="min-h-dvh bg-surface">
      <div className="mx-auto flex w-full max-w-[1400px] flex-col px-10 pb-10 phone:px-[18px] phone:pb-9">
        <header className="flex min-h-[100px] flex-wrap items-center justify-between gap-3 border-b border-line py-3 phone:min-h-[85px]">
          <Link
            href="/quan-tri"
            className="flex min-h-11 items-center gap-3 rounded-control px-2 text-brand focus-visible:outline-2 focus-visible:outline-brand"
          >
            <Flower2 aria-hidden="true" className="size-[30px]" />
            <span className="font-display text-3xl font-semibold">spamkt</span>
            <span className="text-xs tracking-widest text-ink-muted phone:hidden">
              {t('shell.logoTagline')}
            </span>
          </Link>
          <nav
            aria-label={t('nav.label')}
            className="flex items-center gap-1 phone:order-last phone:w-full"
          >
            {NAV.map((item) => {
              const current = item.current(pathname);
              return (
                <Link
                  key={item.key}
                  href={item.href}
                  aria-current={current ? 'page' : undefined}
                  className={cn(
                    'inline-flex min-h-11 items-center rounded-control px-4 text-sm font-medium',
                    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand',
                    current ? 'bg-brand-soft text-brand-deep' : 'text-ink hover:bg-line/50',
                  )}
                >
                  {t(`nav.${item.key}`)}
                </Link>
              );
            })}
          </nav>
          <div className="flex items-center gap-2">
            <ThemeToggle />
            <Button variant="secondary" onClick={() => void session.logout()}>
              <LogOut aria-hidden="true" />
              {t('shell.logout')}
            </Button>
          </div>
        </header>
        <main className="flex flex-1 flex-col gap-6 pt-6">
          <Notice icon={LockKeyhole}>{t('shell.lock')}</Notice>
          {children}
        </main>
      </div>
    </div>
  );
}
