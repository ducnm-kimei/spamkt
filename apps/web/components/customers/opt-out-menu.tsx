'use client';
// S6-14a; invariant 6: the opt-out / opt-in control on the profile. Shown only while the server
// says `canEdit`; the route checks again (403 keeps the dialog open with a fixed sentence).
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { useToast } from '@/components/ui/toast';
import type { components } from '@/lib/api/schema';
import { OPT_OUT_REASONS, optOutErrorKey, useOptOutChange } from '@/lib/customers/opt-out';

type Profile = components['schemas']['CustomerDetailDto'];

export function OptOutMenu({ profile }: Readonly<{ profile: Profile }>) {
  const t = useTranslations('customers');
  const common = useTranslations('common');
  const { toast } = useToast();
  const action = profile.optedOut ? 'in' : 'out';
  const reasons = OPT_OUT_REASONS[action];
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<string>(reasons[0]);
  const [error, setError] = useState<'forbidden' | 'notFound' | 'generic' | null>(null);
  const change = useOptOutChange(profile.id);
  if (!profile.canEdit) return null;
  const close = (next: boolean) => {
    setOpen(next);
    if (next) setReason(reasons[0]);
    else setError(null);
  };
  const confirm = () => {
    if (change.isPending) return;
    setError(null);
    change.mutate(
      { customerId: profile.id, action, reasonCode: reason },
      {
        onSuccess: () => {
          close(false);
          toast({ title: t(`optOut.saved.${action}`), kind: 'info' });
        },
        onError: (e) => setError(optOutErrorKey(e)),
      },
    );
  };
  return (
    <>
      <Button variant="outline" onClick={() => close(true)}>
        {t(`optOut.${action}.action`)}
      </Button>
      <Dialog
        open={open}
        onOpenChange={close}
        title={t(`optOut.${action}.title`)}
        description={t(`optOut.${action}.body`)}
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" onClick={() => close(false)}>
              {common('cancel')}
            </Button>
            <Button aria-disabled={change.isPending} onClick={confirm}>
              {t(`optOut.${action}.confirm`)}
            </Button>
          </>
        }
      >
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-medium">{t('optOut.reason')}</legend>
          {reasons.map((code) => (
            <label key={code} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="opt-out-reason"
                value={code}
                checked={reason === code}
                onChange={() => setReason(code)}
                className="size-4 accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
              />
              {t(`optOut.reasons.${code}`)}
            </label>
          ))}
        </fieldset>
        {error ? <FormError id="opt-out-error">{t(`optOut.errors.${error}`)}</FormError> : null}
      </Dialog>
    </>
  );
}
