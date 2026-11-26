'use client';
// S6-13e: step-by-step shell of the campaign creation wizard (one step per screen on every
// width). Steps 1–2 for now; S6-13f/g widen ACTIVE_STEPS. Nothing is saved yet.
import Link from 'next/link';
import { useEffect, useReducer, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { SegmentPreviewDto } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import type { Me } from '@/lib/auth/use-me';
import {
  campaignBranches,
  emptyWizardDraft,
  nextStep,
  prevStep,
  sendWindowOf,
  STEP_LABEL,
  stepErrors,
  WIZARD_STEPS,
  wizardReducer,
  type WizardStep,
} from '@/lib/campaign/wizard';
import { WizardStepAudience } from './wizard-step-audience';
import { WizardStepBasics } from './wizard-step-basics';

export const ACTIVE_STEPS: readonly WizardStep[] = ['loai', 'doi-tuong'];

const wizardContext = () => ({ nowMs: Date.now(), window: sendWindowOf(null) });

export function CampaignWizard({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('campaign.wizard');
  const [draft, dispatch] = useReducer(
    wizardReducer,
    campaignBranches(me)[0]?.id ?? '',
    emptyWizardDraft,
  );
  const [step, setStep] = useState<WizardStep>('loai');
  const [shown, setShown] = useState<ReadonlySet<WizardStep>>(new Set());
  // The last preview of step 2; the confirm step (S6-13g) reads it.
  const [, setPreview] = useState<SegmentPreviewDto | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusedStep = useRef(step);

  // Focus the new step's heading after a move; not on the first render (StrictMode-safe).
  useEffect(() => {
    if (focusedStep.current === step) return;
    focusedStep.current = step;
    headingRef.current?.focus();
  }, [step]);

  const back = prevStep(step, ACTIVE_STEPS);
  const forward = nextStep(step, ACTIVE_STEPS);
  const current = WIZARD_STEPS.indexOf(step);
  const label = t(`steps.${STEP_LABEL[step]}`);
  const errorsOf = (s: WizardStep) => (shown.has(s) ? stepErrors(s, draft, wizardContext()) : []);

  const goNext = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (stepErrors(step, draft, wizardContext()).length > 0) {
      setShown((prev) => new Set(prev).add(step));
      return;
    }
    if (forward !== null) setStep(forward);
  };

  return (
    <div className="flex flex-col gap-4">
      <Button asChild variant="ghost" size="sm" className="self-start">
        <Link href="/campaign">← {t('back')}</Link>
      </Button>
      <Card className="mx-auto w-full max-w-3xl gap-5 px-[22px] phone:px-[18px]">
        <h1 className="text-xl font-semibold text-ink">{t('title')}</h1>
        <ol
          aria-label={t('stepsLabel')}
          className="flex flex-wrap gap-x-4 gap-y-1 text-sm phone:hidden"
        >
          {WIZARD_STEPS.map((s, i) => {
            const text = `${i + 1}. ${t(`steps.${STEP_LABEL[s]}`)}`;
            const canReturn = i < current && ACTIVE_STEPS.includes(s);
            return (
              <li
                key={s}
                aria-current={s === step ? 'step' : undefined}
                className={s === step ? 'font-semibold text-brand-deep' : 'text-ink-muted'}
              >
                {canReturn ? (
                  <button
                    type="button"
                    className="underline-offset-2 hover:underline"
                    onClick={() => setStep(s)}
                  >
                    {text}
                  </button>
                ) : (
                  text
                )}
              </li>
            );
          })}
        </ol>
        <p className="hidden text-sm text-ink-muted phone:block">
          {t('stepOf', { n: current + 1, total: WIZARD_STEPS.length, label })}
        </p>
        <form noValidate onSubmit={goNext} className="flex flex-col gap-5">
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="text-lg font-semibold text-ink focus-visible:outline-none"
          >
            {label}
          </h2>
          {step === 'loai' ? (
            <WizardStepBasics me={me} draft={draft} dispatch={dispatch} errors={errorsOf('loai')} />
          ) : null}
          {step === 'doi-tuong' ? (
            <WizardStepAudience
              me={me}
              draft={draft}
              dispatch={dispatch}
              errors={errorsOf('doi-tuong')}
              onPreview={setPreview}
            />
          ) : null}
          <div className="flex justify-between gap-2 border-t border-line pt-4 phone:sticky phone:bottom-0 phone:bg-surface phone:pb-4">
            <Button asChild variant="ghost">
              <Link href="/campaign">{t('cancel')}</Link>
            </Button>
            <div className="flex gap-2">
              {back === null ? null : (
                <Button variant="outline" onClick={() => setStep(back)}>
                  {t('prev')}
                </Button>
              )}
              {forward === null ? null : <Button type="submit">{t('next')}</Button>}
            </div>
          </div>
        </form>
      </Card>
    </div>
  );
}
