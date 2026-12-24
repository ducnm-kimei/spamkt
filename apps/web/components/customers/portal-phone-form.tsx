'use client';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { CUSTOMER_ERROR_CODES } from '@spamkt/shared';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { ApiError } from '@/lib/api/client';
import { PORTAL_STAFF_KEYS } from '@/lib/customers/portal';
import { usePhoneIdentity } from '@/lib/customers/queries';

export function PortalPhoneForm({
  customerId,
  canEdit,
  onSaved,
}: Readonly<{ customerId: string; canEdit: boolean; onSaved: () => void }>) {
  const t = useTranslations('customerPortalStaff');
  const client = useQueryClient();
  const mutation = usePhoneIdentity(customerId, customerId);
  const inputId = useId();
  const hintId = useId();
  const [value, setValue] = useState('');
  const [error, setError] = useState<'exists' | 'invalid' | 'generic' | null>(null);

  if (!canEdit) return <Notice tone="warning">{t('phoneForm.needEdit')}</Notice>;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const phone = value.trim();
    if (phone === '' || mutation.isPending) return;
    setError(null);
    mutation.mutate(
      { kind: 'add', phone },
      {
        onSuccess: async () => {
          setValue('');
          await client.invalidateQueries({ queryKey: PORTAL_STAFF_KEYS.status(customerId) });
          onSaved();
        },
        onError: (failure) => {
          if (failure instanceof ApiError && failure.code === CUSTOMER_ERROR_CODES.PHONE_EXISTS) {
            setError('exists');
          } else if (failure instanceof ApiError && failure.status === 400) setError('invalid');
          else setError('generic');
        },
      },
    );
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <Notice tone="info">{t('phoneForm.empty')}</Notice>
      <label htmlFor={inputId} className="text-sm font-medium">
        {t('phoneForm.label')}
      </label>
      <Input
        id={inputId}
        inputMode="tel"
        autoComplete="off"
        value={value}
        aria-describedby={hintId}
        aria-invalid={error === 'invalid' || error === 'exists' ? true : undefined}
        onChange={(event) => setValue(event.target.value)}
      />
      <p id={hintId} className="text-sm text-ink-muted">
        {t('phoneForm.hint')}
      </p>
      {error ? (
        <FormError id="portal-phone-error">
          {error === 'generic' ? t('errors.generic') : t(`phoneForm.${error}`)}
        </FormError>
      ) : null}
      <Button type="submit" aria-disabled={mutation.isPending}>
        {t('phoneForm.save')}
      </Button>
    </form>
  );
}
