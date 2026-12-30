'use client';

import { Pause, Play } from 'lucide-react';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import type { Me } from '@/lib/auth/use-me';
import {
  actionErrorKey,
  canCancel,
  canPause,
  canResume,
  countsOf,
  type Campaign,
} from '@/lib/campaign/model';
import { useCampaignAction } from '@/lib/campaign/queries';

// Pause / resume (and, on the detail page, a confirmed cancel). Buttons only show or hide;
// the server answers 403/404/409.
export function CampaignActions({
  campaign,
  me,
  showCancel = false,
}: Readonly<{ campaign: Campaign; me: Me; showCancel?: boolean }>) {
  const t = useTranslations('campaign');
  const [confirming, setConfirming] = useState(false);
  const pauseAction = useCampaignAction('pause');
  const resumeAction = useCampaignAction('resume');
  const cancelAction = useCampaignAction('cancel');
  const showPause = canPause(campaign, me);
  const showResume = canResume(campaign, me);
  const showCancelButton = showCancel && canCancel(campaign, me);
  const run = (action: typeof pauseAction, other: typeof resumeAction) => {
    if (action.isPending || other.isPending) return;
    other.reset();
    action.mutate({ id: campaign.id, version: campaign.version });
  };
  const errorText = (error: unknown) => {
    const key = actionErrorKey(error);
    return key === 'disabled' ? t('disabled') : t(`actionError.${key}`);
  };
  const confirmCancel = () => {
    if (cancelAction.isPending) return;
    cancelAction.mutate(
      { id: campaign.id, version: campaign.version },
      { onSuccess: () => setConfirming(false) },
    );
  };
  const failure = pauseAction.error ?? resumeAction.error;
  return (
    <>
      {showPause || showResume || showCancelButton ? (
        <div className="flex flex-wrap gap-2">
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
          {showCancelButton ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                cancelAction.reset();
                setConfirming(true);
              }}
            >
              {t('actions.cancel')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {showResume &&
      campaign.kind === 'broadcast' &&
      countsOf(campaign).unknown + countsOf(campaign).failed > 0 ? (
        <p className="text-sm text-muted-foreground">{t('actions.resumeResends')}</p>
      ) : null}
      {failure ? (
        <Notice tone="danger" live>
          {errorText(failure)}
        </Notice>
      ) : null}
      {showCancelButton ? (
        <ConfirmDialog
          open={confirming}
          title={t('cancelDialog.title')}
          body={t('cancelDialog.body')}
          confirmLabel={t('cancelDialog.confirm')}
          cancelLabel={t('cancelDialog.keep')}
          pending={cancelAction.isPending}
          error={cancelAction.error ? errorText(cancelAction.error) : null}
          onConfirm={confirmCancel}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </>
  );
}
