'use client';
// One role, read-only: permissions grouped by module with the scope granted ("Không" when none).
// Editing a custom role is the matrix editor (S1-20b); system roles are always read-only.
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { ForbiddenPage, NotFoundPage } from '@/components/app/status-page';
import { Button } from '@/components/ui/button';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, useMe } from '@/lib/auth/use-me';
import type { AppMessages } from '@/lib/i18n';
import { catalogueByModule } from '@/lib/roles/catalogue';

export const roleKey = (id: string) => ['roles', 'detail', id] as const;

export function RoleDetail({ id }: Readonly<{ id: string }>) {
  const t = useTranslations('roles');
  const root = useTranslations();
  const session = useAuthSession();
  const me = useMe();
  const allowed = !!me.data && can(me.data, 'role.manage');
  const role = useQuery({
    queryKey: roleKey(id),
    queryFn: () => unwrap(session.api().GET('/roles/{id}', { params: { path: { id } } })),
    enabled: allowed,
  });
  if (me.isPending) return null;
  if (!allowed) return <ForbiddenPage />;
  if (role.error instanceof ApiError && role.error.status === 404) return <NotFoundPage />;
  if (role.isError) {
    return (
      <main className="mx-auto flex max-w-3xl flex-col items-start gap-2 px-4 py-6">
        <p role="alert" className="font-medium">
          {t('detail.loadError')}
        </p>
        <Button variant="outline" onClick={() => void role.refetch()}>
          {t('detail.retry')}
        </Button>
      </main>
    );
  }
  if (!role.data) return null;

  const granted = new Map(role.data.grants.map((g) => [g.permission, g.scope]));
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-6">
      <Link href="/vai-tro" className="text-sm text-brand underline-offset-4 hover:underline">
        ← {t('detail.back')}
      </Link>
      <h1 className="text-2xl font-bold text-balance">{role.data.name}</h1>
      {role.data.isSystem ? <p className="text-sm text-ink-muted">{t('detail.system')}</p> : null}
      <div className="flex flex-col gap-4">
        {catalogueByModule().map(({ module, entries }) => (
          <section
            key={module}
            aria-label={root(`permModule.${module as keyof AppMessages['permModule']}`)}
            className="rounded-lg border border-line bg-surface-raised p-4"
          >
            <h2 className="mb-2 text-base font-semibold">
              {root(`permModule.${module as keyof AppMessages['permModule']}`)}
            </h2>
            <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
              {entries.map((entry) => (
                <div key={entry.permission} className="contents">
                  <dt>
                    {root(`perm.${entry.permission}`)}{' '}
                    <code className="text-xs text-ink-muted">{entry.permission}</code>
                    {entry.sensitive ? (
                      <span className="ml-1 text-xs text-ink-muted">· {t('detail.sensitive')}</span>
                    ) : null}
                    {entry.phase === 2 ? (
                      <span className="ml-1 text-xs text-ink-muted">· {t('detail.phase2')}</span>
                    ) : null}
                  </dt>
                  <dd className="font-medium">
                    {root(`scope.${granted.get(entry.permission) ?? 'none'}`)}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </main>
  );
}
