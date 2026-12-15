'use client';

import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Input } from '@/components/ui/input';

export function ExactTimeField({
  value,
  onChange,
}: Readonly<{ value: string; onChange: (value: string) => void }>) {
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
        aria-describedby={hintId}
      />
      <p id={hintId} className="text-sm text-ink-muted">
        {t('hint')}
      </p>
    </div>
  );
}
