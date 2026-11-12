'use client';
// S3-19e (US-PUSH-01, -02; brainstorm §3.5; invariants 7, 10): the body of the push onboarding
// screens [1]-[6] of wireframes/push-onboarding.md, by platform. Reused by Settings → Thông báo
// (S3-19f). It calls no API and no browser object: the tap is handed to `onEnable` straight from
// onClick (the permission prompt must stay in the tap), and `onRecheck` only rereads the state.
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import type { OnboardingScreen } from '@/lib/push-support';

export type PushGuideStatus = 'failed' | 'not_configured';

export interface PushGuideProps {
  screen: OnboardingScreen;
  pending: boolean;
  /** Shown after a failed or impossible enable; never the cause (no push service detail). */
  status?: PushGuideStatus;
  onEnable: () => void;
  onRecheck: () => void;
}

const CAN_ENABLE: readonly OnboardingScreen[] = ['android', 'ios_installed', 'desktop'];

export function PushGuide({
  screen,
  pending,
  status,
  onEnable,
  onRecheck,
}: Readonly<PushGuideProps>) {
  const t = useTranslations('push.onboarding');
  const canEnable = CAN_ENABLE.includes(screen) && status !== 'not_configured';

  let extra: ReactNode = null;
  if (screen === 'ios_install') {
    extra = (
      <>
        <ol className="list-decimal space-y-1 pl-5 text-sm">
          <li>{t('steps.share')}</li>
          <li>{t('steps.add')}</li>
          <li>{t('steps.open')}</li>
        </ol>
        <Notice tone="warning">{t('batteryWarning')}</Notice>
      </>
    );
  } else if (screen === 'ios_installed') {
    extra = <Notice tone="warning">{t('batteryWarningShort')}</Notice>;
  } else if (screen === 'denied') {
    extra = (
      <div className="space-y-1 text-sm">
        <p>
          <strong>{t('deniedHow.androidLabel')}</strong> {t('deniedHow.android')}
        </p>
        <p>
          <strong>{t('deniedHow.iphoneLabel')}</strong> {t('deniedHow.iphone')}
        </p>
        <p>
          <strong>{t('deniedHow.desktopLabel')}</strong> {t('deniedHow.desktop')}
        </p>
      </div>
    );
  } else if (screen === 'insecure') {
    extra = <Notice tone="warning">{t('insecureReason')}</Notice>;
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-ink-muted">{t(`body.${screen}`)}</p>
      {extra}
      {status ? (
        <Notice tone="danger" live>
          {status === 'failed' ? t('failed') : t('notConfigured')}
        </Notice>
      ) : null}
      {canEnable ? (
        <Button onClick={onEnable} disabled={pending} className="self-start">
          {pending ? t('enabling') : status === 'failed' ? t('retry') : t('enable')}
        </Button>
      ) : null}
      {screen === 'denied' ? (
        <Button variant="outline" onClick={onRecheck} className="self-start">
          {t('recheck')}
        </Button>
      ) : null}
    </div>
  );
}
