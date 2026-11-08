'use client';
// Branches of the spa (US-TEN-09): list, add, edit, stop. Stopping a branch is confirmed in a
// dialog; the quota and "last active branch" rules are the API's (BRANCH_QUOTA_EXCEEDED,
// BRANCH_LAST_ACTIVE) and are explained, not pre-empted.
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2 } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { settingsErrorKey } from '@/lib/settings/errors';

type Branch = components['schemas']['BranchDto'];
const KEY = ['settings', 'branches'] as const;

export function BranchesPanel({ showQuota }: Readonly<{ showQuota: boolean }>) {
  const t = useTranslations('settings.branches');
  const errors = useTranslations('settings.errors');
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const [archived, setArchived] = useState(false);
  const [editing, setEditing] = useState<Branch | 'new' | null>(null);
  const [stopping, setStopping] = useState<Branch | null>(null);

  const list = useInfiniteQuery({
    queryKey: [...KEY, archived],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/branches', {
          params: { query: { status: archived ? 'all' : 'active', cursor: pageParam } },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const quota = useQuery({
    queryKey: ['subscription'],
    queryFn: () => unwrap(session.api().GET('/tenant/subscription')),
    enabled: showQuota,
  });
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const changed = () => {
    void client.invalidateQueries({ queryKey: KEY });
    void client.invalidateQueries({ queryKey: ['subscription'] });
    void client.invalidateQueries({ queryKey: ['me'] }); // the branch selector reads /me
  };

  const stop = useMutation({
    mutationFn: async (branch: Branch) => {
      const { error, response } = await session
        .api()
        .POST('/branches/{id}/archive', { params: { path: { id: branch.id } } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
    },
    onSuccess: () => {
      setStopping(null);
      toast({ title: t('archivedDone') });
      changed();
    },
  });

  return (
    <section aria-label={t('title')} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold">{t('title')}</h2>
          {quota.data ? (
            <p className="text-sm text-ink-muted">
              {t('usage', { used: quota.data.usedBranches, quota: quota.data.branchQuota })}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={archived}
              onChange={(e) => setArchived(e.target.checked)}
              className="size-4 accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
            />
            {t('showArchived')}
          </label>
          <Button onClick={() => setEditing('new')}>{t('add')}</Button>
        </div>
      </div>
      {list.isPending ? (
        <div
          role="status"
          aria-label={t('loading')}
          className="grid gap-4 min-[761px]:grid-cols-2 min-[1101px]:grid-cols-3"
        >
          <Skeleton className="h-48" />
          <Skeleton className="h-48" />
          <Skeleton className="h-48" />
        </div>
      ) : null}
      {list.isError ? (
        <Notice tone="danger" live>
          <div className="flex flex-col items-start gap-2">
            <p>{t('loadError')}</p>
            <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
              {t('retry')}
            </Button>
          </div>
        </Notice>
      ) : null}
      {list.data && items.length === 0 ? (
        <EmptyState as="h3" icon={Building2} title={t('emptyTitle')} description={t('empty')} />
      ) : null}
      <ul
        aria-label={t('title')}
        className="grid gap-4 min-[761px]:grid-cols-2 min-[1101px]:grid-cols-3"
      >
        {items.map((b) => (
          <li key={b.id}>
            <Card className="h-full">
              <CardHeader className="gap-3">
                <Building2 aria-hidden="true" className="size-7 text-brand" />
                <CardTitle as="h3">
                  {b.name}{' '}
                  {b.status === 'archived' ? <Badge tone="neutral">{t('archived')}</Badge> : null}
                </CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-1 text-sm text-ink-muted">
                {b.address ? <p>{b.address}</p> : null}
                {b.phone ? <p>{b.phone}</p> : null}
              </CardContent>
              {b.status === 'active' ? (
                <CardFooter className="mt-auto flex-wrap">
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={t('editLabel', { name: b.name })}
                    onClick={() => setEditing(b)}
                  >
                    {t('edit')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={t('archiveLabel', { name: b.name })}
                    onClick={() => setStopping(b)}
                  >
                    {t('archive')}
                  </Button>
                </CardFooter>
              ) : null}
            </Card>
          </li>
        ))}
      </ul>
      {list.hasNextPage ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() => void list.fetchNextPage()}
        >
          {t('loadMore')}
        </Button>
      ) : null}

      <BranchDialog
        key={editing === null ? 'closed' : editing === 'new' ? 'new' : editing.id}
        branch={editing}
        onClose={() => setEditing(null)}
        onSaved={changed}
      />
      <ConfirmDialog
        open={stopping !== null}
        title={t('archiveTitle')}
        body={t('archiveBody', { name: stopping?.name ?? '' })}
        confirmLabel={t('archiveConfirm')}
        pending={stop.isPending}
        error={stop.isError ? errors(settingsErrorKey(stop.error)) : null}
        onConfirm={() => stopping && stop.mutate(stopping)}
        onClose={() => {
          setStopping(null);
          stop.reset();
        }}
      />
    </section>
  );
}

function BranchDialog({
  branch,
  onClose,
  onSaved,
}: Readonly<{ branch: Branch | 'new' | null; onClose: () => void; onSaved: () => void }>) {
  const t = useTranslations('settings.branches');
  const errors = useTranslations('settings.errors');
  const session = useAuthSession();
  const { toast } = useToast();
  const ids = { name: useId(), address: useId(), phone: useId(), phoneHint: useId() };
  const existing = branch !== null && branch !== 'new' ? branch : null;
  const [name, setName] = useState(existing?.name ?? '');
  const [address, setAddress] = useState(existing?.address ?? '');
  const [phone, setPhone] = useState(existing?.phone ?? '');
  const [missing, setMissing] = useState(false);

  const save = useMutation({
    mutationFn: async () => {
      const body = {
        name: name.trim(),
        address: address.trim() || null,
        phone: phone.trim() || null,
      };
      const api = session.api();
      const { error, response } = existing
        ? await api.PATCH('/branches/{id}', { params: { path: { id: existing.id } }, body })
        : await api.POST('/branches', { body });
      if (!response.ok) throw ApiError.fromResponse(response, error);
    },
    onSuccess: () => {
      toast({ title: t('saved') });
      onSaved();
      onClose();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    if (!name.trim()) return setMissing(true);
    setMissing(false);
    save.mutate();
  };

  return (
    <Dialog
      open={branch !== null}
      onOpenChange={(open) => !open && onClose()}
      title={existing ? t('dialogEdit') : t('dialogCreate')}
      dismissOnBackdrop={false}
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.name} className="text-sm font-medium">
            {t('name')}
          </label>
          <Input
            id={ids.name}
            value={name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.address} className="text-sm font-medium">
            {t('address')}
          </label>
          <Input
            id={ids.address}
            value={address}
            maxLength={300}
            onChange={(e) => setAddress(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.phone} className="text-sm font-medium">
            {t('phone')}
          </label>
          <Input
            id={ids.phone}
            value={phone}
            inputMode="tel"
            onChange={(e) => setPhone(e.target.value)}
            aria-describedby={ids.phoneHint}
          />
          <p id={ids.phoneHint} className="text-sm text-ink-muted">
            {t('phoneHint')}
          </p>
        </div>
        {missing ? <FormError id="branch-missing">{t('nameRequired')}</FormError> : null}
        {save.isError ? (
          <FormError id="branch-error">{errors(settingsErrorKey(save.error))}</FormError>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" aria-disabled={save.isPending}>
            {save.isPending ? t('saving') : t('save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
