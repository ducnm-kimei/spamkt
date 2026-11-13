'use client';
// S3-18d; US-CUS-03; brainstorm §3.6; invariants 2, 7: one input per custom field definition. The
// raw string is typed by `customFieldValue` (lib/customers/model.ts); nothing is stored here.
import type { CustomerFieldDef } from '@spamkt/shared';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Input } from '@/components/ui/input';

export const SELECT_CLASS =
  'h-11 w-full rounded-control border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm aria-invalid:border-2 aria-invalid:border-danger';

export function CustomFieldInput({
  def,
  value,
  invalid,
  onChange,
}: Readonly<{
  def: CustomerFieldDef;
  value: string;
  invalid: boolean;
  onChange: (value: string) => void;
}>) {
  const t = useTranslations('customers.edit');
  const id = useId();
  if (def.type === 'boolean') {
    return (
      <label htmlFor={id} className="flex min-h-11 items-center gap-3 text-sm font-medium">
        <input
          id={id}
          type="checkbox"
          className="size-5 accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          checked={value === 'true'}
          onChange={(event) => onChange(event.target.checked ? 'true' : 'false')}
        />
        {def.label}
      </label>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {def.label}
      </label>
      {def.type === 'select' ? (
        <select
          id={id}
          value={value}
          aria-invalid={invalid}
          className={SELECT_CLASS}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">{t('noValue')}</option>
          {(def.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : (
        <Input
          id={id}
          type={def.type === 'date' ? 'date' : 'text'}
          inputMode={def.type === 'number' ? 'decimal' : undefined}
          autoComplete="off"
          value={value}
          aria-invalid={invalid}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </div>
  );
}
