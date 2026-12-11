'use client';
// Cài đặt → Kênh Zalo (S2-16; US-CH-01, -04, -05, -06; wireframe channel-accounts.md). Everyone
// with channel.view sees the health board of the accounts the API scopes to them; a holder of
// channel.connect (the owner, or a Quản lý for their branches since S15-03c; display only: the API
// checks it and its scope) also gets the branch list, matched by each account's branch list, and
// the actions.
// Without channel.view: the 403 page and no channel request at all.
import { Link2 } from 'lucide-react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { channelCardsOf } from '@/lib/channel/cards';
import { useChannelHealth, useChannelRealtime, useOwnerChannelData } from '@/lib/channel/queries';
import { branchRowsOf, useOwnerActions } from './branch-accounts';
import { ChannelCards } from './channel-cards';

export function ChannelPage() {
  const me = useMe();
  if (!me.data) return null;
  if (!can(me.data, 'channel.view')) return <ForbiddenPage />;
  return <ChannelScreen me={me.data} owner={can(me.data, 'channel.connect')} />;
}

function ChannelScreen({ me, owner }: Readonly<{ me: Me; owner: boolean }>) {
  const t = useTranslations('channel');
  const format = useFormatter();
  useChannelRealtime();
  const health = useChannelHealth();
  const { branches, accounts, links } = useOwnerChannelData(owner);
  const actions = useOwnerActions(accounts.data ?? [], links.data ?? []);
  const rows =
    branches.data && accounts.data && links.data
      ? branchRowsOf(branches.data, accounts.data, links.data)
      : null;
  const retry = () => {
    if (branches.isError) void branches.refetch();
    if (accounts.isError) void accounts.refetch();
    if (links.isError) void links.refetch();
  };

  const ownerFailed = owner && (branches.isError || accounts.isError || links.isError);
  const loading = health.isPending || (owner && rows === null && !ownerFailed);
  const items = health.data?.items ?? [];
  const cards = owner
    ? rows
      ? channelCardsOf({ owner: true, rows, health: items })
      : null
    : health.data && items.length > 0
      ? channelCardsOf({ owner: false, health: items })
      : null;
  const updated = health.data ? new Date(health.data.asOf) : null;

  return (
    <SettingsFrame me={me} current="/cai-dat/kenh-zalo">
      <Notice>
        <p>{t('ownerOnly')}</p>
        {owner ? <p>{t('strangerNotice')}</p> : null}
        <p>
          {t('notice')}{' '}
          <Link
            href="/cai-dat/kenh-zalo/huong-dan"
            aria-label={t('noticeMoreLabel')}
            className="inline-flex min-h-11 items-center text-brand underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
          >
            {t('noticeMore')}
          </Link>
        </p>
      </Notice>
      {updated ? (
        <p className="text-sm text-ink-muted">
          {t('board.updated', {
            time: Number.isNaN(updated.getTime())
              ? t('none')
              : format.dateTime(updated, { timeStyle: 'short' }),
          })}
        </p>
      ) : null}
      {loading ? (
        <div role="status" className="flex flex-col gap-3">
          <span className="text-sm text-ink-muted">{t('loading')}</span>
          <div className="grid gap-4 min-[761px]:grid-cols-2 min-[1101px]:grid-cols-3">
            {[0, 1, 2].map((key) => (
              <Skeleton key={key} className="h-64" />
            ))}
          </div>
        </div>
      ) : null}
      {health.isError ? (
        <Notice tone="danger" live>
          <p>{t('loadError')}</p>
          <Button variant="outline" onClick={() => void health.refetch()}>
            {t('retry')}
          </Button>
        </Notice>
      ) : null}
      {ownerFailed ? (
        <Notice tone="danger" live>
          <p>{t('loadError')}</p>
          <Button variant="outline" onClick={retry}>
            {t('retry')}
          </Button>
        </Notice>
      ) : null}
      {!owner && health.data && items.length === 0 ? (
        <EmptyState
          as="h3"
          icon={Link2}
          title={t('cards.emptyTitle')}
          description={t('board.empty')}
        />
      ) : null}
      {cards ? (
        <ChannelCards
          cards={cards}
          asOf={health.data?.asOf ?? null}
          healthFailed={health.isError}
          renderActions={owner ? actions.renderActions : undefined}
        />
      ) : null}
      {owner ? actions.dialog : null}
    </SettingsFrame>
  );
}
