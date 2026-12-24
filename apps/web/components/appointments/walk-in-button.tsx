'use client';
// S30-03c: opens the walk-in dialog. No query or mutation here: the dialog owns them all.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { walkInBranches } from '@/lib/appointments/walk-in';
import type { Me } from '@/lib/auth/use-me';
import { WalkInDialog, type WalkInCustomer } from './walk-in-dialog';

export function WalkInButton({
  me,
  customer,
  onDone,
  onOpen,
}: Readonly<{
  me: Me | undefined;
  customer?: WalkInCustomer;
  onDone?: () => void;
  /** Given when the parent mounts the dialog itself (this button may unmount while it is open). */
  onOpen?: () => void;
}>) {
  const t = useTranslations('appointments.walkIn');
  const [open, setOpen] = useState(false);
  if (!me || walkInBranches(me).length === 0) return null;
  return (
    <>
      <Button variant="outline" onClick={onOpen ?? (() => setOpen(true))}>
        {t('title')}
      </Button>
      {open ? (
        <WalkInDialog me={me} customer={customer} onDone={onDone} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}
