'use client';
// My signed-in devices (GET /me/sessions, DELETE /me/sessions[/{id}]). The current device has no
// sign-out button here: the top bar's "Đăng xuất" ends it and clears the local session too.
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { components } from '@/lib/api/schema';
import { Section } from './account-page';

type SessionSummary = components['schemas']['SessionSummaryDto'];
export const SESSIONS_KEY = ['me', 'sessions'] as const;
const KEY = SESSIONS_KEY;

export function SessionsPanel() {
  const t = useTranslations('account.sessions');
  const format = useFormatter();
  const session = useAuthSession();
  const client = useQueryClient();
  const [notice, setNotice] = useState<'revoked' | 'revokedOthers' | 'error' | null>(null);
  const [confirming, setConfirming] = useState(false);

  const list = useInfiniteQuery({
    queryKey: KEY,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(session.api().GET('/me/sessions', { params: { query: { cursor: pageParam } } })),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });

  const revoke = useMutation({
    mutationFn: async (id: string | 'others') => {
      const call =
        id === 'others'
          ? session.api().DELETE('/me/sessions')
          : session.api().DELETE('/me/sessions/{id}', { params: { path: { id } } });
      const { error, response } = await call;
      // 404 on a single device: it was already gone, which is what the user wanted.
      if (!response.ok && !(id !== 'others' && response.status === 404)) {
        throw ApiError.fromResponse(response, error);
      }
      return id;
    },
    onSuccess: (id) => {
      setNotice(id === 'others' ? 'revokedOthers' : 'revoked');
      setConfirming(false);
      void client.invalidateQueries({ queryKey: KEY });
    },
    onError: () => {
      setNotice('error');
      setConfirming(false);
    },
  });

  const items: SessionSummary[] = list.data?.pages.flatMap((page) => page.items) ?? [];
  const others = items.filter((item) => !item.isCurrent).length;
  const when = (iso: string) =>
    format.dateTime(new Date(iso), { dateStyle: 'short', timeStyle: 'short' });

  return (
    <Section title={t('title')}>
      {list.isPending ? (
        <p role="status" className="text-sm text-ink-muted">
          {t('loading')}
        </p>
      ) : null}
      {list.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm font-medium">
            {t('loadError')}
          </p>
          <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
            {t('retry')}
          </Button>
        </div>
      ) : null}
      {list.data && items.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('empty')}</p>
      ) : null}
      <ul className="flex flex-col divide-y divide-line">
        {items.map((item) => {
          const device = item.deviceLabel ?? t('unknownDevice');
          return (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div className="flex flex-col gap-0.5 text-sm">
                <span className="font-medium">
                  {device}
                  {item.isCurrent ? (
                    <span className="ml-2 rounded-full bg-brand px-2 py-0.5 text-xs text-brand-ink">
                      {t('current')}
                    </span>
                  ) : null}
                </span>
                <span className="text-ink-muted">
                  {t('lastSeen', { time: when(item.lastSeenAt) })}
                </span>
                <span className="text-ink-muted">
                  {t('signedIn', { time: when(item.createdAt) })}
                </span>
              </div>
              {item.isCurrent ? null : (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={t('signOutLabel', { device })}
                  aria-disabled={revoke.isPending}
                  onClick={() => revoke.mutate(item.id)}
                >
                  {t('signOut')}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {list.hasNextPage ? (
        <Button
          variant="outline"
          size="sm"
          aria-disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
          className="self-start"
        >
          {t('loadMore')}
        </Button>
      ) : null}
      {others > 0 ? (
        <div className="flex flex-wrap gap-2">
          {confirming ? (
            <>
              <Button
                size="sm"
                aria-disabled={revoke.isPending}
                onClick={() => revoke.mutate('others')}
              >
                {t('confirmOthers')}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
                {t('cancel')}
              </Button>
            </>
          ) : (
            <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
              {t('signOutOthers')}
            </Button>
          )}
        </div>
      ) : null}
      {notice ? (
        <p role={notice === 'error' ? 'alert' : 'status'} className="text-sm font-medium">
          {notice === 'error' ? t('error') : t(notice)}
        </p>
      ) : null}
    </Section>
  );
}
