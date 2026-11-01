// Full-page states for "no such page" (404) and "no permission" (403). The API answers a record
// outside the user's scope or tenant with 404 and a missing functional permission with 403
// (CLAUDE.md invariant 2); the screen says the same thing in both cases of 404 and never names what
// exists. Server component: usable from not-found.tsx and from client screens.
import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { translator as t } from '@/lib/i18n.server';

function StatusPage({
  code,
  title,
  body,
}: Readonly<{ code: string; title: string; body: string }>) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-4 py-12">
      <p className="text-sm font-semibold tracking-wide text-brand">{code}</p>
      <h1 className="text-2xl font-bold text-balance">{title}</h1>
      <p className="text-ink-muted">{body}</p>
      <div>
        {/* Not <Button asChild>: this is a server component and Button is not a client one, so
            its click handler cannot be handed to Link. */}
        <Link href="/" className={buttonVariants()}>
          {t('status.home')}
        </Link>
      </div>
    </main>
  );
}

export function NotFoundPage() {
  return (
    <StatusPage code="404" title={t('status.notFound.title')} body={t('status.notFound.body')} />
  );
}

export function ForbiddenPage() {
  return (
    <StatusPage code="403" title={t('status.forbidden.title')} body={t('status.forbidden.body')} />
  );
}
