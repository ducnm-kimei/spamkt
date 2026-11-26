'use client';
// S6-13e: step-by-step shell of the campaign creation wizard (one step per screen on every
// width). S6-13f: steps 3–4 and "Lưu nháp" (POST once, then PATCH with only the changes).
import Link from 'next/link';
import { useEffect, useId, useReducer, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { CAMPAIGN_ERROR_CODES, type SegmentPreviewDto } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';
import { useCampaignErrorText } from '@/lib/campaign/errors';
import { CAMPAIGN_PATH, useCreateCampaign, usePatchCampaign } from '@/lib/campaign/queries';
import { useCampaignSettings } from '@/lib/campaign/settings';
import {
  campaignBranches,
  canSaveDraft,
  createBody,
  draftStartsAt,
  emptyWizardDraft,
  nextStep,
  patchBody,
  prevStep,
  sendWindowOf,
  STEP_LABEL,
  stepErrors,
  WIZARD_STEPS,
  wizardReducer,
  type SavedCampaign,
  type WizardAction,
  type WizardDraft,
  type WizardStep,
} from '@/lib/campaign/wizard';
import { WizardStepAudience } from './wizard-step-audience';
import { WizardStepBasics } from './wizard-step-basics';
import { WizardStepContent } from './wizard-step-content';
import { WizardStepSchedule } from './wizard-step-schedule';

export const ACTIVE_STEPS: readonly WizardStep[] = ['loai', 'doi-tuong', 'noi-dung', 'lich'];

/** Errors of a step show once the user typed into it (content, schedule) or after Tiếp tục. */
const startedTyping = (s: WizardStep, d: WizardDraft) =>
  (s === 'noi-dung' && d.template !== '') ||
  (s === 'lich' && (d.startDate !== '' || d.startTime !== ''));

const savedOf = (dto: SavedCampaign): SavedCampaign => ({
  id: dto.id,
  version: dto.version,
  name: dto.name,
  segmentId: dto.segmentId,
  template: dto.template,
  startsAt: dto.startsAt,
});

export function CampaignWizard({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('campaign.wizard');
  const [draft, dispatchDraft] = useReducer(
    wizardReducer,
    campaignBranches(me)[0]?.id ?? '',
    emptyWizardDraft,
  );
  const [step, setStep] = useState<WizardStep>('loai');
  const [shown, setShown] = useState<ReadonlySet<WizardStep>>(new Set());
  // The last preview of step 2; step 3 takes its first sample name, the confirm step (S6-13g) more.
  const [preview, setPreview] = useState<SegmentPreviewDto | null>(null);
  const [saved, setSaved] = useState<SavedCampaign | null>(null);
  const [saveState, setSaveState] = useState<{ ok: true } | { ok: false; error: unknown } | null>(
    null,
  );
  const saving = useRef(false);
  // Counts the user's edits, so a save that settles after later typing does not claim "saved".
  const edits = useRef(0);
  const session = useAuthSession();
  // Any edit makes an earlier "Đã lưu nháp." / error notice stale.
  const dispatch = (action: WizardAction) => {
    edits.current += 1;
    setSaveState(null);
    dispatchDraft(action);
  };
  const create = useCreateCampaign();
  const patch = usePatchCampaign();
  const errorText = useCampaignErrorText();
  const hintId = useId();
  const canReadSettings = can(me, 'tenant.settings');
  const settings = useCampaignSettings(canReadSettings);
  const sendWindow = sendWindowOf(settings.data ?? null);
  const ctx = { nowMs: Date.now(), window: sendWindow };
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
  const errorsOf = (s: WizardStep) =>
    shown.has(s) || startedTyping(s, draft) ? stepErrors(s, draft, ctx) : [];
  const saveAllowed = canSaveDraft(draft, ctx);
  const branchName = me.branches.find((b) => b.id === draft.branchId)?.name ?? '';

  const saveDraft = () => {
    if (!saveAllowed || saving.current) return;
    const startsAt = draftStartsAt(draft, ctx);
    const body = saved === null ? null : patchBody(saved, draft, startsAt);
    if (saved !== null && body === null) {
      setSaveState({ ok: true });
      return;
    }
    saving.current = true;
    const editsAtStart = edits.current;
    setSaveState(null);
    const request =
      saved === null || body === null
        ? create.mutateAsync(createBody(draft, startsAt))
        : patch.mutateAsync({ id: saved.id, body });
    void request
      .then((dto) => {
        setSaved(savedOf(dto));
        if (edits.current === editsAtStart) setSaveState({ ok: true });
      })
      .catch((error: unknown) => {
        setSaveState({ ok: false, error });
        // Someone else changed the campaign: reload the server copy into both the saved state
        // (fresh version) and the draft (the unsaved edits are dropped), so the next Lưu nháp
        // cannot overwrite the colleague's change with stale values. If the user typed while the
        // reload was in flight, keep their text and the old saved copy (old version) instead: the
        // draft still holds stale fields, so the next Lưu nháp must hit 409 again and reload.
        // The conflict notice stays either way.
        if (
          saved !== null &&
          error instanceof ApiError &&
          error.code === CAMPAIGN_ERROR_CODES.VERSION_CONFLICT
        ) {
          const editsAtReload = edits.current;
          return unwrap(
            session.api().GET(CAMPAIGN_PATH, { params: { path: { id: saved.id } } }),
          ).then(
            (fresh) => {
              if (edits.current === editsAtReload) {
                const copy = savedOf(fresh);
                setSaved(copy);
                dispatchDraft({ type: 'load', saved: copy });
              }
              // Typing cleared the notice; the conflict still stands, so show it again.
              setSaveState({ ok: false, error });
            },
            () => undefined,
          );
        }
        return undefined;
      })
      .finally(() => {
        saving.current = false;
      });
  };

  const goNext = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (stepErrors(step, draft, ctx).length > 0) {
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
            <WizardStepBasics
              me={me}
              draft={draft}
              dispatch={dispatch}
              errors={errorsOf('loai')}
              locked={saved !== null || create.isPending || patch.isPending}
            />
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
          {step === 'noi-dung' ? (
            <WizardStepContent
              draft={draft}
              dispatch={dispatch}
              errors={errorsOf('noi-dung')}
              branchName={branchName}
              sampleName={preview?.sample?.[0]?.name ?? null}
            />
          ) : null}
          {step === 'lich' ? (
            <WizardStepSchedule
              draft={draft}
              dispatch={dispatch}
              errors={errorsOf('lich')}
              window={sendWindow}
              defaultWindow={!canReadSettings || settings.isError}
              nowMs={ctx.nowMs}
            />
          ) : null}
          {saveState?.ok === true && saved !== null ? (
            <Notice tone="info" live>
              <span>{t('draftSaved')}</span>{' '}
              <Link href={`/campaign/${saved.id}`} className="font-medium underline">
                {t('viewDraft')}
              </Link>
            </Notice>
          ) : null}
          {saveState?.ok === false ? (
            <Notice tone="danger" live>
              {errorText(saveState.error)}
            </Notice>
          ) : null}
          <div className="flex justify-between gap-2 border-t border-line pt-4 phone:sticky phone:bottom-0 phone:bg-surface phone:pb-4">
            <Button asChild variant="ghost">
              <Link href="/campaign">{t('cancel')}</Link>
            </Button>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                aria-disabled={!saveAllowed || undefined}
                aria-describedby={saveAllowed ? undefined : hintId}
                onClick={saveDraft}
              >
                {t('saveDraft')}
              </Button>
              {back === null ? null : (
                <Button variant="outline" onClick={() => setStep(back)}>
                  {t('prev')}
                </Button>
              )}
              {forward === null ? null : <Button type="submit">{t('next')}</Button>}
            </div>
          </div>
          {saveAllowed ? null : (
            <p id={hintId} className="text-sm text-ink-muted">
              {t('draftHint')}
            </p>
          )}
        </form>
      </Card>
    </div>
  );
}
