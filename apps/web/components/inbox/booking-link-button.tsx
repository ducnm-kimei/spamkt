'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { can, useMe } from '@/lib/auth/use-me';
import {
  bookingLinkErrorOf,
  useBookingLinkVisible,
  useSendBookingLink,
} from '@/lib/inbox/booking-link';

export function BookingLinkButton({
  conversationId,
  canSend,
}: {
  conversationId: string;
  canSend: boolean;
}) {
  const me = useMe();
  const t = useTranslations('inbox.bookingLink');
  const { toast } = useToast();
  const visible = useBookingLinkVisible(me.data);
  const mutation = useSendBookingLink(conversationId);
  const [open, setOpen] = useState(false);
  const [externalMessageId, setExternalMessageId] = useState<string | null>(null);
  if (!canSend || !visible || !me.data || !can(me.data, 'chat.send')) return null;
  const error = mutation.error ? t(`errors.${bookingLinkErrorOf(mutation.error)}`) : null;
  return (
    <>
      <Button
        variant="outline"
        onClick={() => {
          setExternalMessageId((current) => current ?? crypto.randomUUID());
          setOpen(true);
        }}
      >
        {t('button')}
      </Button>
      <ConfirmDialog
        open={open}
        title={t('confirmTitle')}
        body={t('confirmBody')}
        confirmLabel={t('confirm')}
        pending={mutation.isPending}
        error={error}
        onConfirm={() => {
          if (mutation.isPending) return;
          mutation.mutate(externalMessageId ?? crypto.randomUUID(), {
            onSuccess: () => {
              setOpen(false);
              setExternalMessageId(crypto.randomUUID());
              toast({ title: t('sent') });
            },
          });
        }}
        onClose={() => {
          if (!mutation.isPending) setOpen(false);
        }}
      />
    </>
  );
}
