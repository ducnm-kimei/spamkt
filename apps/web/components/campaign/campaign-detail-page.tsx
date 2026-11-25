'use client';

import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { CAMPAIGN_ERROR_CODES } from '@spamkt/shared';
import { ForbiddenPage, NotFoundPage } from '@/components/app/status-page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import { can, useMe } from '@/lib/auth/use-me';
import { STATUS_TONE } from '@/lib/campaign/model';
import { useCampaign, useCampaignRealtime } from '@/lib/campaign/queries';
import { CampaignActions } from './campaign-actions';
import { CampaignOverview } from './campaign-overview';

export function CampaignDetailPage({ id }: Readonly<{ id: string }>) {
  const t = useTranslations('campaign');
  const me = useMe();
  const allowed =
    !!me.data && (can(me.data, 'campaign.create') || can(me.data, 'campaign.approve'));
  const campaign = useCampaign(id, allowed);
  useCampaignRealtime();
  if (me.isPending) return null;
  if (!allowed || !me.data) return <ForbiddenPage />;
  const error = campaign.error;
  if (error instanceof ApiError && error.status === 404) return <NotFoundPage />;
  if (error instanceof ApiError && error.code === CAMPAIGN_ERROR_CODES.CAMPAIGN_DISABLED)
    return <Notice tone="warning">{t('disabled')}</Notice>;
  if (campaign.isError) {
    return (
      <div className="flex flex-col items-start gap-3">
        <Notice tone="danger" live>
          {t('detail.loadError')}
        </Notice>
        <Button variant="outline" onClick={() => void campaign.refetch()}>
          {t('retry')}
        </Button>
      </div>
    );
  }
  if (!campaign.data) {
    return (
      <div role="status" aria-label={t('loading')}>
        <Skeleton className="h-40" />
      </div>
    );
  }
  const data = campaign.data;
  return (
    <div className="flex flex-col gap-4">
      <Button asChild variant="ghost" size="sm" className="self-start">
        <Link href="/campaign">← {t('detail.back')}</Link>
      </Button>
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold text-balance text-ink">{data.name}</h1>
        <Badge tone={STATUS_TONE[data.status]}>{t(`status.${data.status}`)}</Badge>
      </div>
      <CampaignActions campaign={data} me={me.data} showCancel />
      <CampaignOverview campaign={data} me={me.data} />
    </div>
  );
}
