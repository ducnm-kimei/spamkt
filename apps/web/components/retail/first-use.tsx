'use client';
// S30-04b; invariant 2: the walk-in dialog opened on the package just sold at the counter. A second,
// separate write: closing it or a refusal leaves the order as it is.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { WalkInDialog, type WalkInCustomer } from '@/components/appointments/walk-in-dialog';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import type { WalkInPreset } from '@/lib/appointments/walk-in';
import type { Me } from '@/lib/auth/use-me';

export function FirstUse({
  me,
  customer,
  preset,
}: Readonly<{ me: Me; customer: WalkInCustomer; preset: WalkInPreset }>) {
  const t = useTranslations('retail.firstUse');
  const [open, setOpen] = useState(true);
  const [used, setUsed] = useState(false);

  return (
    <>
      {used ? (
        <Notice tone="success">{t('done')}</Notice>
      ) : (
        <Notice tone="info">
          <div className="flex flex-col gap-2">
            <span>{t('pending')}</span>
            <Button className="min-h-11 min-w-11 w-fit" onClick={() => setOpen(true)}>
              {t('open')}
            </Button>
          </div>
        </Notice>
      )}
      {open ? (
        <WalkInDialog
          me={me}
          customer={customer}
          preset={preset}
          onDone={() => setUsed(true)}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
