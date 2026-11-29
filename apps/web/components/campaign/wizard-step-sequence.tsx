'use client';

import { useId, useLayoutEffect, useRef, type Dispatch } from 'react';
import { useTranslations } from 'use-intl';
import { CAMPAIGN_TEMPLATE_MAX, validateCampaignTemplate } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  addStep,
  dayDiagram,
  removeStep,
  setStep,
  stepDelay,
  type ContinuousDraft,
  type StepDraft,
} from '@/lib/campaign/continuous';
import { insertVariable, type WizardAction, type WizardError } from '@/lib/campaign/wizard';
import { cn } from '@/lib/utils';
import { FieldError } from './wizard-step-basics';

const VARIABLES = ['ten_khach', 'co_so', 'link_dat_lich'] as const;

export function WizardStepSequence({
  continuous,
  dispatch,
  errors,
}: Readonly<{
  continuous: ContinuousDraft;
  dispatch: Dispatch<WizardAction>;
  errors: readonly WizardError[];
}>) {
  const t = useTranslations('campaign.wizard');
  const id = useId();
  const refs = useRef<(HTMLTextAreaElement | null)[]>([]);
  const pendingFocus = useRef<number | null>(null);
  const { steps } = continuous;
  useLayoutEffect(() => {
    if (pendingFocus.current === null) return;
    refs.current[pendingFocus.current]?.focus();
    pendingFocus.current = null;
  }, [steps]);
  const update = (i: number, patch: Partial<StepDraft>) =>
    dispatch({ type: 'continuous', patch: { steps: setStep(steps, i, patch) } });
  const templateError = errors.find((e): e is Extract<WizardError, `template${string}`> =>
    e.startsWith('template'),
  );
  const content =
    continuous.kind === 'drip' ? steps : [steps[0] ?? { delayDays: '0', template: '' }];
  const firstInvalid = content.findIndex((s) => !validateCampaignTemplate(s.template).ok);
  const message = (step: StepDraft, i: number) => (
    <SequenceMessage
      step={step}
      onChange={(template) => update(i, { template })}
      error={i === firstInvalid ? templateError : undefined}
      textareaRef={(node) => {
        refs.current[i] = node;
      }}
    />
  );
  if (continuous.kind !== 'drip') return message(steps[0] ?? { delayDays: '0', template: '' }, 0);
  const diagram = dayDiagram(steps);
  const countError = errors.includes('stepDelay') && (steps.length < 2 || steps.length > 5);
  return (
    <div className="flex flex-col gap-4">
      <ol className="flex flex-col gap-4">
        {steps.map((step, i) => {
          const delayError = errors.includes('stepDelay') && stepDelay(step.delayDays) === null;
          const delayId = `${id}-delay-${i}`;
          return (
            <li key={i}>
              <Card>
                <CardHeader>
                  <CardTitle as="h3">{t('sequence.step', { n: i + 1 })}</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                  <div className="flex flex-col gap-1">
                    <label htmlFor={delayId} className="text-sm font-medium text-ink">
                      {t('sequence.after')}
                    </label>
                    <Input
                      id={delayId}
                      type="number"
                      min={0}
                      max={60}
                      step={1}
                      value={step.delayDays}
                      aria-invalid={delayError || undefined}
                      aria-describedby={delayError ? `${delayId}-error` : undefined}
                      onChange={(e) => update(i, { delayDays: e.target.value })}
                    />
                    <FieldError
                      id={`${delayId}-error`}
                      show={delayError}
                      text={t('errors.stepDelay')}
                    />
                  </div>
                  {message(step, i)}
                </CardContent>
                {steps.length > 2 ? (
                  <CardFooter>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        pendingFocus.current = Math.max(0, i - 1);
                        dispatch({ type: 'continuous', patch: { steps: removeStep(steps, i) } });
                      }}
                    >
                      {t('sequence.remove', { n: i + 1 })}
                    </Button>
                  </CardFooter>
                ) : null}
              </Card>
            </li>
          );
        })}
      </ol>
      <FieldError id={`${id}-count-error`} show={countError} text={t('errors.stepDelay')} />
      <Button
        type="button"
        variant="outline"
        className="self-start"
        aria-disabled={steps.length >= 5 || undefined}
        aria-describedby={`${id}-max`}
        onClick={() => {
          if (steps.length >= 5) return;
          pendingFocus.current = steps.length;
          dispatch({ type: 'continuous', patch: { steps: addStep(steps) } });
        }}
      >
        {t('sequence.add')}
      </Button>
      <p id={`${id}-max`} className="text-sm text-ink-muted">
        {t('sequence.maxSteps')}
      </p>
      {diagram === null ? null : (
        <ol
          aria-label={t('sequence.diagram')}
          className="flex flex-wrap gap-2 text-sm text-ink phone:flex-col"
        >
          {diagram.map(({ no, day }) => (
            <li key={no} className="flex items-center gap-2">
              {no > 1 ? <span aria-hidden="true">→</span> : null}
              <span>{t('sequence.day', { day, n: no })}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function SequenceMessage({
  step,
  onChange,
  error,
  textareaRef,
}: Readonly<{
  step: StepDraft;
  onChange: (template: string) => void;
  error: Extract<WizardError, `template${string}`> | undefined;
  textareaRef: (node: HTMLTextAreaElement | null) => void;
}>) {
  const t = useTranslations('campaign.wizard');
  const id = useId();
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    if (caret === null) return;
    pendingCaret.current = null;
    ref.current?.focus();
    ref.current?.setSelectionRange(caret, caret);
  }, [step.template]);
  const insert = (variable: (typeof VARIABLES)[number]) => {
    const at = ref.current?.selectionStart ?? step.template.length;
    const result = insertVariable(step.template, at, ref.current?.selectionEnd ?? at, variable);
    pendingCaret.current = result.caret;
    onChange(result.text);
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="text-sm font-medium text-ink">
          {t('content')}
        </label>
        <textarea
          ref={(node) => {
            ref.current = node;
            textareaRef(node);
          }}
          id={id}
          rows={6}
          value={step.template}
          aria-invalid={error !== undefined || undefined}
          aria-describedby={`${id}-count${error ? ` ${id}-error` : ''}`}
          onChange={(e) => onChange(e.target.value)}
          className={cn(
            'w-full rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink',
            'focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand',
            'aria-invalid:border-2 aria-invalid:border-danger pointer-fine:text-sm',
          )}
        />
        <p id={`${id}-count`} className="self-end text-sm text-ink-muted">
          {t('count', { n: [...step.template].length, max: CAMPAIGN_TEMPLATE_MAX })}
        </p>
        {error ? <FieldError id={`${id}-error`} show text={t(`errors.${error}`)} /> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {VARIABLES.map((v) => (
          <Button key={v} type="button" variant="outline" size="sm" onClick={() => insert(v)}>
            {t(`insert.${v}`)}
          </Button>
        ))}
      </div>
      <p className="text-sm text-ink-muted">{t('noImage')}</p>
    </div>
  );
}
