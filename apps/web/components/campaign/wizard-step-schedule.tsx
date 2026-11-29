'use client';
// S6-13f: wizard step 4. Start date and a time inside the send window, both Asia/Ho_Chi_Minh;
// the server still rejects a start outside the window (422).
import { useId, type Dispatch } from 'react';
import { useTranslations } from 'use-intl';
import { Input } from '@/components/ui/input';
import {
  localToday,
  timeOptions,
  type SendWindow,
  type WizardAction,
  type WizardDraft,
  type WizardError,
} from '@/lib/campaign/wizard';
import { SEGMENT_SELECT } from './segment-filter-fields';
import { FieldError } from './wizard-step-basics';

export function WizardStepSchedule({
  draft,
  dispatch,
  errors,
  window: sendWindow,
  defaultWindow,
  nowMs,
}: Readonly<{
  draft: WizardDraft;
  dispatch: Dispatch<WizardAction>;
  errors: readonly WizardError[];
  window: SendWindow;
  defaultWindow: boolean;
  nowMs: number;
}>) {
  const t = useTranslations('campaign.wizard');
  const id = useId();
  const options = timeOptions(sendWindow);
  const scheduleErrors = errors.filter((e): e is Extract<WizardError, `start${string}`> =>
    e.startsWith('start'),
  );
  const describedBy =
    scheduleErrors.length > 0 ? scheduleErrors.map((e) => `${id}-${e}`).join(' ') : undefined;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-date`} className="text-sm font-medium text-ink">
            {t('startDate')}
          </label>
          <Input
            id={`${id}-date`}
            type="date"
            min={localToday(nowMs)}
            value={draft.startDate}
            aria-invalid={scheduleErrors.length > 0 || undefined}
            aria-describedby={describedBy}
            onChange={(e) => dispatch({ type: 'set', patch: { startDate: e.target.value } })}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-time`} className="text-sm font-medium text-ink">
            {t('startTime')}
          </label>
          <select
            id={`${id}-time`}
            className={SEGMENT_SELECT}
            value={options.includes(draft.startTime) ? draft.startTime : ''}
            aria-invalid={scheduleErrors.length > 0 || undefined}
            aria-describedby={describedBy}
            onChange={(e) => dispatch({ type: 'set', patch: { startTime: e.target.value } })}
          >
            <option value="">{t('timePlaceholder')}</option>
            {options.map((time) => (
              <option key={time} value={time}>
                {time}
              </option>
            ))}
          </select>
        </div>
      </div>
      {scheduleErrors.map((e) => (
        <FieldError key={e} id={`${id}-${e}`} show text={t(`errors.${e}`)} />
      ))}
      <p className="text-sm text-ink-muted">
        {t('windowNote', { start: sendWindow.start, end: sendWindow.end })}
      </p>
      {defaultWindow ? <p className="text-sm text-ink-muted">{t('windowDefault')}</p> : null}
    </div>
  );
}
