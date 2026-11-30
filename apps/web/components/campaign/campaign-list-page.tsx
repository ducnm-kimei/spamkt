'use client';

import { Megaphone } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useId, useRef } from 'react';
import { useTranslations } from 'use-intl';
import { CAMPAIGN_ERROR_CODES, CAMPAIGN_STATUSES } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
import { Skeleton } from '@/components/ui/skeleton';
import { tabClassName } from '@/components/ui/tabs';
import { ApiError } from '@/lib/api/client';
import { can, type Me } from '@/lib/auth/use-me';
import {
  KIND_TABS,
  kindTabEnabled,
  parseKind,
  parseStatus,
  TAB_KIND,
  type KindTab,
} from '@/lib/campaign/model';
import { useCampaignList, useCampaignRealtime } from '@/lib/campaign/queries';
import { cn } from '@/lib/utils';
import { CampaignCard } from './campaign-card';

const KIND_LABEL: Record<KindTab, 'all' | 'broadcast' | 'event' | 'drip' | 'reactivation'> = {
  'tat-ca': 'all',
  broadcast: 'broadcast',
  'su-kien': 'event',
  drip: 'drip',
  'tai-kich-hoat': 'reactivation',
};

export function CampaignListPage({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('campaign');
  const router = useRouter();
  const search = useSearchParams();
  const selectId = useId();
  const kind = parseKind(search.get('loai'));
  const status = parseStatus(search.get('trang-thai'));
  const list = useCampaignList(status);
  useCampaignRealtime();

  const go = (next: { kind?: KindTab; status?: string | null }) => {
    const params = new URLSearchParams();
    const k = next.kind ?? kind;
    const s = next.status === undefined ? status : next.status;
    if (k !== 'tat-ca') params.set('loai', k);
    if (s) params.set('trang-thai', s);
    router.replace(`/campaign${params.size ? `?${params.toString()}` : ''}`, { scroll: false });
  };

  const items = (list.data?.pages.flatMap((page) => page.items) ?? []).filter(
    (campaign) => kind === 'tat-ca' || campaign.kind === TAB_KIND[kind],
  );
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = list;
  const autoFetchedPage = useRef<string | null>(null);
  const pageKey = JSON.stringify([kind, status, list.data?.pages.at(-1)?.nextCursor]);
  useEffect(() => {
    if (
      items.length !== 0 ||
      !hasNextPage ||
      isFetchingNextPage ||
      autoFetchedPage.current === pageKey
    )
      return;
    autoFetchedPage.current = pageKey;
    void fetchNextPage();
  }, [items.length, hasNextPage, isFetchingNextPage, pageKey, fetchNextPage]);
  const disabled =
    list.error instanceof ApiError && list.error.code === CAMPAIGN_ERROR_CODES.CAMPAIGN_DISABLED;

  return (
    <div className="flex flex-col gap-6">
      <PageHeading
        eyebrow={t('eyebrow')}
        title={t('title')}
        description={t('subtitle')}
        actions={
          can(me, 'campaign.create') ? (
            <>
              <Button asChild>
                <Link href="/campaign/moi">+ {t('wizard.open')}</Link>
              </Button>
              <Button asChild variant="outline">
                <Link href="/campaign/segment">{t('segment.link')}</Link>
              </Button>
            </>
          ) : null
        }
      />
      <Notice>{t('notice')}</Notice>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div
          role="tablist"
          aria-label={t('kinds.label')}
          className="flex flex-wrap gap-1 border-b border-line"
        >
          {KIND_TABS.map((tab) => {
            const enabled = kindTabEnabled(tab);
            const label = t(`kinds.${KIND_LABEL[tab]}`);
            return enabled ? (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={tab === kind}
                className={tabClassName(tab === kind)}
                onClick={() => go({ kind: tab })}
              >
                {label}
              </button>
            ) : (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={false}
                aria-disabled="true"
                tabIndex={-1}
                className={cn(tabClassName(false), 'opacity-60')}
              >
                {`${label} · ${t('kinds.soon')}`}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor={selectId} className="text-sm text-ink-muted">
            {t('statusFilter.label')}
          </label>
          <select
            id={selectId}
            value={status ?? ''}
            onChange={(event) => go({ status: event.target.value || null })}
            className="h-11 rounded-md border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm"
          >
            <option value="">{t('statusFilter.all')}</option>
            {CAMPAIGN_STATUSES.map((value) => (
              <option key={value} value={value}>
                {t(`status.${value}`)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {list.isPending ? (
        <div
          role="status"
          aria-label={t('loading')}
          className="grid grid-cols-2 gap-4 phone:grid-cols-1"
        >
          <Skeleton className="h-40" />
          <Skeleton className="h-40" />
        </div>
      ) : disabled ? (
        <Notice tone="warning">{t('disabled')}</Notice>
      ) : list.isError ? (
        <div className="flex flex-col items-start gap-3">
          <Notice tone="danger" live>
            {t('loadError')}
          </Notice>
          <Button variant="outline" onClick={() => void list.refetch()}>
            {t('retry')}
          </Button>
        </div>
      ) : items.length === 0 && !list.hasNextPage ? (
        <EmptyState
          icon={Megaphone}
          title={t('empty.title')}
          description={t('empty.body')}
          actions={
            can(me, 'campaign.create') ? (
              <Button asChild>
                <Link href="/campaign/moi">{t('wizard.openFirst')}</Link>
              </Button>
            ) : null
          }
        />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 phone:grid-cols-1">
            {items.map((campaign) => (
              <CampaignCard key={campaign.id} campaign={campaign} me={me} />
            ))}
          </div>
          {list.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="outline"
                aria-disabled={list.isFetchingNextPage}
                onClick={() => {
                  if (!list.isFetchingNextPage) void list.fetchNextPage();
                }}
              >
                {t('loadMore')}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
