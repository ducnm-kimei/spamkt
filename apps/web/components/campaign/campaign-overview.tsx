'use client';

import { Check } from 'lucide-react';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Card, CardContent } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import type { Me } from '@/lib/auth/use-me';
import {
  branchNameOf,
  countsOf,
  formatCampaignTime,
  guardrailItems,
  historyActor,
  historyReasonKey,
  pauseNotice,
  type Campaign,
} from '@/lib/campaign/model';
import { audienceOptionsOf, chosenAudienceOptions } from '@/lib/campaign/wizard';
import { useCampaignImageUrl } from '@/lib/campaign/image';
import { useCampaignHistory } from '@/lib/campaign/queries';
import { CampaignBubble } from './campaign-bubble';
import { CampaignStats } from './campaign-card';
import { CampaignFlow } from './campaign-flow';
import { CampaignReport } from './campaign-report';

export function CampaignOverview({ campaign, me }: Readonly<{ campaign: Campaign; me: Me }>) {
  const t = useTranslations('campaign');
  const guardId = useId();
  const history = useCampaignHistory(campaign.id);
  const image = useCampaignImageUrl(campaign.id, campaign.version, campaign.image != null);
  const counts = countsOf(campaign);
  const guardrails = guardrailItems(campaign.rulesSnapshot, campaign.audienceOptions);
  const alsoSend = chosenAudienceOptions(audienceOptionsOf(campaign));
  const pause = pauseNotice(campaign);
  const cards = (
    <div className="grid grid-cols-2 gap-4 phone:grid-cols-1">
      <div className="flex flex-col gap-4">
        <Card>
          <CardContent className="flex flex-col gap-2">
            <h2 className="text-base font-semibold text-ink">{t('detail.content')}</h2>
            <CampaignBubble
              text={campaign.template ?? null}
              imageUrl={image.url}
              className="rounded-bl-sm bg-brand-soft text-brand-deep"
            />
            {image.failed ? <Notice tone="warning">{t('image.unavailable')}</Notice> : null}
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex flex-col gap-2">
            <h2 id={guardId} className="text-base font-semibold text-ink">
              {t('detail.guardrails')}
            </h2>
            {alsoSend.length > 0 ? (
              <Notice tone="warning">
                {t('wizard.summary.alsoSend')}:{' '}
                {alsoSend.map((key) => t(`audienceOptions.${key}`)).join(' · ')}
              </Notice>
            ) : null}
            {guardrails.length === 0 ? (
              <p className="text-sm text-ink-muted">{t('guardrails.none')}</p>
            ) : (
              <ul aria-labelledby={guardId} className="flex flex-col gap-1 text-sm text-ink">
                {guardrails.map((item) => (
                  <li key={item.key} className="flex items-start gap-2">
                    <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
                    {t(`guardrails.${item.key}`, item.params)}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
      <div className="flex flex-col gap-4">
        <Card>
          <CardContent className="flex flex-col gap-2 text-sm">
            <p className="font-medium text-ink">{t('card.kind')}</p>
            <p>
              <span className="text-ink-muted">{t('detail.start')}: </span>
              {formatCampaignTime(campaign.startsAt)}
            </p>
            <p>
              <span className="text-ink-muted">{t('detail.branch')}: </span>
              {branchNameOf(me, campaign.branchId) ?? '—'}
            </p>
            <p className="font-semibold text-ink">
              {t('card.expected', { count: counts.expected })}
            </p>
            <CampaignStats counts={counts} />
            {campaign.listGrowing === true &&
            campaign.status !== 'completed' &&
            campaign.status !== 'cancelled' ? (
              <Notice tone="info">{t('detail.listGrowing')}</Notice>
            ) : null}
            {pause ? (
              <Notice tone="warning">
                {pause.key === 'error_rate'
                  ? t('pauseReason.error_rate', { pct: pause.pct ?? 0 })
                  : t(`pauseReason.${pause.key}`)}
              </Notice>
            ) : null}
            {campaign.status === 'rejected' && campaign.rejectionReason !== null ? (
              <p>
                <span className="text-ink-muted">{t('detail.rejection')}: </span>
                {campaign.rejectionReason}
              </p>
            ) : null}
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex flex-col gap-2">
            <h2 className="text-base font-semibold text-ink">{t('detail.history')}</h2>
            <ol className="flex flex-col gap-1 text-sm text-ink">
              {(history.data?.items ?? []).map((row) => {
                const reason = historyReasonKey(row.reasonCode);
                return (
                  <li key={`${row.createdAt}:${row.toStatus}`}>
                    {[
                      t(`actor.${historyActor(row.actorUserId, me.user.id)}`),
                      t(`status.${row.toStatus}`),
                      formatCampaignTime(row.createdAt),
                      ...(reason ? [t(`historyReason.${reason}`)] : []),
                    ].join(' · ')}
                  </li>
                );
              })}
            </ol>
          </CardContent>
        </Card>
      </div>
    </div>
  );
  return (
    <div className="flex flex-col gap-4">
      <CampaignFlow campaign={campaign} me={me} />
      <CampaignReport campaign={campaign} me={me} />
      {cards}
    </div>
  );
}
