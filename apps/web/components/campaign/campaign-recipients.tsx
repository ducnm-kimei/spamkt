'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import { Users } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { CAMPAIGN_SKIP_REASONS, type CampaignRecipientViewStatus } from '@spamkt/shared';
import { Badge } from '@/components/ui/badge';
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
import {
  CAMPAIGN_RECIPIENT_VIEW_STATUSES,
  formatCampaignTime,
  RECIPIENT_REASON_CODES,
  RECIPIENT_STATUS_TONE,
  recipientName,
  recipientReasonKey,
} from '@/lib/campaign/model';
import { useCampaignRecipients } from '@/lib/campaign/queries';

type MessageKey = Parameters<ReturnType<typeof useTranslations<'campaign'>>>[0];

const SELECT_CLASS =
  'h-11 rounded-md border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

export function CampaignRecipients({
  campaignId,
  stepCount = 1,
}: Readonly<{ campaignId: string; stepCount?: number }>) {
  const t = useTranslations('campaign');
  const statusId = useId();
  const reasonId = useId();
  const stepId = useId();
  const [status, setStatus] = useState<CampaignRecipientViewStatus | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [step, setStep] = useState<number | null>(null);
  const list = useCampaignRecipients(campaignId, { status, reason, step });
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex items-center gap-2">
          <label htmlFor={statusId} className="text-sm text-ink-muted">
            {t('recipients.statusFilter')}
          </label>
          <select
            id={statusId}
            value={status ?? ''}
            onChange={(event) =>
              setStatus(
                CAMPAIGN_RECIPIENT_VIEW_STATUSES.find((value) => value === event.target.value) ??
                  null,
              )
            }
            className={SELECT_CLASS}
          >
            <option value="">{t('recipients.all')}</option>
            {CAMPAIGN_RECIPIENT_VIEW_STATUSES.map((value) => (
              <option key={value} value={value}>
                {t(`recipientStatus.${value}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor={reasonId} className="text-sm text-ink-muted">
            {t('recipients.reasonFilter')}
          </label>
          <select
            id={reasonId}
            value={reason ?? ''}
            onChange={(event) =>
              setReason(RECIPIENT_REASON_CODES.find((v) => v === event.target.value) ?? null)
            }
            className={SELECT_CLASS}
          >
            <option value="">{t('recipients.all')}</option>
            {RECIPIENT_REASON_CODES.map((code) => (
              <option key={code} value={code}>
                {t(reasonLabelKey(code) as MessageKey)}
              </option>
            ))}
          </select>
        </div>
        {stepCount >= 2 ? (
          <div className="flex items-center gap-2">
            <label htmlFor={stepId} className="text-sm text-ink-muted">
              {t('recipients.stepFilter')}
            </label>
            <select
              id={stepId}
              value={step ?? ''}
              className={SELECT_CLASS}
              onChange={(event) => setStep(event.target.value ? Number(event.target.value) : null)}
            >
              <option value="">{t('recipients.all')}</option>
              {Array.from({ length: stepCount }, (_, index) => index + 1).map((n) => (
                <option key={n} value={n}>
                  {t('recipients.stepOption', { n })}
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </div>

      {list.isPending ? (
        <div role="status" aria-label={t('loading')}>
          <Skeleton className="h-40" />
        </div>
      ) : list.isError ? (
        <div className="flex flex-col items-start gap-3">
          <Notice tone="danger" live>
            {t('recipients.loadError')}
          </Notice>
          <Button variant="outline" onClick={() => void list.refetch()}>
            {t('retry')}
          </Button>
        </div>
      ) : items.length === 0 && !list.hasNextPage ? (
        <EmptyState
          icon={Users}
          title={t('recipients.empty')}
          description={t('recipients.emptyHint')}
        />
      ) : (
        <>
          <Table aria-label={t('recipients.table')} stackOnPhone>
            <TableHeader>
              <TableRow>
                <TableHead>{t('recipients.customer')}</TableHead>
                <TableHead>{t('recipients.phone')}</TableHead>
                {stepCount >= 2 ? <TableHead>{t('recipients.step')}</TableHead> : null}
                <TableHead>{t('recipients.status')}</TableHead>
                <TableHead>{t('recipients.reason')}</TableHead>
                <TableHead>{t('recipients.time')}</TableHead>
                <TableHead>
                  <span className="sr-only">{t('recipients.openChat')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((r) => {
                const name = recipientName(r);
                const reasonKey = recipientReasonKey(r);
                return (
                  <TableRow key={r.id}>
                    <TableCell label={t('recipients.customer')}>
                      {name.kind === 'name'
                        ? name.value
                        : t('recipients.anonymous', { shortId: name.shortId })}
                    </TableCell>
                    <TableCell label={t('recipients.phone')}>{r.phone ?? '—'}</TableCell>
                    {stepCount >= 2 ? (
                      <TableCell label={t('recipients.step')}>{r.stepNo ?? '—'}</TableCell>
                    ) : null}
                    <TableCell label={t('recipients.status')}>
                      <Badge tone={RECIPIENT_STATUS_TONE[r.status]}>
                        {t(`recipientStatus.${r.status}`)}
                      </Badge>
                    </TableCell>
                    <TableCell label={t('recipients.reason')}>
                      {reasonKey ? t(reasonKey as MessageKey) : '—'}
                    </TableCell>
                    <TableCell label={t('recipients.time')}>
                      {formatCampaignTime(r.decidedAt ?? r.queuedAt)}
                    </TableCell>
                    <TableCell>
                      {r.conversationId ? (
                        <Button asChild variant="outline" size="sm">
                          <Link href={`/hop-chat/${r.conversationId}`}>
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

// Filter option label: a skip reason or a send error code.
function reasonLabelKey(code: string): string {
  return (CAMPAIGN_SKIP_REASONS as readonly string[]).includes(code)
    ? `skip.${code}`
    : `error.${code}`;
}
