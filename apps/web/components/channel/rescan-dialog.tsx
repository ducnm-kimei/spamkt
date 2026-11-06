'use client';
// "Quét QR lại" (US-CH-04; wireframe notes 11, 12; brainstorm D8). A live session is cut only after
// a confirmation (POST …/rescan {confirm: true}); any other state asks for a new code right away.
// The server has the last word: 409 CHANNEL_RESCAN_CONFIRM_REQUIRED (the account just connected)
// brings the confirmation back. Mounted only while open, like ConnectDialog.
import { CHANNEL_ACCOUNT_ERROR_CODES, type SessionState } from '@spamkt/shared';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { ApiError } from '@/lib/api/client';
import { channelErrorKey } from '@/lib/channel/errors';
import { useRescan } from '@/lib/channel/queries';
import { useChannelDialogCleanup } from './connect-dialog';
import { attemptFrom, QrPanel, type QrAttempt } from './qr-panel';

export function RescanDialog({
  account,
  branchName,
  open,
  onClose,
  onRemove,
}: Readonly<{
  account: { id: string; sessionState: SessionState; displayName: string | null };
  branchName: string;
  open: boolean;
  onClose: () => void;
  /** The mismatch view's [Gỡ tài khoản]: the parent swaps this dialog for the removal one. */
  onRemove?: () => void;
}>) {
  const t = useTranslations('channel');
  const touch = useChannelDialogCleanup();
  const [step, setStep] = useState<'confirm' | 'starting' | QrAttempt>(
    account.sessionState === 'connected' ? 'confirm' : 'starting',
  );
  const rescan = useRescan(account.id);
  const request = (confirm: boolean) => {
    if (rescan.isPending) return;
    touch(account.id); // closing while the POST runs still reloads the views
    rescan.mutate(confirm, {
      // The answer is the account as it was (the gateway acts later): the attempt's start.
      onSuccess: (answer) => setStep(attemptFrom(answer)),
      onError: (error) => {
        if (
          error instanceof ApiError &&
          error.code === CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_RESCAN_CONFIRM_REQUIRED
        )
          setStep('confirm');
      },
    });
  };

  // Not live: ask for a new code as soon as the dialog opens (once, also under StrictMode).
  const started = useRef(false);
  useEffect(() => {
    if (step !== 'starting' || started.current) return;
    started.current = true;
    request(false);
  });

  const confirmRequired =
    rescan.error instanceof ApiError &&
    rescan.error.code === CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_RESCAN_CONFIRM_REQUIRED;
  const error =
    rescan.isError && !confirmRequired ? (
      <FormError id="channel-rescan-error">
        {t(`errors.${channelErrorKey(rescan.error)}` as const)}
      </FormError>
    ) : null;
  const confirming = step === 'confirm';

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={
        confirming
          ? t('rescan.confirmTitle', { branch: branchName })
          : t('rescan.title', { branch: branchName })
      }
      description={
        confirming ? t('rescan.confirmBody', { name: account.displayName ?? t('none') }) : undefined
      }
      dismissOnBackdrop={false}
    >
      {step === 'confirm' ? (
        <>
          {error}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={onClose}>
              {t('rescan.cancel')}
            </Button>
            <Button disabled={rescan.isPending} onClick={() => request(true)}>
              {t('rescan.confirm')}
            </Button>
          </div>
        </>
      ) : step === 'starting' ? (
        <>
          {rescan.isError ? (
            <>
              {error}
              <div>
                <Button variant="outline" onClick={() => request(false)}>
                  {t('rescan.retry')}
                </Button>
              </div>
            </>
          ) : (
            <p role="status" className="text-sm text-ink-muted">
              {t('rescan.starting')}
            </p>
          )}
        </>
      ) : (
        <>
          <QrPanel
            accountId={account.id}
            start={step}
            onDone={onClose}
            onConfirmRequired={() => setStep('confirm')}
            renderMismatchActions={
              onRemove
                ? () => (
                    <Button variant="outline" onClick={onRemove}>
                      {t('rescan.removeAccount')}
                    </Button>
                  )
                : undefined
            }
          />
        </>
      )}
    </Dialog>
  );
}
