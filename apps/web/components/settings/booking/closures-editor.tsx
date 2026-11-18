'use client';
import { BOOKING_CLOSURES_MAX } from '@spamkt/shared';
import { useId, type ChangeEvent, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { HoursDraft } from '@/lib/booking/hours';
export function ClosuresEditor({
  value,
  onChange,
  invalid = false,
}: Readonly<{
  value: HoursDraft['closures'];
  onChange: (value: HoursDraft['closures']) => void;
  invalid?: boolean;
}>) {
  const t = useTranslations('settings.booking.hours');
  const booking = useTranslations('settings.booking');
  const update = (index: number, patch: Partial<HoursDraft['closures'][number]>) =>
    onChange(value.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  return (
    <fieldset className="flex min-w-0 flex-col gap-3">
      <legend className="mb-2 font-medium">{t('closures')}</legend>
      {value.map((row, index) => {
        const duplicate =
          !!row.date && value.some((other, i) => i !== index && other.date === row.date);
        const genericError = invalid ? booking('errors.invalid') : null;
        const error = duplicate ? t('errors.closureDuplicate') : genericError;
        return (
          <div
            key={index}
            className="flex min-w-0 flex-wrap items-end gap-3 rounded-control border border-line p-3"
          >
            <HoursInput
              label={`${t('closures')} ${index + 1}`}
              type="date"
              value={row.date}
              error={error}
              onValueChange={(date) => update(index, { date })}
            />
            <HoursInput
              label={`${t('reason')} ${index + 1}`}
              maxLength={200}
              value={row.reason ?? ''}
              error={genericError}
              onValueChange={(reason) => update(index, { reason: reason || null })}
            />
            <HoursAction
              label={`${t('removeClosure')} ${index + 1}`}
              onClick={() => onChange(value.filter((_, i) => i !== index))}
            />
          </div>
        );
      })}
      <HoursAction
        label={t('addClosure')}
        className="self-start"
        disabled={value.length >= BOOKING_CLOSURES_MAX}
        onClick={() => onChange([...value, { date: '', reason: null }])}
      />
    </fieldset>
  );
}

type HoursInputProps = Pick<
  ComponentProps<typeof Input>,
  'type' | 'value' | 'maxLength' | 'aria-invalid' | 'aria-describedby'
> & {
  label: string;
  error?: string | null;
  options?: readonly number[];
  onValueChange: (value: string) => void;
};
export function HoursInput({ label, error, options, onValueChange, ...props }: HoursInputProps) {
  const id = useId();
  const Control = options ? 'select' : Input;
  const onChange = (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    onValueChange(event.target.value);
  return (
    <div className="flex min-w-0 flex-1 basis-32 flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <Control
        id={id}
        aria-invalid={!!error}
        aria-describedby={error ? `${id}-error` : undefined}
        {...props}
        onChange={onChange}
        className="h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
      >
        {options?.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </Control>
      {error ? <FormError id={`${id}-error`}>{error}</FormError> : null}
    </div>
  );
}
type HoursActionProps = ComponentProps<typeof Button> & { label: string };
export const HoursAction = ({ label, ...props }: HoursActionProps) => (
  <Button variant="outline" {...props}>
    {label}
  </Button>
);
