'use client';
// "Kết nối Zalo cho cơ sở …" (US-CH-01; wireframe note 6): the pre-scan reminders, then
// POST /channel-accounts creates the account (state qr_required) and the QR panel takes over. The
// parent mounts the dialog only while it is open: leaving it in any way unmounts it, which drops
// the QR from the query cache and reloads the channel views.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { channelErrorKey } from '@/lib/channel/errors';
import { CHANNEL_KEYS, channelQrKey } from '@/lib/channel/queries';
import { attemptFrom, QrPanel, type QrAttempt } from './qr-panel';

/**
 * On unmount, once `touched(accountId)` was called: the account's QR leaves the cache (the panel
 * unmounted just before, so nothing refetches it) and every channel view reloads.
 */
export function useChannelDialogCleanup(): (accountId: string) => void {
  const client = useQueryClient();
  const touched = useRef<string | null>(null);
  useEffect(
    () => () => {
      const id = touched.current;
      if (id === null) return;
      client.removeQueries({ queryKey: channelQrKey(id) });
      void client.invalidateQueries({ queryKey: CHANNEL_KEYS.all });
    },
    [client],
  );
  return (accountId) => {
    touched.current = accountId;
  };
}

export function ConnectDialog({
  branch,
  open,
  onClose,
}: Readonly<{ branch: { id: string; name: string }; open: boolean; onClose: () => void }>) {
  const t = useTranslations('channel');
  const session = useAuthSession();
  const client = useQueryClient();
  const touch = useChannelDialogCleanup();
  const [started, setStarted] = useState<{ id: string; attempt: QrAttempt } | null>(null);
  const create = useMutation({
    mutationFn: () =>
      unwrap(session.api().POST('/channel-accounts', { body: { branchId: branch.id } })),
    onSuccess: (account) => {
      touch(account.id);
      setStarted({ id: account.id, attempt: attemptFrom(account) });
    },
    // Also when the dialog was closed meanwhile, or on 409 (the branch may have an account now).
    onSettled: () => void client.invalidateQueries({ queryKey: CHANNEL_KEYS.all }),
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={t('connect.title', { branch: branch.name })}
      dismissOnBackdrop={false}
    >
      {started === null ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm font-medium">{t('connect.before')}</p>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
            <li>{t('connect.ruleOwnAccount')}</li>
            <li>{t('connect.ruleHistory')}</li>
            <li>{t('connect.ruleNoWeb')}</li>
          </ul>
          {create.isError ? (
            <FormError id="channel-connect-error">
              {t(`errors.${channelErrorKey(create.error)}` as const)}
            </FormError>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={onClose}>
              {t('connect.cancel')}
            </Button>
            <Button
              disabled={create.isPending}
              onClick={() => {
                if (!create.isPending) create.mutate();
              }}
            >
              {t('connect.showQr')}
            </Button>
          </div>
        </div>
      ) : (
        <QrPanel accountId={started.id} start={started.attempt} onDone={onClose} />
      )}
    </Dialog>
  );
}
