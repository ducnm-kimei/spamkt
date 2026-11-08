'use client';
// Role list (US-TEN-14..16). System roles are view-and-clone only (the owner role: view only);
// custom roles can be edited, cloned and deleted. A role still assigned cannot be deleted: the API
// says ROLE_IN_USE and the dialog explains it. `can(role.manage)` only decides what is drawn.
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { StaffFrame } from '@/components/staff/staff-frame';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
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
  const me = useMe().data!;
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
  const badge = (r: Summary) =>
    r.systemKey === 'owner' ? (
      <Badge tone="neutral">{t('badge.locked')}</Badge>
    ) : r.isSystem ? (
      <Badge tone="brand">{t('badge.system')}</Badge>
    ) : (
      <Badge tone="success">{t('badge.custom')}</Badge>
    );

  return (
    <StaffFrame me={me} current="/vai-tro">
      <Notice>{t('notice')}</Notice>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => setCreating('new')}>
          <Plus aria-hidden="true" /> {t('create')}
        </Button>
      </div>
      {list.isPending ? (
        <div role="status" className="flex flex-col gap-3">
          <span className="sr-only">{t('list.loading')}</span>
          <div className="grid gap-4 min-[761px]:grid-cols-2 min-[1101px]:grid-cols-3">
            {[0, 1, 2].map((key) => (
              <Skeleton key={key} className="h-32" />
            ))}
          </div>
        </div>
      ) : null}
      {list.isError ? (
        <Notice tone="danger" live>
          <p className="font-medium">{t('list.loadError')}</p>
          <Button variant="outline" className="mt-2" onClick={() => void list.refetch()}>
            {t('list.retry')}
          </Button>
        </Notice>
      ) : null}
      {list.data && items.length === 0 ? (
        <EmptyState
          as="h2"
          icon={ShieldCheck}
          title={t('list.emptyTitle')}
          description={t('list.empty')}
        />
      ) : null}
      {items.length > 0 ? (
        <ul
          aria-label={t('list.aria')}
          className="grid gap-4 min-[761px]:grid-cols-2 min-[1101px]:grid-cols-3"
        >
          {items.map((r) => (
            <li key={r.id} className="flex">
              <Card className="w-full justify-between">
                <CardHeader className="flex-row items-start justify-between gap-3">
                  <CardTitle as="h3" className="break-words">
                    {r.name}
                  </CardTitle>
                  {badge(r)}
                </CardHeader>
                <CardFooter>{actions(r)}</CardFooter>
              </Card>
            </li>
          ))}
        </ul>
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
    </StaffFrame>
  );
}
