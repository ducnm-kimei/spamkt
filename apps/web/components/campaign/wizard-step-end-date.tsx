'use client';

import { useId, type Dispatch } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import {
  daysLeft,
  endDateBounds,
  endDateError,
  type ContinuousDraft,
} from '@/lib/campaign/continuous';
import type { WizardAction, WizardError } from '@/lib/campaign/wizard';
import { FieldError } from './wizard-step-basics';

export function WizardStepEndDate({
  continuous,
  dispatch,
  errors,
  nowMs,
}: Readonly<{
  continuous: ContinuousDraft;
  dispatch: Dispatch<WizardAction>;
  errors: readonly WizardError[];
  nowMs: number;
}>) {
  const t = useTranslations('campaign.wizard');
  const id = useId();
  const bounds = endDateBounds(nowMs);
  const dateErrors = errors.filter((e): e is Extract<WizardError, `end${string}`> =>
    e.startsWith('end'),
  );
  const valid = endDateError(continuous.endDate, nowMs) === null;
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {t('endDate')}
      </label>
      <Input
        id={id}
        type="date"
        min={bounds.min}
        max={bounds.max}
        value={continuous.endDate}
        aria-invalid={dateErrors.length > 0 || undefined}
        aria-describedby={[`${id}-note`, ...dateErrors.map((e) => `${id}-${e}`)].join(' ')}
        onChange={(e) => dispatch({ type: 'continuous', patch: { endDate: e.target.value } })}
      />
      {dateErrors.map((error) => (
        <FieldError key={error} id={`${id}-${error}`} show text={t(`errors.${error}`)} />
      ))}
      {valid ? (
        <div>
          <Badge>{t('endDaysLeft', { n: daysLeft(continuous.endDate, nowMs) })}</Badge>
        </div>
      ) : null}
      <p id={`${id}-note`} className="text-sm text-ink-muted">
        {t('endNote')}
      </p>
    </div>
  );
}
