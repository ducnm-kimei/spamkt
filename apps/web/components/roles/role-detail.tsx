'use client';
// One role, read-only: permissions grouped by module with the scope granted ("Không" when none).
// Editing a custom role is the matrix editor (S1-20b); system roles are always read-only.
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { ForbiddenPage, NotFoundPage } from '@/components/app/status-page';
import { Button } from '@/components/ui/button';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, useMe } from '@/lib/auth/use-me';
import { roleKey } from '@/lib/roles/keys';
import { GrantsView } from './grants-view';
import { RoleEditor } from './role-editor';

export function RoleDetail({ id }: Readonly<{ id: string }>) {
  const t = useTranslations('roles');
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

  const data = role.data;
  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-4 px-4 py-6">
      <Link
        href="/vai-tro"
        className="inline-flex min-h-11 items-center gap-2 self-start text-sm text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        {t('detail.back')}
      </Link>
      {data.isSystem ? (
        <>
          <h1 className="text-2xl font-bold text-balance">{data.name}</h1>
          <p className="text-sm text-ink-muted">{t('detail.system')}</p>
          <GrantsView grants={data.grants} />
        </>
      ) : (
        <>
          {/* The matrix is wide: a phone gets the read-only list. */}
          <div className="hidden md:block">
            <RoleEditor
              key={`${data.id}:${data.version}`}
              role={data}
              me={me.data!}
              onReload={() => void role.refetch()}
            />
          </div>
          <div className="flex flex-col gap-4 md:hidden">
            <h1 className="text-2xl font-bold text-balance">{data.name}</h1>
            <p className="text-sm text-ink-muted">{t('editor.mobileHint')}</p>
            <GrantsView grants={data.grants} />
          </div>
        </>
      )}
    </main>
  );
}
