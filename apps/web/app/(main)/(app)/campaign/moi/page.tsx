'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'use-intl';
import { CAMPAIGN_ERROR_CODES, isEditableCampaignStatus } from '@spamkt/shared';
import { ForbiddenPage, NotFoundPage } from '@/components/app/status-page';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { CampaignPresetPicker } from '@/components/campaign/campaign-preset-picker';
import { CampaignWizard } from '@/components/campaign/campaign-wizard';
import { ApiError } from '@/lib/api/client';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { canEdit, type Campaign } from '@/lib/campaign/model';
import { draftFromPreset, type CampaignPresetKey } from '@/lib/campaign/presets';
import { useCampaign } from '@/lib/campaign/queries';
import { campaignBranches, emptyWizardDraft, type WizardDraft } from '@/lib/campaign/wizard';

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
  const id = useSearchParams().get('sua');
  const me = useMe();
  const allowed = !!me.data && can(me.data, 'campaign.create');
  if (me.isPending) return null;
  if (!allowed || !me.data) return <ForbiddenPage />;
  if (!id) return <NewCampaign me={me.data} />;
  return <EditCampaign key={id} id={id} me={me.data} />;
}

function NewCampaign({ me }: Readonly<{ me: Me }>) {
  const [start, setStart] = useState<WizardDraft | null>(null);
  if (start === null)
    return (
      <CampaignPresetPicker
        onPick={(key: CampaignPresetKey | 'custom') => {
          const branchId = campaignBranches(me)[0]?.id ?? '';
          setStart(
            key === 'custom'
              ? emptyWizardDraft(branchId)
              : draftFromPreset(key, branchId, Date.now()),
          );
        }}
      />
    );
  return <CampaignWizard me={me} start={start} />;
}

function EditCampaign({ id, me }: Readonly<{ id: string; me: Me }>) {
  const t = useTranslations('campaign');
  const campaign = useCampaign(id);
  const [snapshot, setSnapshot] = useState<Campaign | null>(null);
  // Wait for an initial reload, then keep the editor mounted through later refetches and saves.
  const data = snapshot ?? (campaign.isFetching ? null : campaign.data);
  if (!data) {
    if (campaign.isFetching) return <Loading />;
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
    return <Loading />;
  }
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
  if (!canEdit(data, me)) return <ForbiddenPage />;
  if (snapshot === null) setSnapshot(data);
  return <CampaignWizard me={me} initial={data} key={data.id} />;
}
