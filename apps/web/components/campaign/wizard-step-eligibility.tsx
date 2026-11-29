'use client';

import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { CAMPAIGN_PREVIEW_REASONS, type CampaignEligibilityPreviewDto } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { eligibilityBody, type EligibilityBody } from '@/lib/campaign/continuous';
import { useCampaignErrorText } from '@/lib/campaign/errors';
import { useEligibilityPreview } from '@/lib/campaign/queries';
import type { WizardDraft } from '@/lib/campaign/wizard';

type OnResult = (key: string, dto: CampaignEligibilityPreviewDto) => void;
export function WizardStepEligibility({
  draft,
  onResult,
}: Readonly<{ draft: WizardDraft; onResult: OnResult }>) {
  const t = useTranslations('campaign.wizard.eligibility');
  const body = eligibilityBody(draft);
  if (body === null) {
    const trigger = draft.continuous?.triggerType;
    const event =
      trigger !== undefined && trigger !== 'reactivation' && trigger !== 'segment_entry';
    return (
      <div aria-live="polite">
        <Notice>{t(event ? 'eventNote' : 'needInput')}</Notice>
      </div>
    );
  }
  return <EligibilityRunner key={JSON.stringify(body)} body={body} onResult={onResult} />;
}

function EligibilityRunner({
  body,
  onResult,
}: Readonly<{ body: EligibilityBody; onResult: OnResult }>) {
  const t = useTranslations('campaign.wizard.eligibility');
  const tc = useTranslations('campaign');
  const customers = useTranslations('customers');
  const errorText = useCampaignErrorText();
  const preview = useEligibilityPreview();
  const [dto, setDto] = useState<CampaignEligibilityPreviewDto | null>(null);
  const requested = useRef<string | null>(null);
  const key = JSON.stringify(body);
  const run = () => {
    requested.current = key;
    preview.mutate(body, {
      onSuccess: (result) => {
        setDto(result);
        onResult(key, result);
      },
    });
  };
  const runAuto = useEffectEvent(() => {
    if (requested.current !== key) run();
  });
  useEffect(() => {
    runAuto();
  }, [key]);
  const exclusions = CAMPAIGN_PREVIEW_REASONS.flatMap((reason) => {
    const count = dto?.exclusions.find((row) => row.reason === reason)?.count ?? 0;
    return count > 0 ? [{ reason, count }] : [];
  });
  return (
    <div aria-live="polite" aria-busy={preview.isPending} className="flex flex-col gap-3">
      {preview.isError ? (
        <>
          <Notice tone="danger">{errorText(preview.error)}</Notice>
          <Button type="button" variant="outline" className="self-start" onClick={run}>
            {t('retry')}
          </Button>
        </>
      ) : preview.isPending || dto === null ? (
        <Skeleton className="h-16" />
      ) : (
        <>
          <p className="text-sm font-semibold text-ink">
            {t('summary', { total: dto.total, after: dto.afterExclusions })}
          </p>
          {exclusions.length > 0 ? (
            <ul className="flex flex-col gap-1 text-sm text-ink">
              {exclusions.map(({ reason, count }) => (
                <li key={reason}>
                  {tc(`skip.${reason}`)} {count}
                </li>
              ))}
            </ul>
          ) : null}
          {Array.isArray(dto.sample) && dto.sample.length > 0 ? (
            <p className="text-sm text-ink">
              {t('sample')}{' '}
              {dto.sample.map((customer) => customer.name ?? customers('unnamed')).join(' · ')}
            </p>
          ) : null}
          <p className="text-sm text-ink-muted">{t('dynamic')}</p>
        </>
      )}
    </div>
  );
}
