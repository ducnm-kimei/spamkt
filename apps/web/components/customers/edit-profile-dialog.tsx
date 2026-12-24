'use client';
// S3-18d; US-CUS-02, US-CUS-03; brainstorm §3.6; invariants 2, 3, 7: "Sửa thông tin khách hàng".
// The body only carries what changed plus the version read. The error sentences never name a
// value; a conflict offers a reload that keeps the dialog open with the new values.
import {
  CUSTOMER_ERROR_CODES,
  CUSTOMER_GENDERS,
  CUSTOMER_STAGES,
  CUSTOMER_TIERS,
  type CustomerFieldDef,
  customerCodeHasPhone,
} from '@spamkt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { CustomFieldInput, SELECT_CLASS } from '@/components/customers/custom-field-input';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { customFieldValue, profilePatch, type ProfileDraft } from '@/lib/customers/model';
import { useUpdateCustomer } from '@/lib/customers/queries';
import { CUSTOMER_KEYS } from '@/lib/inbox/customer';

type Profile = components['schemas']['CustomerDetailDto'];
type Problem =
  'name' | 'code' | 'fieldInvalid' | 'conflict' | 'merged' | 'invalid' | 'forbidden' | 'generic';
const NAME_MAX = 200;
const ADDRESS_MAX = 500;

function problemOf(error: unknown): Problem {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.code === CUSTOMER_ERROR_CODES.VERSION_CONFLICT) return 'conflict';
  if (error.code === CUSTOMER_ERROR_CODES.CUSTOMER_MERGED) return 'merged';
  if (error.code === CUSTOMER_ERROR_CODES.CUSTOM_FIELD_INVALID) return 'fieldInvalid';
  if (error.status === 400) return 'invalid';
  if (error.status === 403 || error.status === 404) return 'forbidden';
  return 'generic';
}

const rawOf = (value: string | number | boolean | undefined) =>
  value === undefined ? '' : String(value);

export function EditProfileDialog({
  profile,
  fields,
  open,
  onOpenChange,
}: Readonly<{
  profile: Profile;
  fields: readonly CustomerFieldDef[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}>) {
  const t = useTranslations('customers.edit');
  const [resetKey, setResetKey] = useState(0);
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t('title')}>
      {open ? (
        // Only the reload button remounts the form; a background refetch keeps what is typed.
        <EditForm
          key={resetKey}
          onReloaded={() => setResetKey((key) => key + 1)}
          profile={profile}
          fields={fields}
          onClose={() => onOpenChange(false)}
        />
      ) : null}
    </Dialog>
  );
}

