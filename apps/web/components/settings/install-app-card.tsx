'use client';
// Settings → Cài ứng dụng. On Chromium the install button first asks for confirmation in the
// app, then opens the browser's own install prompt from that user gesture. Every manual path
// (iPhone/iPad Safari, Android without a prompt, in-app web views) opens an illustrated guide
// with the exact control to tap in each step.
import { Download, Share } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import { InstallGuideDialog, type InstallGuideKind } from '@/components/settings/install-guide';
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
  const [guideKind, setGuideKind] = useState<InstallGuideKind | null>(null);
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
        <p className="text-sm text-ink-muted" data-testid="reinstall-note">
          {t('reinstallNote')}
        </p>

        {mode === 'prompt' ? (
          <>
            <p className="text-sm text-ink-muted">{t('ready')}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                className="self-start"
                aria-disabled={pending || undefined}
                onClick={() => setConfirmOpen(true)}
              >
                <Download aria-hidden="true" />
                {t('button')}
              </Button>
              <Button variant="outline" onClick={() => setGuideKind('android')}>
                {t('guideButton')}
              </Button>
            </div>
          </>
        ) : null}

        {mode === 'ios' ? (
          <>
            <p className="text-sm text-ink-muted">{t('ios')}</p>
            <Button variant="outline" className="self-start" onClick={() => setGuideKind('ios')}>
              <Share aria-hidden="true" />
              {t('button')}
            </Button>
          </>
        ) : null}

        {mode === 'in-app' ? (
          <>
            <p className="text-sm text-ink-muted">{t('inApp')}</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => void copyLink()}>
                {t('copyLink')}
              </Button>
              <Button variant="ghost" onClick={() => setGuideKind('in-app')}>
                {t('guideButton')}
              </Button>
            </div>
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

        {mode === 'unavailable' ? (
          <>
            <Notice tone="info">{t('unavailable')}</Notice>
            <Button
              variant="outline"
              className="self-start"
              onClick={() => setGuideKind('android')}
            >
              {t('guideButton')}
            </Button>
          </>
        ) : null}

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

      {guideKind === null ? null : (
        <InstallGuideDialog
          kind={guideKind}
          open
          onOpenChange={(open) => {
            if (!open) setGuideKind(null);
          }}
        />
      )}
    </Card>
  );
}
