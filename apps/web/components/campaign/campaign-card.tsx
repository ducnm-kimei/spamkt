'use client';

import { Pause, Play } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import type { Me } from '@/lib/auth/use-me';
import {
  actionErrorKey,
  branchNameOf,
  canPause,
  canResume,
  countsOf,
  pauseNotice,
  STATUS_TONE,
  type Campaign,
} from '@/lib/campaign/model';
import { useCampaignAction } from '@/lib/campaign/queries';

export function CampaignCard({ campaign, me }: Readonly<{ campaign: Campaign; me: Me }>) {
  const t = useTranslations('campaign');
  const counts = countsOf(campaign);
  const branch = branchNameOf(me, campaign.branchId);
  const pause = pauseNotice(campaign);
  const pauseAction = useCampaignAction('pause');
  const resumeAction = useCampaignAction('resume');
  const showPause = canPause(campaign, me);
  const showResume = canResume(campaign, me);
  const run = (action: typeof pauseAction, other: typeof resumeAction) => {
    if (action.isPending || other.isPending) return;
    other.reset();
    action.mutate({ id: campaign.id, version: campaign.version });
  };
  const failure = pauseAction.error ?? resumeAction.error;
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
        {showPause || showResume ? (
          <div className="flex gap-2">
            {showPause ? (
              <Button
                variant="outline"
                size="sm"
                aria-disabled={pauseAction.isPending}
                onClick={() => run(pauseAction, resumeAction)}
              >
                <Pause aria-hidden="true" />
                {t('actions.pause')}
              </Button>
            ) : null}
            {showResume ? (
              <Button
                variant="outline"
                size="sm"
                aria-disabled={resumeAction.isPending}
                onClick={() => run(resumeAction, pauseAction)}
              >
                <Play aria-hidden="true" />
                {t('actions.resume')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {failure ? (
          <Notice tone="danger" live>
            {(() => {
              const key = actionErrorKey(failure);
              return key === 'disabled' ? t('disabled') : t(`actionError.${key}`);
            })()}
          </Notice>
        ) : null}
      </CardContent>
    </Card>
  );
}
