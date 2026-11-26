'use client';

import { Flower2 } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import type { Me } from '@/lib/auth/use-me';
import {
  branchNameOf,
  countsOf,
  pauseNotice,
  STATUS_TONE,
  type Campaign,
} from '@/lib/campaign/model';
import { CampaignActions } from './campaign-actions';

export function CampaignCard({ campaign, me }: Readonly<{ campaign: Campaign; me: Me }>) {
  const t = useTranslations('campaign');
  const counts = countsOf(campaign);
  const branch = branchNameOf(me, campaign.branchId);
  const pause = pauseNotice(campaign);
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex size-11 items-center justify-center rounded-control bg-brand-soft text-brand">
            <Flower2 aria-hidden="true" className="size-6" />
          </div>
          <Badge tone={STATUS_TONE[campaign.status]}>{t(`status.${campaign.status}`)}</Badge>
        </div>
        <h2 className="text-lg font-semibold text-ink">{campaign.name}</h2>
        <p className="text-sm text-ink-muted">
          {t('card.kind')}
          {branch ? ` · ${branch}` : ''}
        </p>
        <p className="font-semibold text-ink">{t('card.expected', { count: counts.expected })}</p>
        <CampaignStats counts={counts} />
        {pause ? (
          <Notice tone="warning">
            {pause.key === 'error_rate'
              ? t('pauseReason.error_rate', { pct: pause.pct ?? 0 })
              : t(`pauseReason.${pause.key}`)}
          </Notice>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <CampaignActions campaign={campaign} me={me} showCancel={false} />
          <Button asChild variant="outline" size="sm">
            <Link href={`/campaign/${campaign.id}`}>{t('detail.view')}</Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function CampaignStats({ counts }: Readonly<{ counts: ReturnType<typeof countsOf> }>) {
  const t = useTranslations('campaign.stats');
  return (
    <dl className="grid grid-cols-4 gap-2 border-y border-line py-3">
      {(['sent', 'failed', 'skipped', 'waiting'] as const).map((key) => (
        <div key={key} className="flex flex-col-reverse">
          <dt className="text-xs text-ink-muted">{t(key)}</dt>
          <dd className="text-xl font-semibold text-ink">{counts[key]}</dd>
        </div>
      ))}
    </dl>
  );
}
