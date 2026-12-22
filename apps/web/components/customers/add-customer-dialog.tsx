'use client';
// S3-18b; US-CUS-01; brainstorm §3.3; invariants 2, 3, 7: the "Thêm khách hàng" dialog. The branch
// list only hides what the user cannot pick; the server checks customer.edit on that branch again.
// The error sentences never name another customer (a 409 carries no profile) and nothing typed goes
// to a log, a toast or the URL.
import { CUSTOMER_ERROR_CODES, customerCodeHasPhone } from '@spamkt/shared';
import { useRouter } from 'next/navigation';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { ApiError } from '@/lib/api/client';
import { useCreateCustomer } from '@/lib/customers/queries';

const NAME_MAX = 200;

type ErrorKey = 'phoneExists' | 'phoneInvalid' | 'invalid' | 'forbidden' | 'generic';

function errorKeyOf(error: unknown, hasPhone: boolean): ErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.code === CUSTOMER_ERROR_CODES.PHONE_EXISTS) return 'phoneExists';
  if (error.status === 400) return hasPhone ? 'phoneInvalid' : 'invalid';
  if (error.status === 403 || error.status === 404) return 'forbidden';
  return 'generic';
}

export function AddCustomerDialog({
  open,
  onOpenChange,
}: Readonly<{ open: boolean; onOpenChange: (open: boolean) => void }>) {
  const t = useTranslations('customers.add');
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t('title')}>
      {open ? <AddCustomerForm onCancel={() => onOpenChange(false)} /> : null}
    </Dialog>
  );
}

function AddCustomerForm({ onCancel }: Readonly<{ onCancel: () => void }>) {
  const t = useTranslations('customers.add');
  const router = useRouter();
  const create = useCreateCustomer();
  const ids = { name: useId(), phone: useId(), customerCode: useId(), nameError: useId() };
  const [fullName, setFullName] = useState('');
  const [customerCode, setCustomerCode] = useState('');
  const [phone, setPhone] = useState('');
  const [problem, setProblem] = useState<'name' | 'code' | ErrorKey | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    const name = fullName.trim();
    const typedPhone = phone.trim();
    const typedCode = customerCode.trim();
    if (name === '') return setProblem('name');
    if (customerCodeHasPhone(typedCode)) return setProblem('code');
    setProblem(null);
    create.mutate(
      {
        fullName: name,
        ...(typedCode ? { customerCode: typedCode } : {}),
        ...(typedPhone ? { phone: typedPhone } : {}),
      },
      {
        onSuccess: (customer) => {
          onCancel();
          router.push(`/khach-hang/${customer.id}`);
        },
        onError: (error) => setProblem(errorKeyOf(error, typedPhone !== '')),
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
          autoComplete="off"
          aria-required="true"
          aria-invalid={problem === 'name'}
          aria-describedby={problem === 'name' ? ids.nameError : undefined}
          onChange={(event) => setFullName(event.target.value)}
        />
        {problem === 'name' ? (
          <p id={ids.nameError} role="alert" className="text-sm text-danger">
            {t('nameRequired')}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.customerCode} className="text-sm font-medium">
          {t('customerCode')}
        </label>
        <Input
          id={ids.customerCode}
          value={customerCode}
          maxLength={50}
          autoComplete="off"
          onChange={(event) => setCustomerCode(event.target.value)}
        />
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
          onChange={(event) => setPhone(event.target.value)}
        />
      </div>
      {problem !== null && problem !== 'name' ? (
        <Notice tone="danger" live>
          {t(`error.${problem}`)}
        </Notice>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={onCancel}>
          {t('cancel')}
        </Button>
        <Button type="submit" aria-disabled={create.isPending}>
          {t('save')}
        </Button>
      </div>
    </form>
  );
}
