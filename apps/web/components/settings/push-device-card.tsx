'use client';
// S3-19f (US-PUSH-02, -09; brainstorm §3.7; invariants 2, 7, 10): Settings → Thông báo, this device,
// my devices and the test push. The enable tap reaches the permission request synchronously
// (useBrowserPush.enable); nothing about the push (endpoint, keys, the push service's answer) is
// shown, stored or logged. What shows comes from the API (`current`, `vapidPublicKey`); the API
// answers per user and session and checks every call again.
import type { PushDevice } from '@spamkt/shared';
import { Bell } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { PushGuide } from '@/components/push/push-guide';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { TIME_ZONE } from '@/lib/i18n';
import { useBrowserPush, usePushDevices } from '@/lib/push/queries';
import type { OnboardingScreen } from '@/lib/push-support';

const CAN_ENABLE: readonly OnboardingScreen[] = ['android', 'ios_installed', 'desktop'];
type TestResult = 'sent' | 'failed' | 'notConfigured';
const QUIET_OUTCOMES: readonly string[] = ['enabled', 'permission_denied', 'permission_dismissed'];

/** dd/MM HH:mm in the display time zone. */
function formatLast(iso: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('vi-VN', {
      timeZone: TIME_ZONE,
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(iso))
      .map((part) => [part.type, part.value]),
  );
  return `${parts.day}/${parts.month} ${parts.hour}:${parts.minute}`;
}

