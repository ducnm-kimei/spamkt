'use client';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { campaignSettingsErrorKey, useCampaignSettings } from '@/lib/campaign/settings';
import { AccountLimitsCard } from './account-limits-card';
import { CampaignSettingsForm } from './campaign-settings-form';

export function CampaignSettingsPage() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'tenant.settings')) return <ForbiddenPage />;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/campaign">
      <CampaignSettings me={me.data} />
    </SettingsFrame>
  );
}

function CampaignSettings({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('settings.campaign');
  const query = useCampaignSettings(can(me, 'tenant.settings'));
  const data = query.data;
  const key = query.isError ? campaignSettingsErrorKey(query.error) : null;
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle as="h2">{t('title')}</CardTitle>
          <p className="text-sm text-ink-muted">{t('description')}</p>
        </CardHeader>
      </Card>
      {query.isPending ? (
        <Skeleton role="status" aria-label={t('loading')} className="h-40" />
      ) : null}
      {key === 'disabled' ? <Notice>{t('errors.disabled')}</Notice> : null}
      {query.isError && key !== 'disabled' ? (
        <Notice tone="danger" live>
          <p>{t(`errors.${key === 'forbidden' ? 'forbidden' : 'generic'}`)}</p>
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
            {t('retry')}
          </Button>
        </Notice>
      ) : null}
      {data ? (
        <>
          <CampaignSettingsForm
            key={JSON.stringify([
              data.sendWindowStart,
              data.sendWindowEnd,
              data.maxPerCustomer7d,
              data.autoPauseErrorPct,
            ])}
            data={data}
          />
          <AccountLimitsCard limit={data.unfriendedLimit} />
        </>
      ) : null}
    </div>
  );
}
