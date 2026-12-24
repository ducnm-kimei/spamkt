'use client';
// S25-05; Q-90 (a); invariants 2, 7: quick add of a retail customer with name and phone. The
// typed phone lives only in component state (never a key, URL, toast or log). On success the
// created profile is handed over with phone: null and the detail DTO's phone is never read; a
// taken phone closes the dialog and hands the typed phone back to the picker.
import { CUSTOMER_ERROR_CODES } from '@spamkt/shared';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { ApiError } from '@/lib/api/client';
import { useCreateCustomer } from '@/lib/customers/queries';
import type { PickedCustomer } from './customer-picker';

const NAME_MAX = 200;

type ErrorKey = 'phoneInvalid' | 'invalid' | 'forbidden' | 'generic';

function errorKeyOf(error: unknown, hasPhone: boolean): ErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.status === 400) return hasPhone ? 'phoneInvalid' : 'invalid';
  if (error.status === 403 || error.status === 404) return 'forbidden';
  return 'generic';
}

export function QuickAddCustomer({
  open,
  onOpenChange,
  onCreated,
  onPhoneExists,
}: Readonly<{
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onCreated: (c: PickedCustomer) => void;
  onPhoneExists: (typedPhone: string) => void;
}>) {
  const t = useTranslations('retail.quickAdd');
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t('title')}>
      {open ? (
        <QuickAddForm
          onCancel={() => onOpenChange(false)}
          onCreated={onCreated}
          onPhoneExists={onPhoneExists}
        />
      ) : null}
    </Dialog>
  );
}

function QuickAddForm({
  onCancel,
  onCreated,
  onPhoneExists,
}: Readonly<{
  onCancel: () => void;
  onCreated: (c: PickedCustomer) => void;
  onPhoneExists: (typedPhone: string) => void;
}>) {
  const t = useTranslations('retail.quickAdd');
  const create = useCreateCustomer();
  const ids = { name: useId(), phone: useId(), nameError: useId(), phoneError: useId() };
  const sending = useRef(false);
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [fields, setFields] = useState<{ name?: boolean; phone?: boolean }>({});
  const [problem, setProblem] = useState<ErrorKey | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending || sending.current) return;
    const name = fullName.trim();
    const typedPhone = phone.trim();
    const missing = { name: name === '', phone: typedPhone === '' };
    if (missing.name || missing.phone) {
      setFields(missing);
      setProblem(null);
      return;
    }
    setFields({});
    setProblem(null);
    sending.current = true;
    create.mutate(
      { fullName: name, phone: typedPhone },
      {
        onSuccess: (customer) => {
          onCreated({
            id: customer.id,
            name: customer.fullName ?? customer.displayName,
            phone: null,
          });
          onCancel();
        },
        onError: (error) => {
          sending.current = false;
          if (error instanceof ApiError && error.code === CUSTOMER_ERROR_CODES.PHONE_EXISTS) {
            onCancel();
            onPhoneExists(typedPhone);
            return;
          }
          setProblem(errorKeyOf(error, typedPhone !== ''));
        },
      },
    );
  };

  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.name} className="text-sm font-medium">
          {t('name')}
        </label>
        <Input
          id={ids.name}
          value={fullName}
          maxLength={NAME_MAX}
          required
          autoComplete="off"
          aria-required="true"
          aria-invalid={fields.name === true}
          aria-describedby={fields.name ? ids.nameError : undefined}
          onChange={(event) => setFullName(event.target.value)}
        />
        {fields.name ? (
          <p id={ids.nameError} role="alert" className="text-sm text-danger">
            {t('nameRequired')}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.phone} className="text-sm font-medium">
          {t('phone')}
        </label>
        <Input
          id={ids.phone}
          type="tel"
          inputMode="tel"
          autoComplete="off"
          value={phone}
          required
          aria-required="true"
          aria-invalid={fields.phone === true}
          aria-describedby={fields.phone ? ids.phoneError : undefined}
          onChange={(event) => setPhone(event.target.value)}
        />
        {fields.phone ? (
          <p id={ids.phoneError} role="alert" className="text-sm text-danger">
            {t('phoneRequired')}
          </p>
        ) : null}
      </div>
      {problem !== null ? (
        <Notice tone="danger" live>
          {t(`error.${problem}`)}
        </Notice>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" className="min-h-11" onClick={onCancel}>
          {t('cancel')}
        </Button>
        <Button type="submit" className="min-h-11" aria-disabled={create.isPending}>
          {t('save')}
        </Button>
      </div>
    </form>
  );
}
