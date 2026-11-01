'use client';
// Full-page states for "no such page" (404) and "no permission" (403). The API answers a record
// outside the user's scope or tenant with 404 and a missing functional permission with 403
// (CLAUDE.md invariant 2); the screen says the same thing in both cases of 404 and never names what
// exists. A client component (useTranslations under <I18nProvider>, which the root layout mounts, so
// app/not-found.tsx gets it too): it must not import lib/i18n.server, which is server-only and
// breaks the build the moment a client screen imports this file.
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { buttonVariants } from '@/components/ui/button';

function StatusPage({
  code,
  title,
  body,
}: Readonly<{ code: string; title: string; body: string }>) {
  const t = useTranslations('status');
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-4 py-12">
      <p className="text-sm font-semibold tracking-wide text-brand">{code}</p>
      <h1 className="text-2xl font-bold text-balance">{title}</h1>
      <p className="text-ink-muted">{body}</p>
      <div>
        <Link href="/" className={buttonVariants()}>
          {t('home')}
        </Link>
      </div>
    </main>
  );
}

export function NotFoundPage() {
  const t = useTranslations('status');
  return <StatusPage code="404" title={t('notFound.title')} body={t('notFound.body')} />;
}

export function ForbiddenPage() {
  const t = useTranslations('status');
  return <StatusPage code="403" title={t('forbidden.title')} body={t('forbidden.body')} />;
}
