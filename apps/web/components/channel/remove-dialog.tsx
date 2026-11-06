'use client';
// "Gỡ Zalo khỏi cơ sở …?" (US-CH-05; wireframe note 13; brainstorm D9): the owner types the branch
// name (compared after trim, case as shown) before DELETE /channel-accounts/{id} (204). History
// stays; the branch reads "Chưa kết nối" once the lists reload. A failure keeps the dialog open.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { channelErrorKey } from '@/lib/channel/errors';
import { CHANNEL_KEYS } from '@/lib/channel/queries';

export function RemoveDialog({
  accountId,
  branchName,
  open,
  onClose,
}: Readonly<{ accountId: string; branchName: string; open: boolean; onClose: () => void }>) {
  const t = useTranslations('channel');
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const ids = { input: useId(), error: useId() };
  const [value, setValue] = useState('');
  // Same letters as shown (case kept), whatever the keyboard's Unicode form or stray spaces.
  const matches = value.normalize('NFC').trim() === branchName.normalize('NFC');

  const remove = useMutation({
    mutationFn: async () => {
      const { error, response } = await session
        .api()
        .DELETE('/channel-accounts/{id}', { params: { path: { id: accountId } } });
      // 404: already removed (another tab, another owner): the outcome the owner asked for.
      if (!response.ok && response.status !== 404) throw ApiError.fromResponse(response, error);
    },
    onSuccess: () => {
      toast({ title: t('remove.done', { branch: branchName }) });
      void client.invalidateQueries({ queryKey: CHANNEL_KEYS.all });
      onClose();
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={t('remove.title', { branch: branchName })}
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('remove.cancel')}
          </Button>
          <Button
            disabled={!matches}
            aria-disabled={remove.isPending}
            onClick={() => {
              if (matches && !remove.isPending) remove.mutate();
            }}
          >
            {t('remove.confirm')}
          </Button>
        </>
      }
    >
      <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
        <li>{t('remove.stopReceiving')}</li>
        <li>{t('remove.keepHistory')}</li>
        <li>{t('remove.cancelPending')}</li>
      </ul>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.input} className="text-sm font-medium">
          {t('remove.typeName')}
        </label>
        <Input
          id={ids.input}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          autoComplete="off"
          aria-describedby={remove.isError ? ids.error : undefined}
        />
      </div>
      {remove.isError ? (
        <FormError id={ids.error}>
          {t(`errors.${channelErrorKey(remove.error)}` as const)}
        </FormError>
      ) : null}
    </Dialog>
  );
}
