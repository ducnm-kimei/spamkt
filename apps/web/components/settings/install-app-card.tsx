'use client';
// Settings → Cài ứng dụng. On Chromium the install button first asks for confirmation in the
// app, then opens the browser's own install prompt from that user gesture. iPhone/iPad Safari
// has no programmatic install prompt, so the same button opens the Share › Add to Home Screen
// steps. Zalo/Facebook web views get a copy-link prompt; an installed app shows its status.
import { Download, Share } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { installMode, type InstallMode } from '@/lib/install';
import { installPromptStore, useInstallPrompt } from '@/lib/install-prompt';

type CopyState = { kind: 'idle' } | { kind: 'copied' } | { kind: 'failed'; link: string };
type Outcome = 'dismissed' | 'failed' | null;

function isStandalone(): boolean {
  // jsdom and some web views have no matchMedia.
  const standaloneQuery =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;
  return standaloneQuery || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

export function InstallAppCard() {
  const t = useTranslations('settings.install');
  const { event, installed } = useInstallPrompt();
  const [mode, setMode] = useState<InstallMode | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [copy, setCopy] = useState<CopyState>({ kind: 'idle' });

  useEffect(() => {
    if (installed) {
      setMode('installed');
      return;
    }
    setMode(
      installMode({
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        maxTouchPoints: navigator.maxTouchPoints,
        standalone: isStandalone(),
        hasPrompt: event !== null,
      }),
    );
  }, [event, installed]);

  if (mode === null) return null;

  const install = async () => {
    if (event === null || pending) return;
    setPending(true);
    setOutcome(null);
    installPromptStore.release(event);
    try {
      await event.prompt();
      const choice = await event.userChoice;
      if (choice.outcome === 'accepted') installPromptStore.markInstalled();
      else setOutcome('dismissed');
    } catch {
      setOutcome('failed');
    } finally {
      setPending(false);
      setConfirmOpen(false);
    }
  };

  const copyLink = async () => {
    const link = `${window.location.origin}/`;
    try {
      await navigator.clipboard.writeText(link);
      setCopy({ kind: 'copied' });
    } catch {
      setCopy({ kind: 'failed', link });
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2" className="flex items-center gap-2">
          <Download size={20} aria-hidden="true" />
          {t('title')}
        </CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {mode === 'installed' ? <Notice tone="success">{t('installed')}</Notice> : null}

        {mode === 'prompt' ? (
          <>
            <p className="text-sm text-ink-muted">{t('ready')}</p>
            <Button
              className="self-start"
              aria-disabled={pending || undefined}
              onClick={() => setConfirmOpen(true)}
            >
              <Download aria-hidden="true" />
              {t('button')}
            </Button>
          </>
        ) : null}

        {mode === 'ios' ? (
          <>
            <p className="text-sm text-ink-muted">{t('ios')}</p>
            <Button variant="outline" className="self-start" onClick={() => setGuideOpen(true)}>
              <Share aria-hidden="true" />
              {t('button')}
            </Button>
          </>
        ) : null}

        {mode === 'in-app' ? (
          <>
            <p className="text-sm text-ink-muted">{t('inApp')}</p>
            <Button variant="outline" className="self-start" onClick={() => void copyLink()}>
              {t('copyLink')}
            </Button>
            {copy.kind === 'copied' ? (
              <Notice tone="success" live>
                {t('copied')}
              </Notice>
            ) : null}
            {copy.kind === 'failed' ? (
              <Notice tone="warning" live>
                {t('copyFailed', { link: copy.link })}
              </Notice>
            ) : null}
          </>
        ) : null}

        {mode === 'unavailable' ? <Notice tone="info">{t('unavailable')}</Notice> : null}

        {outcome === 'dismissed' ? (
          <Notice tone="info" live>
            {t('dismissed')}
          </Notice>
        ) : null}
        {outcome === 'failed' ? (
          <Notice tone="warning" live>
            {t('failed')}
          </Notice>
        ) : null}
      </CardContent>

      <ConfirmDialog
        open={confirmOpen}
        title={t('confirmTitle')}
        body={t('confirmBody')}
        confirmLabel={t('confirmInstall')}
        pending={pending}
        onConfirm={() => void install()}
        onClose={() => setConfirmOpen(false)}
      />

      <Dialog
        open={guideOpen}
        onOpenChange={setGuideOpen}
        title={t('iosTitle')}
        description={t('iosIntro')}
        footer={
          <Button variant="outline" onClick={() => setGuideOpen(false)}>
            {t('understood')}
          </Button>
        }
      >
        <ol className="list-decimal space-y-2 pl-5 text-sm">
          <li>{t('iosStepShare')}</li>
          <li>{t('iosStepAdd')}</li>
          <li>{t('iosStepDone')}</li>
        </ol>
      </Dialog>
    </Card>
  );
}
