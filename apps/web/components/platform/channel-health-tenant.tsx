'use client';
// Zalo session health of one tenant's accounts (US-ADM-07; wireframe admin-channel-health.md notes
// 7, 8). An account is shown by the last 4 characters of its id only (the copy button writes the
// full id, for the gateway logs): no branch, Zalo name or id, phone or session. No action button:
// Super Admin never connects, rescans or removes an account, the fixed notice says so.
import { useInfiniteQuery } from '@tanstack/react-query';
import { Activity } from 'lucide-react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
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
import { sessionStateKey, stateGlyph, statusReasonKey } from '@/lib/channel/labels';
import { useWhen } from '@/components/platform/channel-health-overview';

type Account = components['schemas']['PlatformChannelHealthAccountDto'];
const LINK =
  'inline-flex min-h-11 items-center self-start text-sm text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand';

export function ChannelHealthTenant({ id }: Readonly<{ id: string }>) {
  const t = useTranslations('platform.channelHealth.detail');
  const h = useTranslations('platform.channelHealth');
  const c = useTranslations('channel');
  const p = useTranslations('platform');
  const format = useFormatter();
  const session = useAuthSession();
  const { toast } = useToast();
  const health = useInfiniteQuery({
    queryKey: ['platform', 'channel-health', 'tenant', id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        session.api().GET('/platform/channel-health/tenants/{id}', {
          params: { path: { id }, query: { cursor: pageParam } },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const first = health.data?.pages[0];
  const items = health.data?.pages.flatMap((page) => page.items) ?? [];
  const when = useWhen(first?.asOf);

  const back = (
    <Link href="/quan-tri/kenh-zalo" className={LINK}>
      ← {p('nav.channels')}
    </Link>
  );
  if (health.error instanceof ApiError && health.error.status === 404) {
    return (
      <div className="flex flex-col items-start gap-3">
        {back}
        <p role="alert" className="font-medium">
          {p('tenants.detail.notFound')}
        </p>
      </div>
    );
  }

  const code = (a: Account) => `…${a.channelAccountId.slice(-4)}`;
  const copy = async (a: Account) => {
    try {
      await navigator.clipboard.writeText(a.channelAccountId);
      toast({ title: t('copied') });
    } catch {
      toast({ title: t('copyFailed'), kind: 'error' });
    }
  };
  const unconfirmed = (a: Account) => a.sessionState === 'connected' && a.unconfirmed;
  const reason = (a: Account) =>
    a.statusReason === null && a.closeCode === null
      ? c('reason.none')
      : a.closeCode === null
        ? c(statusReasonKey(a.statusReason))
        : t('reasonWithCode', {
            reason: c(statusReasonKey(a.statusReason)),
            code: String(a.closeCode),
          });

  const columns = {
    code: t('code'),
    state: c('board.state'),
    reason: c('board.reason'),
    lastEvent: c('board.lastEvent'),
    lastProbe: c('board.lastProbe'),
    drops: c('board.drops'),
    changedAt: c('board.changedAt'),
  };

  return (
    <div className="flex flex-col gap-6">
      {back}
      {first ? (
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-3xl font-semibold text-balance phone:text-2xl">
              {t('heading', { name: first.tenant.name, slug: first.tenant.slug })}
            </h1>
            <Badge tone={first.tenant.status === 'active' ? 'success' : 'neutral'}>
              {first.tenant.status === 'suspended' ? <span aria-hidden="true">⊘ </span> : null}
              {p(`tenants.status.${first.tenant.status}`)}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm text-ink-muted">
              {h('updated', {
                time: format.dateTime(new Date(first.asOf), {
                  dateStyle: 'short',
                  timeStyle: 'short',
                }),
              })}
            </span>
            <Button
              variant="secondary"
              aria-disabled={health.isFetching}
              onClick={() => void health.refetch()}
            >
              {h('refresh')}
            </Button>
            <Link
              href={`/quan-tri/tenant/${first.tenant.id}`}
              className={buttonVariants({ variant: 'secondary' })}
            >
              {t('openTenant')}
            </Link>
          </div>
        </header>
      ) : null}
      {first ? <p className="text-sm text-ink-muted">{t('gateNote')}</p> : null}
      {health.isPending ? (
        <p role="status" className="text-ink-muted">
          {c('loading')}
        </p>
      ) : null}
      {health.isError ? (
        <div className="flex flex-col items-start gap-2">
          <Notice tone="danger" live>
            {c('loadError')}
          </Notice>
          <Button variant="secondary" onClick={() => void health.refetch()}>
            {c('retry')}
          </Button>
        </div>
      ) : null}
      {first ? (
        <Card>
          <CardContent className="flex flex-col gap-4">
            {items.length === 0 ? (
              <EmptyState
                as="h2"
                icon={Activity}
                title={p('emptyTitle')}
                description={t('empty')}
              />
            ) : (
              <Table aria-label={t('aria')} stackOnPhone>
                <TableHeader>
                  <TableRow>
                    <TableHead>{columns.code}</TableHead>
                    <TableHead>{columns.state}</TableHead>
                    <TableHead>{columns.reason}</TableHead>
                    <TableHead>{columns.lastEvent}</TableHead>
                    <TableHead>{columns.lastProbe}</TableHead>
                    <TableHead>{columns.drops}</TableHead>
                    <TableHead>{columns.changedAt}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((a) => (
                    <TableRow key={a.channelAccountId}>
                      <TableCell label={columns.code} className="whitespace-nowrap">
                        <span>
                          <code>{code(a)}</code>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="ml-1"
                            aria-label={t('copy', { code: code(a) })}
                            onClick={() => void copy(a)}
                          >
                            <span aria-hidden="true">⧉</span>
                          </Button>
                        </span>
                      </TableCell>
                      <TableCell label={columns.state} className="whitespace-nowrap">
                        <span>
                          <span aria-hidden="true">
                            {stateGlyph(a.sessionState, unconfirmed(a))}
                          </span>{' '}
                          <span>
                            {unconfirmed(a)
                              ? c('state.unconfirmed')
                              : c(sessionStateKey(a.sessionState))}
                          </span>
                        </span>
                      </TableCell>
                      <TableCell label={columns.reason}>{reason(a)}</TableCell>
                      <TableCell label={columns.lastEvent} className="whitespace-nowrap">
                        {when(a.lastEventAt)}
                      </TableCell>
                      <TableCell label={columns.lastProbe} className="whitespace-nowrap">
                        <span>
                          {unconfirmed(a) ? (
                            <>
                              <span role="img" aria-label={c('board.probeStale')}>
                                ⚠
                              </span>{' '}
                            </>
                          ) : null}
                          {when(a.lastProbeAt)}
                        </span>
                      </TableCell>
                      <TableCell label={columns.drops} className="tabular-nums">
                        {format.number(a.drops24h)}
                      </TableCell>
                      <TableCell label={columns.changedAt} className="whitespace-nowrap">
                        {when(a.statusChangedAt)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            {health.hasNextPage ? (
              <Button
                variant="secondary"
                className="self-start"
                aria-disabled={health.isFetchingNextPage}
                onClick={() => void health.fetchNextPage()}
              >
                {p('tenants.list.loadMore')}
              </Button>
            ) : null}
          </CardContent>
        </Card>
      ) : null}
      <Notice>{t('notice')}</Notice>
    </div>
  );
}
