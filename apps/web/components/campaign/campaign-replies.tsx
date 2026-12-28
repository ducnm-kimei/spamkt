'use client';

import Link from 'next/link';
import { MessageSquareReply } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatCampaignTime, recipientName } from '@/lib/campaign/model';
import { useCampaignReplies } from '@/lib/campaign/queries';

const KINDS = ['photo', 'sticker', 'file', 'voice', 'video', 'link'] as const;

/** Who replied to the campaign, what they said first, and a link to that message in the thread. */
export function CampaignReplies({
  campaignId,
  stepCount = 1,
}: Readonly<{ campaignId: string; stepCount?: number }>) {
  const t = useTranslations('campaign');
  const list = useCampaignReplies(campaignId);
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];

  if (list.isPending)
    return (
      <div role="status" aria-label={t('loading')}>
        <Skeleton className="h-40" />
      </div>
    );
  if (list.isError && items.length === 0)
    return (
      <div className="flex flex-col items-start gap-3">
        <Notice tone="danger" live>
          {t('replies.loadError')}
        </Notice>
        <Button variant="outline" onClick={() => void list.refetch()}>
          {t('retry')}
        </Button>
      </div>
    );
  if (items.length === 0 && !list.hasNextPage)
    return (
      <EmptyState
        icon={MessageSquareReply}
        title={t('replies.empty')}
        description={t('replies.emptyHint')}
      />
    );

  const contentOf = (r: (typeof items)[number]) => {
    if (r.conversationId === null) return t('replies.hidden');
    if (r.messageId === null) return t('replies.unavailable');
    if (r.recalled) return t('replies.recalled');
    if (r.text) return r.text;
    const kind = KINDS.find((value) => value === r.contentKind);
    return t(`replies.kind.${kind ?? 'other'}`);
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-ink-muted">{t('replies.hint')}</p>
      <Table aria-label={t('replies.table')} stackOnPhone>
        <TableHeader>
          <TableRow>
            <TableHead>{t('recipients.customer')}</TableHead>
            <TableHead>{t('recipients.phone')}</TableHead>
            {stepCount >= 2 ? <TableHead>{t('recipients.step')}</TableHead> : null}
            <TableHead>{t('replies.content')}</TableHead>
            <TableHead>{t('replies.time')}</TableHead>
            <TableHead>
              <span className="sr-only">{t('recipients.openChat')}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((r) => {
            const name = recipientName(r);
            return (
              <TableRow key={r.id}>
                <TableCell label={t('recipients.customer')}>
                  {name.kind === 'name'
                    ? name.value
                    : t('recipients.anonymous', { shortId: name.shortId })}
                </TableCell>
                <TableCell label={t('recipients.phone')}>{r.phone ?? '—'}</TableCell>
                {stepCount >= 2 ? (
                  <TableCell label={t('recipients.step')}>{r.stepNo}</TableCell>
                ) : null}
                <TableCell label={t('replies.content')}>
                  <span className="line-clamp-3 max-w-md whitespace-pre-line break-words">
                    {contentOf(r)}
                  </span>
                </TableCell>
                <TableCell label={t('replies.time')}>{formatCampaignTime(r.repliedAt)}</TableCell>
                <TableCell>
                  {r.conversationId ? (
                    <Button asChild variant="outline" size="sm">
                      <Link
                        href={`/hop-chat/${r.conversationId}${r.messageId ? `?tin=${r.messageId}` : ''}`}
                      >
                        {t('recipients.openChat')}
                      </Link>
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {list.isError ? (
        <Notice tone="danger" live>
          {t('replies.loadError')}
        </Notice>
      ) : null}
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
    </div>
  );
}
