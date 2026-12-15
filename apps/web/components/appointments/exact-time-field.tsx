'use client';

import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Input } from '@/components/ui/input';

export function ExactTimeField({
  value,
  onChange,
  errorId,
  invalid = false,
}: Readonly<{
  value: string;
  onChange: (value: string) => void;
  errorId?: string;
  invalid?: boolean;
}>) {
  const id = useId();
  const hintId = `${id}-hint`;
  const t = useTranslations('appointments.form.exactTime');
  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {t('label')}
      </label>
      <Input
        id={id}
        type="time"
        step={60}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-describedby={errorId ? `${hintId} ${errorId}` : hintId}
        aria-invalid={invalid || undefined}
      />
      <p id={hintId} className="text-sm text-ink-muted">
        {t('hint')}
      </p>
    </div>
  );
}
