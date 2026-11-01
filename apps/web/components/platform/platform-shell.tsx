'use client';
// Frame of the Super Admin area: waits for the platform session (a reload has no access token until
// the platform refresh cookie is exchanged), sends anonymous visitors to the login page, and has a
// way out. The tenant app's shell is not used here: nothing in this area calls a tenant endpoint
// or shows tenant data.
import { useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { useAuthSession, useAuthStatus } from '@/lib/auth/auth-provider';

export const PLATFORM_LOGIN_PATH = '/quan-tri/dang-nhap';

export function PlatformShell({ children }: Readonly<{ children?: ReactNode }>) {
  const t = useTranslations('platform');
  const session = useAuthSession();
  const status = useAuthStatus();
  const router = useRouter();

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
          <span className="font-semibold">{t('brand')}</span>
          <Button variant="outline" size="sm" onClick={() => void session.logout()}>
            {t('shell.logout')}
          </Button>
        </div>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-6">{children}</main>
    </div>
  );
}
