'use client';
// Zalo session health of one tenant's accounts (US-ADM-07; wireframe admin-channel-health.md notes
// 7, 8). An account is shown by the last 4 characters of its id only (the copy button writes the
// full id, for the gateway logs): no branch, Zalo name or id, phone or session. No action button:
// Super Admin never connects, rescans or removes an account, the fixed notice says so.
import { useInfiniteQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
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
  'text-sm text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand';

export function ChannelHealthTenant({ id }: Readonly<{ id: string }>) {
  const t = useTranslations('platform.channelHealth.detail');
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

  return (
    <div className="flex flex-col gap-4">
      {back}
      {first ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-bold text-balance">
            {t('heading', { name: first.tenant.name, slug: first.tenant.slug })}
            <span className="ml-3 text-base font-normal text-ink-muted">
              {first.tenant.status === 'suspended' ? <span aria-hidden="true">⊘ </span> : null}
              {p(`tenants.status.${first.tenant.status}`)}
            </span>
          </h1>
          <Link href={`/quan-tri/tenant/${first.tenant.id}`} className={LINK}>
            {t('openTenant')}
          </Link>
        </div>
      ) : null}
      {health.isPending ? (
        <p role="status" className="text-ink-muted">
          {c('loading')}
        </p>
      ) : null}
      {health.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="font-medium">
            {c('loadError')}
          </p>
          <Button variant="outline" onClick={() => void health.refetch()}>
            {c('retry')}
          </Button>
        </div>
      ) : null}
      {first && items.length === 0 ? <p className="text-ink-muted">{t('empty')}</p> : null}
      {items.length > 0 ? (
        <Table aria-label={t('aria')}>
          <TableHeader>
            <TableRow>
              <TableHead>{t('code')}</TableHead>
              <TableHead>{c('board.state')}</TableHead>
              <TableHead>{c('board.reason')}</TableHead>
              <TableHead>{c('board.lastEvent')}</TableHead>
              <TableHead>{c('board.lastProbe')}</TableHead>
              <TableHead>{c('board.drops')}</TableHead>
              <TableHead>{c('board.changedAt')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((a) => (
              <TableRow key={a.channelAccountId}>
                <TableCell className="whitespace-nowrap">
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
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  <span aria-hidden="true">{stateGlyph(a.sessionState, unconfirmed(a))}</span>{' '}
                  <span>
                    {unconfirmed(a) ? c('state.unconfirmed') : c(sessionStateKey(a.sessionState))}
                  </span>
                </TableCell>
                <TableCell>{reason(a)}</TableCell>
                <TableCell className="whitespace-nowrap">{when(a.lastEventAt)}</TableCell>
                <TableCell className="whitespace-nowrap">
                  {unconfirmed(a) ? (
                    <>
                      <span role="img" aria-label={c('board.probeStale')}>
                        ⚠
                      </span>{' '}
                    </>
                  ) : null}
                  {when(a.lastProbeAt)}
                </TableCell>
                <TableCell className="tabular-nums">{format.number(a.drops24h)}</TableCell>
                <TableCell className="whitespace-nowrap">{when(a.statusChangedAt)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
      {health.hasNextPage ? (
        <Button
          variant="outline"
          className="self-start"
          aria-disabled={health.isFetchingNextPage}
          onClick={() => void health.fetchNextPage()}
        >
          {p('tenants.list.loadMore')}
        </Button>
      ) : null}
      <p className="text-sm text-ink-muted">{t('notice')}</p>
    </div>
  );
}
