'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { can, useMe } from '@/lib/auth/use-me';
import {
  bookingLinkErrorOf,
  useBookingLinkBranches,
  useBookingLinkVisible,
  useSendBookingLink,
} from '@/lib/inbox/booking-link';

// One branch: a one-click confirm that names it. Several (a Zalo shared by branches): a radio list,
// sending stays disabled until one is picked. The server still checks the chosen branch.
export function BookingLinkButton({
  conversationId,
  canSend,
}: {
  conversationId: string;
  canSend: boolean;
}) {
  const me = useMe();
  const t = useTranslations('inbox.bookingLink');
  const tc = useTranslations('common');
  const { toast } = useToast();
  const visible = useBookingLinkVisible(me.data);
  const mutation = useSendBookingLink(conversationId);
  const [open, setOpen] = useState(false);
  const branchesQuery = useBookingLinkBranches(conversationId, open);
  const [externalMessageId, setExternalMessageId] = useState<string | null>(null);
  const [pickedBranchId, setPickedBranchId] = useState<string | null>(null);
  const closedWhilePending = useRef(false);
  if (!canSend || !visible || !me.data || !can(me.data, 'chat.send')) return null;

  // A list fetched while the dialog was closed is never offered: wait for the fresh one.
  const loading = branchesQuery.isFetching || branchesQuery.isPending;
  const branches = loading ? [] : (branchesQuery.data?.branches ?? []);
  const listError = loading
    ? null
    : branchesQuery.error
      ? bookingLinkErrorOf(branchesQuery.error)
      : branches.length === 0
        ? 'notFound'
        : null;
  const branchId =
    branches.length === 1
      ? branches[0]?.id
      : branches.find((branch) => branch.id === pickedBranchId)?.id;
  const errorKey = mutation.error ? bookingLinkErrorOf(mutation.error) : listError;
  const description = loading
    ? t('loadingBranches')
    : branches.length === 1
      ? t('confirmBodyBranch', { branch: branches[0]?.name ?? '' })
      : branches.length === 0
        ? t('confirmBody')
        : undefined;
  const blocked = mutation.isPending || branchId === undefined;

  const close = () => {
    closedWhilePending.current = mutation.isPending;
    setOpen(false);
  };
  const confirm = () => {
    if (mutation.isPending || branchId === undefined) return;
    mutation.mutate(
      { externalMessageId: externalMessageId ?? crypto.randomUUID(), branchId },
      {
        onSuccess: () => {
          setOpen(false);
          setExternalMessageId(crypto.randomUUID());
          setPickedBranchId(null);
          toast({ title: t('sent') });
        },
      },
    );
  };

  return (
    <>
      <Button
        variant="outline"
        onClick={() => {
          if (!closedWhilePending.current) mutation.reset();
          closedWhilePending.current = false;
          setExternalMessageId((current) => current ?? crypto.randomUUID());
          setOpen(true);
        }}
      >
        {t('button')}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => !next && close()}
        title={t('confirmTitle')}
        description={description}
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" onClick={close}>
              {tc('cancel')}
            </Button>
            <Button aria-disabled={blocked} onClick={confirm}>
              {t('confirm')}
            </Button>
          </>
        }
      >
        {branches.length > 1 ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">{t('chooseBranch')}</legend>
            {branches.map((branch) => (
              <label key={branch.id} className="flex min-h-11 items-center gap-3 text-sm">
                <input
                  type="radio"
                  name="booking-link-branch"
                  value={branch.id}
                  checked={pickedBranchId === branch.id}
                  onChange={() => setPickedBranchId(branch.id)}
                  className="size-4 shrink-0 accent-brand"
                />
                {branch.name}
              </label>
            ))}
          </fieldset>
        ) : null}
        {errorKey ? <FormError id="booking-link-error">{t(`errors.${errorKey}`)}</FormError> : null}
      </Dialog>
    </>
  );
}
