'use client';
// S3-19e (US-PUSH-01; brainstorm §3.5; invariants 7, 10): the "Bật thông báo" dialog shown once
// after sign-in on a device without a push subscription for this session. It never asks for
// permission by itself: only the tap on "Bật thông báo" does, and that tap reaches
// the permission request synchronously (useBrowserPush.enable). "Để sau" is remembered per
// device in localStorage (the word 'later' only). Nothing about the push (endpoint, keys, error
// body) is shown or stored; the API checks every call again.
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { useToast } from '@/components/ui/toast';
import { useAuthStatus } from '@/lib/auth/auth-provider';
import { readDismissed, shouldAutoShow, writeDismissed } from '@/lib/push/onboarding';
import { useBrowserPush, usePushDevices } from '@/lib/push/queries';
import type { OnboardingScreen } from '@/lib/push-support';
import { PushGuide, type PushGuideStatus } from './push-guide';

/** The storage of this browser, or undefined where it is blocked. Read in effects and taps only. */
function browserStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

const NO_ENABLE: readonly OnboardingScreen[] = ['unsupported', 'insecure'];

export function PushOnboarding() {
  const t = useTranslations('push.onboarding');
  const { toast } = useToast();
  const pathname = usePathname();
  const status = useAuthStatus();
  const devices = usePushDevices();
  const push = useBrowserPush();
  // undefined until the flag was read: nothing shows before that.
  const [dismissed, setDismissed] = useState<boolean | undefined>(undefined);
  const [closed, setClosed] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [problem, setProblem] = useState<PushGuideStatus | undefined>(undefined);

  useEffect(() => {
    setDismissed(readDismissed(browserStorage()));
  }, []);

  const vapidPublicKey = devices.data?.vapidPublicKey ?? null;
  const screen: OnboardingScreen | null = blocked ? 'denied' : push.state.screen;
  const open =
    screen !== null &&
    !closed &&
    shouldAutoShow({
      authenticated: status === 'authenticated',
      devicesLoaded: devices.data !== undefined,
      vapidPublicKey,
      hasCurrentDevice: devices.data?.items.some((device) => device.current) ?? false,
      dismissed: dismissed ?? true,
      pathname,
    });
  if (!open || screen === null) return null;

  const dismiss = () => {
    writeDismissed(browserStorage());
    setDismissed(true);
  };

  const enable = () => {
    if (!vapidPublicKey) return;
    setProblem(undefined);
    // Straight from the tap: the prompt is requested before anything is awaited.
    push.enable(vapidPublicKey).then(
      (result) => {
        switch (result?.outcome) {
          case undefined:
          case 'permission_dismissed':
            return;
          case 'enabled':
            setClosed(true);
            toast({ title: t('enabled') });
            return;
          case 'permission_denied':
            setBlocked(true);
            return;
          case 'not_configured':
            setProblem('not_configured');
            return;
          default:
            setProblem('failed');
        }
      },
      () => setProblem('failed'),
    );
  };

  const recheck = () => {
    setBlocked(false);
    setProblem(undefined);
    push.recheck();
  };

  const canEnable = !NO_ENABLE.includes(screen);
  return (
    <Dialog
      open
      onOpenChange={dismiss}
      title={t(`title.${screen}`)}
      footer={
        <>
          {screen === 'ios_install' ? <Button onClick={dismiss}>{t('understood')}</Button> : null}
          <Button variant="outline" onClick={dismiss}>
            {canEnable ? t('later') : t('close')}
          </Button>
        </>
      }
    >
      <PushGuide
        screen={screen}
        pending={push.state.pending === 'enable'}
        status={problem}
        onEnable={enable}
        onRecheck={recheck}
      />
      {canEnable ? <p className="text-xs text-ink-muted">{t('footer')}</p> : null}
    </Dialog>
  );
}
