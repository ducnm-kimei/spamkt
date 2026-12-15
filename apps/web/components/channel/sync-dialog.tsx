'use client';
// "Đồng bộ tin nhắn": the owner asks the phone for the last 14 days of chats (POST …/sync-messages).
// The phone owner confirms in the Zalo app (up to 2 minutes), so the steps are shown before the
// request is sent; the chats then arrive in the inbox by themselves. Mounted only while open.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { channelErrorKey } from '@/lib/channel/errors';
import { useSyncMessages } from '@/lib/channel/queries';

export function SyncDialog({
  account,
  branchName,
  open,
  onClose,
}: Readonly<{
  account: { id: string; displayName: string | null };
  branchName: string;
  open: boolean;
  onClose: () => void;
}>) {
  const t = useTranslations('channel');
  const sync = useSyncMessages(account.id);
  const [sent, setSent] = useState(false);
  const send = () => {
    if (sync.isPending) return;
    sync.mutate(undefined, { onSuccess: () => setSent(true) });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={sent ? t('sync.sentTitle') : t('sync.title', { branch: branchName })}
      description={sent ? undefined : t('sync.intro')}
      dismissOnBackdrop={false}
    >
      {sent ? (
        <>
          <p role="status" className="text-sm text-ink-muted">
            {t('sync.sent')}
          </p>
          <div className="flex justify-end">
            <Button onClick={onClose}>{t('sync.done')}</Button>
          </div>
        </>
      ) : (
        <>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-ink-muted">
            <li>{t('sync.step1', { name: account.displayName ?? t('none') })}</li>
            <li>{t('sync.step2')}</li>
            <li>{t('sync.step3')}</li>
          </ol>
          {sync.isError ? (
            <FormError id="channel-sync-error">
              {t(`errors.${channelErrorKey(sync.error)}` as const)}
            </FormError>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={onClose}>
              {t('sync.cancel')}
            </Button>
            <Button disabled={sync.isPending} onClick={send}>
              {t('sync.send')}
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