export function PushDeviceCard() {
  const t = useTranslations('settings.notifications');
  const devices = usePushDevices();
  const push = useBrowserPush();
  const [removing, setRemoving] = useState<PushDevice | null>(null);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<TestResult | undefined>(undefined);
  const [remaining, setRemaining] = useState(0);

  const counting = remaining > 0;
  useEffect(() => {
    if (!counting) return;
    const timer = setInterval(() => setRemaining((seconds) => Math.max(0, seconds - 1)), 1000);
    return () => clearInterval(timer);
  }, [counting]);

  const nameOf = (device: PushDevice) => device.deviceLabel ?? t(`platform.${device.platform}`);
  const items = devices.data?.items ?? [];
  const vapidPublicKey = devices.data?.vapidPublicKey ?? null;
  const current = items.find((device) => device.current);
  const screen = push.state.screen;
  const busy = push.state.pending !== undefined;

  const enable = () => {
    if (!vapidPublicKey) return;
    setFailed(false);
    // Straight from the tap: the permission prompt is requested before anything is awaited.
    push.enable(vapidPublicKey).then(
      (outcome) => {
        // A refusal or a dismissed prompt is the browser's answer, not a failure (the screen
        // follows the permission); every other outcome but success is.
        if (outcome && !QUIET_OUTCOMES.includes(outcome.outcome)) setFailed(true);
      },
      () => setFailed(true),
    );
  };

  const confirmRemove = () => {
    const target = removing;
    if (!target) return;
    setFailed(false);
    push.remove(target).then(
      (outcome) => {
        if (outcome === 'failed') setFailed(true);
        else if (outcome === 'removed') setRemoving(null);
      },
      () => setFailed(true),
    );
  };

  const sendTest = () => {
    if (!current || counting) return;
    setResult(undefined);
    push.test(current).then(
      (outcome) => {
        switch (outcome?.outcome) {
          case undefined:
            return;
          case 'sent':
            setResult('sent');
            setRemaining(outcome.retryAfterS ?? 30);
            return;
          case 'cooldown':
            setRemaining(outcome.retryAfterS ?? 30);
            return;
          case 'not_configured':
            setResult('notConfigured');
            return;
          default:
            setResult('failed');
        }
      },
      () => setResult('failed'),
    );
  };

  let state: ReactNode;
  if (devices.data && vapidPublicKey === null) {
    state = <Notice tone="warning">{t('notConfigured')}</Notice>;
  } else if (!devices.data || screen === null) {
    state = devices.isError ? (
      <Notice tone="danger" live>
        {t('saveFailed')}
      </Notice>
    ) : (
      <Skeleton className="h-10" />
    );
  } else if (CAN_ENABLE.includes(screen)) {
    const on = current !== undefined && push.state.subscribed === true;
    state = (
      <div className="flex flex-wrap items-center gap-3">
        <Badge tone={on ? 'success' : 'neutral'}>{on ? t('status.on') : t('status.off')}</Badge>
        {on ? null : (
          <Button onClick={enable} disabled={push.state.pending === 'enable'}>
            {t('enable')}
          </Button>
        )}
      </div>
    );
  } else {
    const label =
      screen === 'denied'
        ? t('status.blocked')
        : screen === 'ios_install'
          ? t('status.needsInstall')
          : t('status.unsupported');
    state = (
      <div className="flex flex-col gap-3">
        <div>
          <Badge tone="warning">{label}</Badge>
        </div>
        <details className="group">
          <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand">
            {t('showGuide')}
          </summary>
          <div className="pt-2">
            <PushGuide
              screen={screen}
              pending={push.state.pending === 'enable'}
              onEnable={enable}
              onRecheck={push.recheck}
            />
          </div>
        </details>
      </div>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2" className="flex items-center gap-2">
          <Bell size={20} aria-hidden="true" />
          {t('title')}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <section aria-labelledby="push-this-device" className="flex flex-col gap-3">
          <h3 id="push-this-device" className="text-base font-semibold">
            {t('thisDevice')}
          </h3>
          {state}
          {failed ? (
            <Notice tone="danger" live>
              {t('saveFailed')}
            </Notice>
          ) : null}
        </section>

        <section className="flex flex-col gap-3">
          <h3 id="push-devices" className="text-base font-semibold">
            {t('devices')}
          </h3>
          {devices.data && items.length === 0 ? (
            <p className="text-sm text-ink-muted">{t('empty')}</p>
          ) : null}
          {items.length > 0 ? (
            <ul aria-labelledby="push-devices" className="flex flex-col divide-y divide-line">
              {items.map((device) => {
                const label = nameOf(device);
                return (
                  <li key={device.id} className="flex items-center gap-3 py-3">
                    <div className="min-w-0 grow">
                      <p className="text-sm font-semibold">
                        {label}
                        {device.current ? (
                          <>
                            {' '}
                            <span className="font-normal text-ink-muted">{t('thisMachine')}</span>
                          </>
                        ) : null}
                      </p>
                      <p className="text-xs text-ink-muted">
                        {device.lastSuccessAt
                          ? t('lastSuccess', { time: formatLast(device.lastSuccessAt) })
                          : t('never')}
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={t('removeLabel', { device: label })}
                      disabled={busy}
                      onClick={() => {
                        setFailed(false);
                        setRemoving(device);
                      }}
                    >
                      {t('remove')}
                    </Button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>

        <section className="flex flex-col gap-3">
          <div>
            <Button
              variant="outline"
              onClick={sendTest}
              disabled={current === undefined || counting || push.state.pending === 'test'}
            >
              {counting ? t('testCooldown', { seconds: remaining }) : t('test')}
            </Button>
          </div>
          <p role="status" aria-live="polite" className="text-sm text-ink-muted">
            {result === 'sent' ? t('testSent') : null}
            {result === 'failed' ? t('testFailed') : null}
            {result === 'notConfigured' ? t('notConfigured') : null}
          </p>
        </section>
      </CardContent>
      <ConfirmDialog
        open={removing !== null}
        title={removing ? t('removeLabel', { device: nameOf(removing) }) : ''}
        body={t('removeConfirm')}
        confirmLabel={t('remove')}
        pending={push.state.pending === 'remove'}
        error={failed ? t('saveFailed') : null}
        onConfirm={confirmRemove}
        onClose={() => setRemoving(null)}
      />
    </Card>
  );
}
