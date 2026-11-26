'use client';

import { Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'use-intl';
import { CAMPAIGN_ERROR_CODES, isEditableCampaignStatus } from '@spamkt/shared';
import { ForbiddenPage, NotFoundPage } from '@/components/app/status-page';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { CampaignWizard } from '@/components/campaign/campaign-wizard';
import { ApiError } from '@/lib/api/client';
import { can, useMe } from '@/lib/auth/use-me';
import { canEdit } from '@/lib/campaign/model';
import { useCampaign } from '@/lib/campaign/queries';

export default function Page() {
  return (
    <Suspense fallback={<Loading />}>
      <CampaignPage />
    </Suspense>
  );
}

function Loading() {
  const t = useTranslations('campaign');
  return (
    <div role="status" aria-label={t('loading')}>
      <Skeleton className="h-12" />
      <Skeleton className="mt-4 h-64" />
    </div>
  );
}

function CampaignPage() {
  const t = useTranslations('campaign');
  const id = useSearchParams().get('sua');
  const me = useMe();
  const allowed = !!me.data && can(me.data, 'campaign.create');
  const campaign = useCampaign(id ?? '', allowed && !!id);
  if (me.isPending) return null;
  if (!allowed || !me.data) return <ForbiddenPage />;
  if (!id) return <CampaignWizard me={me.data} />;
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
  if (!campaign.data) return <Loading />;
  const data = campaign.data;
  if (!isEditableCampaignStatus(data.status)) {
    return (
      <Notice tone="warning">
        {t('wizard.notEditable')}{' '}
        <Link href={`/campaign/${data.id}`} className="font-medium underline">
          {t('detail.view')}
        </Link>
      </Notice>
    );
  }
  if (!canEdit(data, me.data)) return <ForbiddenPage />;
  return <CampaignWizard me={me.data} initial={data} key={data.id} />;
}
