'use client';
// Role list (US-TEN-14..16). System roles are view-and-clone only (the owner role: view only);
// custom roles can be edited, cloned and deleted. A role still assigned cannot be deleted: the API
// says ROLE_IN_USE and the dialog explains it. `can(role.manage)` only decides what is drawn.
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { Button, buttonVariants } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, useMe } from '@/lib/auth/use-me';
import { roleErrorKey } from '@/lib/roles/errors';
import { ROLES_KEY } from '@/lib/roles/keys';
import { CreateRoleDialog } from './create-role-dialog';

type Summary = components['schemas']['RoleSummaryDto'];

export function RolesPage() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'role.manage')) return <ForbiddenPage />;
  return <RoleList />;
}

function RoleList() {
  const t = useTranslations('roles');
  const errors = useTranslations('roles.errors');
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const [creating, setCreating] = useState<Summary | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Summary | null>(null);

  const list = useInfiniteQuery({
    queryKey: ['roles', 'all'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(session.api().GET('/roles', { params: { query: { cursor: pageParam, limit: 100 } } })),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const clonable = items.filter((r) => r.systemKey !== 'owner');

  const remove = useMutation({
    mutationFn: async (role: Summary) => {
      const { error, response } = await session
        .api()
        .DELETE('/roles/{id}', { params: { path: { id: role.id } } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
    },
    onSuccess: () => {
      setDeleting(null);
      toast({ title: t('deleteDialog.done') });
      void client.invalidateQueries({ queryKey: ROLES_KEY });
    },
  });

  const actions = (r: Summary) => (
    <div className="flex flex-wrap gap-2">
      <Link
        href={`/vai-tro/${r.id}`}
        aria-label={t(r.isSystem ? 'viewLabel' : 'editLabel', { name: r.name })}
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
      >
        {t(r.isSystem ? 'view' : 'edit')}
      </Link>
      {r.systemKey === 'owner' ? null : (
        <Button
          variant="outline"
          size="sm"
          aria-label={t('cloneLabel', { name: r.name })}
          onClick={() => setCreating(r)}
        >
          {t('clone')}
        </Button>
      )}
      {r.isSystem ? null : (
        <Button
          variant="outline"
          size="sm"
          aria-label={t('deleteLabel', { name: r.name })}
          onClick={() => setDeleting(r)}
        >
          {t('delete')}
        </Button>
      )}
    </div>
  );
  const type = (r: Summary) => t(r.isSystem ? 'type.system' : 'type.custom');

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-4 px-4 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">{t('title')}</h1>
        <Button onClick={() => setCreating('new')}>{t('create')}</Button>
      </div>
      {list.isPending ? (
        <p role="status" className="text-ink-muted">
          {t('list.loading')}
        </p>
      ) : null}
      {list.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="font-medium">
            {t('list.loadError')}
          </p>
          <Button variant="outline" onClick={() => void list.refetch()}>
            {t('list.retry')}
          </Button>
        </div>
      ) : null}
      {list.data && items.length === 0 ? <p className="text-ink-muted">{t('list.empty')}</p> : null}
      {items.length > 0 ? (
        <>
          <Table aria-label={t('list.aria')} containerClassName="hidden md:block">
            <TableHeader>
              <TableRow>
                <TableHead>{t('columns.role')}</TableHead>
                <TableHead>{t('columns.type')}</TableHead>
                <TableHead>{t('columns.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="font-medium">
                    {r.name}
                    {r.systemKey === 'owner' ? (
                      <span className="ml-2 text-ink-muted">({t('locked')})</span>
                    ) : null}
                  </TableCell>
                  <TableCell>{type(r)}</TableCell>
                  <TableCell>{actions(r)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <ul aria-label={t('list.aria')} className="flex flex-col gap-2 md:hidden">
            {items.map((r) => (
              <li
                key={r.id}
                className="flex flex-col gap-2 rounded-lg border border-line bg-surface-raised p-3"
              >
                <span className="font-medium">
                  {r.name} <span className="text-sm font-normal text-ink-muted">· {type(r)}</span>
                </span>
                {actions(r)}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {list.hasNextPage ? (
        <Button variant="outline" className="self-start" onClick={() => void list.fetchNextPage()}>
          {t('list.loadMore')}
        </Button>
      ) : null}

      <CreateRoleDialog
        key={creating === null ? 'closed' : creating === 'new' ? 'new' : creating.id}
        open={creating !== null}
        source={creating === null || creating === 'new' ? null : creating}
        clonable={clonable}
        onClose={() => setCreating(null)}
      />
      <ConfirmDialog
        open={deleting !== null}
        title={t('deleteDialog.title')}
        body={t('deleteDialog.body', { name: deleting?.name ?? '' })}
        confirmLabel={t('deleteDialog.confirm')}
        pending={remove.isPending}
        error={remove.isError ? errors(roleErrorKey(remove.error)) : null}
        onConfirm={() => deleting && remove.mutate(deleting)}
        onClose={() => {
          setDeleting(null);
          remove.reset();
        }}
      />
    </main>
  );
}
