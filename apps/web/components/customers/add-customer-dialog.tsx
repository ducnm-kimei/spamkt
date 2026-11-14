'use client';
// S3-18b; US-CUS-01; brainstorm §3.3; invariants 2, 3, 7: the "Thêm khách hàng" dialog. The branch
// list only hides what the user cannot pick; the server checks customer.edit on that branch again.
// The error sentences never name another customer (a 409 carries no profile) and nothing typed goes
// to a log, a toast or the URL.
import { CUSTOMER_ERROR_CODES } from '@spamkt/shared';
import { useRouter } from 'next/navigation';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { ApiError } from '@/lib/api/client';
import type { Me } from '@/lib/auth/use-me';
import { editBranchOptions } from '@/lib/customers/model';
import { useCreateCustomer } from '@/lib/customers/queries';

const NAME_MAX = 200;
const SELECT_CLASS =
  'h-11 w-full rounded-control border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm aria-invalid:border-2 aria-invalid:border-danger';

type ErrorKey = 'phoneExists' | 'phoneInvalid' | 'invalid' | 'forbidden' | 'generic';

function errorKeyOf(error: unknown, hasPhone: boolean): ErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.code === CUSTOMER_ERROR_CODES.PHONE_EXISTS) return 'phoneExists';
  if (error.status === 400) return hasPhone ? 'phoneInvalid' : 'invalid';
  if (error.status === 403 || error.status === 404) return 'forbidden';
  return 'generic';
}

export function AddCustomerDialog({
  me,
  open,
  onOpenChange,
}: Readonly<{ me: Me; open: boolean; onOpenChange: (open: boolean) => void }>) {
  const t = useTranslations('customers.add');
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t('title')}>
      {open ? <AddCustomerForm me={me} onCancel={() => onOpenChange(false)} /> : null}
    </Dialog>
  );
}

function AddCustomerForm({ me, onCancel }: Readonly<{ me: Me; onCancel: () => void }>) {
  const t = useTranslations('customers.add');
  const router = useRouter();
  const create = useCreateCustomer();
  const ids = { name: useId(), phone: useId(), branch: useId(), nameError: useId() };
  const branches = editBranchOptions(me, 'customer.edit');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [branchId, setBranchId] = useState(branches.length === 1 ? (branches[0]?.id ?? '') : '');
  const [problem, setProblem] = useState<'name' | 'branch' | ErrorKey | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    const name = fullName.trim();
    const typedPhone = phone.trim();
    if (name === '') return setProblem('name');
    if (branchId === '') return setProblem('branch');
    setProblem(null);
    create.mutate(
      { fullName: name, primaryBranchId: branchId, ...(typedPhone ? { phone: typedPhone } : {}) },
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
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.branch} className="text-sm font-medium">
          {t('branch')}
        </label>
        <select
          id={ids.branch}
          value={branchId}
          aria-required="true"
          aria-invalid={problem === 'branch'}
          className={SELECT_CLASS}
          onChange={(event) => setBranchId(event.target.value)}
        >
          {branches.length === 1 ? null : <option value="">{t('branchPlaceholder')}</option>}
          {branches.map((branch) => (
            <option key={branch.id} value={branch.id}>
              {branch.name}
            </option>
          ))}
        </select>
        {problem === 'branch' ? (
          <p role="alert" className="text-sm text-danger">
            {t('branchRequired')}
          </p>
        ) : null}
      </div>
      {problem !== null && problem !== 'name' && problem !== 'branch' ? (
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
