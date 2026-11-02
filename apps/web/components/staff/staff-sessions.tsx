'use client';
// Live sessions of one staff member (US-TEN-06/07): list, sign one device out, sign all out. Each
// sign-out is confirmed in a dialog. The caller's own device is labelled and not offered.
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { staffErrorKey } from '@/lib/staff/errors';

type Target = { kind: 'one'; id: string; device: string } | { kind: 'all' } | null;

export function sessionsKey(userId: string) {
  return ['staff', 'sessions', userId] as const;
}

export function StaffSessions({
  userId,
  name,
  onCount,
}: Readonly<{ userId: string; name: string; onCount?: (count: number) => void }>) {
  const t = useTranslations('staff.detail.sessions');
  const errors = useTranslations('staff.errors');
  const format = useFormatter();
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const [target, setTarget] = useState<Target>(null);

  const list = useInfiniteQuery({
    queryKey: sessionsKey(userId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/users/{id}/sessions', {
          params: { path: { id: userId }, query: { cursor: pageParam } },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const count = items.length;
  useEffect(() => onCount?.(count), [count, onCount]);

  const revoke = useMutation({
    mutationFn: async (what: NonNullable<Target>) => {
      const api = session.api();
      const { error, response } =
        what.kind === 'all'
          ? await api.DELETE('/users/{id}/sessions', { params: { path: { id: userId } } })
          : await api.DELETE('/users/{id}/sessions/{sessionId}', {
              params: { path: { id: userId, sessionId: what.id } },
            });
      // Already gone is what was asked for.
      if (!response.ok && response.status !== 404) throw ApiError.fromResponse(response, error);
    },
    onSuccess: () => {
      setTarget(null);
      toast({ title: t('done') });
      void client.invalidateQueries({ queryKey: sessionsKey(userId) });
    },
  });
  const when = (iso: string) =>
    format.dateTime(new Date(iso), { dateStyle: 'short', timeStyle: 'short' });
  const others = items.filter((s) => !s.isCurrent);

  return (
    <div className="flex flex-col gap-3">
      {list.isPending ? (
        <p role="status" className="text-sm text-ink-muted">
          {t('loading')}
        </p>
      ) : null}
      {list.isError ? (
        <p role="alert" className="text-sm font-medium">
          {t('loadError')}
        </p>
      ) : null}
      {list.data && items.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('empty')}</p>
      ) : null}
      <ul className="flex flex-col divide-y divide-line">
        {items.map((s) => {
          const device = s.deviceLabel ?? t('unknownDevice');
          return (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div className="flex flex-col gap-0.5 text-sm">
                <span className="font-medium">
                  {device}
                  {s.isCurrent ? (
                    <span className="ml-2 rounded-full bg-brand px-2 py-0.5 text-xs text-brand-ink">
                      {t('current')}
                    </span>
                  ) : null}
                </span>
                <span className="text-ink-muted">
                  {t('signedIn', { time: when(s.createdAt) })} ·{' '}
                  {t('lastSeen', { time: when(s.lastSeenAt) })}
                </span>
              </div>
              {s.isCurrent ? null : (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={t('signOutLabel', { device })}
                  onClick={() => setTarget({ kind: 'one', id: s.id, device })}
                >
                  {t('signOut')}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap gap-2">
        {list.hasNextPage ? (
          <Button variant="outline" size="sm" onClick={() => void list.fetchNextPage()}>
            {t('loadMore')}
          </Button>
        ) : null}
        {others.length > 0 ? (
          <Button variant="outline" size="sm" onClick={() => setTarget({ kind: 'all' })}>
            {t('signOutAll')}
          </Button>
        ) : null}
      </div>
      <ConfirmDialog
        open={target !== null}
        title={target?.kind === 'all' ? t('confirmAllTitle') : t('confirmOneTitle')}
        body={
          target?.kind === 'all'
            ? t('confirmAllBody', { name })
            : t('confirmOneBody', { device: target?.device ?? '' })
        }
        confirmLabel={t('signOut')}
        pending={revoke.isPending}
        error={revoke.isError ? errors(staffErrorKey(revoke.error)) : null}
        onConfirm={() => target && revoke.mutate(target)}
        onClose={() => {
          setTarget(null);
          revoke.reset();
        }}
      />
    </div>
  );
}
