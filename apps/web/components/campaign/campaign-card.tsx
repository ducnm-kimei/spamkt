'use client';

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
        <div>
          <Badge tone={STATUS_TONE[campaign.status]}>{t(`status.${campaign.status}`)}</Badge>
        </div>
        <h2 className="text-lg font-semibold text-ink">{campaign.name}</h2>
        <p className="text-sm text-ink-muted">
          {t('card.kind')}
          {branch ? ` · ${branch}` : ''}
        </p>
        <p className="font-semibold text-ink">{t('card.expected', { count: counts.expected })}</p>
        <p className="text-sm text-ink-muted">
          {[
            t('card.sent', { count: counts.sent }),
            t('card.failed', { count: counts.failed }),
            t('card.skipped', { count: counts.skipped }),
            t('card.waiting', { count: counts.waiting }),
          ].join(' · ')}
        </p>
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