function EditForm({
  profile,
  fields,
  onClose,
  onReloaded,
}: Readonly<{
  profile: Profile;
  fields: readonly CustomerFieldDef[];
  onClose: () => void;
  onReloaded: () => void;
}>) {
  const t = useTranslations('customers');
  const client = useQueryClient();
  const update = useUpdateCustomer(profile.id, profile.id);
  const ids = {
    name: useId(),
    customerCode: useId(),
    birth: useId(),
    gender: useId(),
    address: useId(),
    tier: useId(),
    stage: useId(),
    nameError: useId(),
  };
  const [fullName, setFullName] = useState(profile.fullName ?? '');
  const [customerCode, setCustomerCode] = useState(profile.customerCode ?? '');
  const [birthDate, setBirthDate] = useState(profile.birthDate?.slice(0, 10) ?? '');
  const [gender, setGender] = useState(profile.gender);
  const [address, setAddress] = useState(profile.address ?? '');
  const [tier, setTier] = useState(profile.tier);
  const [stage, setStage] = useState(profile.stage);
  const [raw, setRaw] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((def) => [def.key, rawOf(profile.customFields[def.key])])),
  );
  const [problem, setProblem] = useState<Problem | null>(null);
  const [reloading, setReloading] = useState(false);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending) return;
    // Only erasing an existing name is refused; a customer without one may stay unnamed.
    if (fullName.trim() === '' && profile.fullName !== null) return setProblem('name');
    if (customerCodeHasPhone(customerCode)) return setProblem('code');
    const customFields: ProfileDraft['customFields'] = {};
    for (const def of fields) {
      const typed = customFieldValue(def, raw[def.key] ?? '');
      if (!typed.ok) return setProblem('fieldInvalid');
      customFields[def.key] = typed.value;
    }
    const body = profilePatch(profile, {
      fullName,
      customerCode,
      birthDate,
      gender,
      address,
      tier,
      stage,
      customFields,
    });
    if (body === null) return onClose();
    setProblem(null);
    update.mutate(body, {
      onSuccess: onClose,
      onError: (error) => setProblem(problemOf(error)),
    });
  };
  const reload = async () => {
    setReloading(true);
    try {
      await client.refetchQueries({ queryKey: CUSTOMER_KEYS.summary(profile.id) });
      setProblem(null);
      onReloaded();
    } finally {
      setReloading(false);
    }
  };
  const select = <T extends string>(
    id: string,
    value: T,
    values: readonly T[],
    set: (next: T) => void,
    label: (v: T) => string,
  ) => (
    <select
      id={id}
      value={value}
      className={SELECT_CLASS}
      onChange={(event) => set(event.target.value as T)}
    >
      {values.map((v) => (
        <option key={v} value={v}>
          {label(v)}
        </option>
      ))}
    </select>
  );
  const field = (id: string, label: string, control: ReactNode) => (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {control}
    </div>
  );
  const notice = problem !== null && problem !== 'name' ? problem : null;
  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4">
      {field(
        ids.name,
        t('overview.fullName'),
        <>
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
              {t('edit.nameRequired')}
            </p>
          ) : null}
        </>,
      )}
      {field(
        ids.customerCode,
        t('overview.customerCode'),
        <Input
          id={ids.customerCode}
          value={customerCode}
          maxLength={50}
          autoComplete="off"
          onChange={(event) => setCustomerCode(event.target.value)}
        />,
      )}
      {field(
        ids.birth,
        t('overview.birthDate'),
        <Input
          id={ids.birth}
          type="date"
          value={birthDate}
          onChange={(event) => setBirthDate(event.target.value)}
        />,
      )}
      {field(
        ids.gender,
        t('overview.gender'),
        select(ids.gender, gender, CUSTOMER_GENDERS, setGender, (v) => t(`gender.${v}`)),
      )}
      {field(
        ids.address,
        t('overview.address'),
        <Input
          id={ids.address}
          value={address}
          maxLength={ADDRESS_MAX}
          autoComplete="off"
          onChange={(event) => setAddress(event.target.value)}
        />,
      )}
      {field(
        ids.tier,
        t('overview.tier'),
        select(ids.tier, tier, CUSTOMER_TIERS, setTier, (v) => t(`tier.${v}`)),
      )}
      {field(
        ids.stage,
        t('overview.stage'),
        select(ids.stage, stage, CUSTOMER_STAGES, setStage, (v) => t(`stage.${v}`)),
      )}
      {fields.map((def) => (
        <CustomFieldInput
          key={def.id}
          def={def}
          value={raw[def.key] ?? ''}
          invalid={problem === 'fieldInvalid'}
          onChange={(value) => setRaw((current) => ({ ...current, [def.key]: value }))}
        />
      ))}
      {notice !== null ? (
        <Notice tone="danger" live>
          <p>{t(`edit.error.${notice}`)}</p>
          {notice === 'conflict' || notice === 'merged' ? (
            <Button
              variant="outline"
              className="mt-2"
              aria-disabled={reloading}
              onClick={() => void reload()}
            >
              {t('edit.reload')}
            </Button>
          ) : null}
        </Notice>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={onClose}>
          {t('edit.cancel')}
        </Button>
        <Button type="submit" aria-disabled={update.isPending}>
          {t('edit.save')}
        </Button>
      </div>
    </form>
  );
}
