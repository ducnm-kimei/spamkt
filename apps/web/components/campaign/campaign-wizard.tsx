'use client';
// Six-step wizard; saving and confirming share one lock and draft persistence flow.
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useReducer, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CAMPAIGN_ERROR_CODES,
  CAMPAIGN_SETTINGS_DEFAULTS,
  type CampaignEligibilityPreviewDto,
  type SegmentPreviewDto,
} from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';
import {
  eligibilityBody,
  serverFieldError,
  type ServerFieldError,
} from '@/lib/campaign/continuous';
import { campaignErrorKey, useCampaignErrorText } from '@/lib/campaign/errors';
import { useCampaignImageUrl, useObjectUrl, useUploadCampaignImage } from '@/lib/campaign/image';
import type { Campaign } from '@/lib/campaign/model';
import {
  CAMPAIGN_PATH,
  useCampaignAction,
  useCreateCampaign,
  usePatchCampaign,
} from '@/lib/campaign/queries';
import { SEGMENTS_KEY, useSegmentList } from '@/lib/campaign/segment-queries';
import { useCampaignSettings } from '@/lib/campaign/settings';
import {
  audienceOptionsOf,
  campaignBranches,
  canSaveDraft,
  confirmMode,
  createCampaignBody,
  draftFromCampaign,
  draftStartsAt,
  emptyWizardDraft,
  firstInvalidStep,
  imageChange,
  nextStep,
  patchCampaignBody,
  prevStep,
  previewMessage,
  savedFromCampaign,
  sendWindowOf,
  STEP_LABEL,
  stepErrors,
  startsAtIso,
  WIZARD_STEPS,
  wizardReducer,
  type SavedCampaign,
  type WizardAction,
  type WizardDraft,
  type WizardStep,
} from '@/lib/campaign/wizard';
import { WizardStepAudience } from './wizard-step-audience';
import { FieldError, WizardStepBasics } from './wizard-step-basics';
import { WizardStepContent } from './wizard-step-content';
import { WizardStepConfirm } from './wizard-step-confirm';
import { WizardStepEndDate } from './wizard-step-end-date';
import { WizardStepEligibility } from './wizard-step-eligibility';
import { WizardStepSchedule } from './wizard-step-schedule';
import { WizardStepSequence } from './wizard-step-sequence';

export const ACTIVE_STEPS = WIZARD_STEPS;

/** Errors of a step show once the user typed into it (content, schedule) or after Tiếp tục. */
const startedTyping = (s: WizardStep, d: WizardDraft) =>
  (s === 'noi-dung' &&
    (d.continuous ? d.continuous.steps.some((step) => step.template !== '') : d.template !== '')) ||
  (s === 'lich' &&
    (d.continuous ? d.continuous.endDate !== '' : d.startDate !== '' || d.startTime !== ''));

export function CampaignWizard({
  me,
  initial,
  start,
}: Readonly<{ me: Me; initial?: Campaign; start?: WizardDraft }>) {
  const t = useTranslations('campaign.wizard');
  const [draft, dispatchDraft] = useReducer(wizardReducer, initial, (c) =>
    c ? draftFromCampaign(c) : (start ?? emptyWizardDraft(campaignBranches(me)[0]?.id ?? '')),
  );
  const [step, setStep] = useState<WizardStep>('loai');
  const [shown, setShown] = useState<ReadonlySet<WizardStep>>(new Set());
  const [eligibility, setEligibility] = useState<{
    key: string;
    dto: CampaignEligibilityPreviewDto;
  } | null>(null);
  const [fieldError, setFieldError] = useState<ServerFieldError | null>(null);
  // A request's callback captures the segment/account IDs that its result belongs to.
  const [previewResult, setPreviewResult] = useState<{
    segmentId: string;
    channelAccountId: string;
    options: string;
    dto: SegmentPreviewDto;
  } | null>(null);
  const preview =
    previewResult?.segmentId === draft.segmentId &&
    previewResult.channelAccountId === draft.channelAccountId &&
    previewResult.options === JSON.stringify(audienceOptionsOf(draft))
      ? previewResult.dto
      : null;
  const [saved, setSaved] = useState<SavedCampaign | null>(() =>
    initial ? savedFromCampaign(initial) : null,
  );
  const resubmit = initial?.status === 'paused' || initial?.status === 'auto_paused';
  const [busy, setBusy] = useState<'draft' | 'confirm' | null>(null);
  const [saveState, setSaveState] = useState<{ ok: true } | { ok: false; error: unknown } | null>(
    null,
  );
  const saving = useRef<'draft' | 'confirm' | null>(null);
  const enteredStepAt = useRef(Number.NEGATIVE_INFINITY);
  // Counts the user's edits, so a save that settles after later typing does not claim "saved".
  const edits = useRef(0);
  const session = useAuthSession();
  const router = useRouter();
  // Any edit makes an earlier "Đã lưu nháp." / error notice stale.
  const dispatch = (action: WizardAction) => {
    edits.current += 1;
    setSaveState(null);
    setFieldError(null);
    dispatchDraft(action);
  };
  const create = useCreateCampaign();
  const patch = usePatchCampaign();
  const upload = useUploadCampaignImage();
  const picked = useObjectUrl(draft.image);
  const keepsStored = draft.image === undefined && saved?.hasImage === true;
  const { url: storedUrl } = useCampaignImageUrl(saved?.id, saved?.version ?? 0, keepsStored);
  const imageUrl = draft.continuous ? null : (picked ?? storedUrl);
  const hasImage = draft.image ? true : keepsStored;
  const errorText = useCampaignErrorText();
  const hintId = useId();
  const canReadSettings = can(me, 'tenant.settings');
  const settings = useCampaignSettings(canReadSettings);
  const mode = confirmMode(me, settings.data ?? null, draft.branchId);
  const action = useCampaignAction(mode);
  const sendWindow = sendWindowOf(settings.data ?? null);
  const ctx = { nowMs: Date.now(), window: sendWindow };
  const client = useQueryClient();
  const editing = initial !== undefined;
  useEffect(() => {
    if (!editing) return;
    // Audience and confirmation mount their own observers of this shared list. Once it fails,
    // entering another step must not restart it; explicit refresh still works. Restore on exit.
    const key = [...SEGMENTS_KEY, 'list', 'active'];
    const previous = client.getQueryDefaults(key);
    const onMount = previous.refetchOnMount ?? client.getDefaultOptions().queries?.refetchOnMount;
    client.setQueryDefaults(key, {
      ...previous,
      retryOnMount: false,
      refetchOnMount: (query) => {
        if (query.state.status === 'error') return false;
        return typeof onMount === 'function' ? onMount(query) : (onMount ?? true);
      },
    });
    return () => {
      client.setQueryDefaults(key, previous);
    };
  }, [client, editing]);
  const segments = useSegmentList('active', !!initial || step === 'doi-tuong');
  const segmentAvailable = segments.data?.pages.some((page) =>
    page.items.some(
      (s) => s.id === draft.segmentId && (s.branchId === draft.branchId || s.branchId === null),
    ),
  );
  const { hasNextPage, isFetching, isError, fetchNextPage } = segments;
  const findSavedSegment = initial !== undefined && !segmentAvailable;
  useEffect(() => {
    if (findSavedSegment && hasNextPage && !isFetching && !isError)
      void fetchNextPage({ cancelRefetch: false });
  }, [findSavedSegment, hasNextPage, isFetching, isError, fetchNextPage]);
  // Only a successful, complete lookup proves the saved segment is unavailable.
  const segmentUnavailable = segments.isSuccess && !isFetching && !hasNextPage && !segmentAvailable;
  const checkedDraft = initial && segmentUnavailable ? { ...draft, segmentId: '' } : draft;
  const eligibilityKey = JSON.stringify(eligibilityBody(checkedDraft));
  const audienceCount =
    eligibility?.key === eligibilityKey ? eligibility.dto.afterExclusions : null;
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
    shown.has(s) || startedTyping(s, checkedDraft) ? stepErrors(s, checkedDraft, ctx) : [];
  const saveAllowed = canSaveDraft(checkedDraft, ctx);
  const branchName = me.branches.find((b) => b.id === draft.branchId)?.name ?? '';
  const goTo = (target: WizardStep) => {
    if (saving.current === 'confirm' || target === step) return;
    enteredStepAt.current = Date.now();
    setStep(target);
  };

  const saveDraft = async (intent: 'draft' | 'confirm') => {
    if (saving.current || (resubmit && intent === 'draft')) return;
    setFieldError(null);
    const context = { ...ctx, nowMs: Date.now() };
    if (intent === 'confirm') {
      const invalid = firstInvalidStep(checkedDraft, context, 'xac-nhan');
      if (invalid !== null) {
        goTo(invalid);
        setShown((prev) => new Set(prev).add(invalid));
        return;
      }
    } else if (!canSaveDraft(checkedDraft, context)) return;
    const startsAt =
      intent === 'confirm'
        ? startsAtIso(draft.startDate, draft.startTime)
        : draftStartsAt(draft, context);
    const change = imageChange(draft, saved);
    const changed =
      saved === null || change !== undefined || patchCampaignBody(saved, draft, startsAt) !== null;
    saving.current = intent;
    setBusy(intent);
    const editsAtStart = edits.current;
    let persisted = saved;
    let navigating = false;
    setSaveState(null);
    try {
      if (changed) {
        // The image goes up first; create or patch then attaches it together with the text.
        const imageId = change
          ? (await upload.mutateAsync({ branchId: draft.branchId, file: change })).imageId
          : change;
        const body = saved === null ? null : patchCampaignBody(saved, draft, startsAt, imageId);
        const dto =
          saved !== null && body !== null
            ? await patch.mutateAsync({ id: saved.id, body })
            : await create.mutateAsync(createCampaignBody(draft, startsAt, imageId));
        persisted = savedFromCampaign(dto);
        setSaved(persisted);
        dispatchDraft({ type: 'imageSaved', image: draft.image });
      }
      if (edits.current !== editsAtStart) return;
      if (intent === 'confirm' && persisted !== null) {
        if (!resubmit) await action.mutateAsync({ id: persisted.id, version: persisted.version });
        router.push(`/campaign/${persisted.id}`);
        navigating = true;
      } else setSaveState({ ok: true });
    } catch (error: unknown) {
      setSaveState({ ok: false, error });
      const routed = serverFieldError(error);
      if (routed !== null) {
        setFieldError(routed);
        enteredStepAt.current = Date.now();
        setStep(routed.step);
      }
      // Reload conflicts from PATCH or the action, including a just-created draft. Never chain
      // another action: the user must see the fresh content and click again. If they type during
      // the reload, keep their text AND the old version so stale fields cannot overwrite it.
      if (
        persisted !== null &&
        error instanceof ApiError &&
        error.code === CAMPAIGN_ERROR_CODES.VERSION_CONFLICT
      ) {
        const editsAtReload = edits.current;
        await unwrap(
          session.api().GET(CAMPAIGN_PATH, { params: { path: { id: persisted.id } } }),
        ).then(
          (fresh) => {
            if (edits.current === editsAtReload) {
              const copy = savedFromCampaign(fresh);
              setSaved(copy);
              dispatchDraft({ type: 'load', saved: copy });
            }
            setSaveState({ ok: false, error });
          },
          () => undefined,
        );
      }
    } finally {
      if (!navigating) {
        saving.current = null;
        setBusy(null);
      }
    }
  };

  const goNext = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // Touch browsers may report detail=1 for both taps. Protect forward moves and confirmation
    // with the time the step was entered, including keyboard form submission.
    if (saving.current || Date.now() - enteredStepAt.current < 500) return;
    if (step === 'xac-nhan') {
      void saveDraft('confirm');
      return;
    }
    if (stepErrors(step, checkedDraft, ctx).length > 0) {
      setShown((prev) => new Set(prev).add(step));
      return;
    }
    if (forward !== null) goTo(forward);
  };

  return (
    <div className="flex flex-col gap-4">
      <Button asChild variant="ghost" size="sm" className="self-start">
        <Link href={initial ? `/campaign/${initial.id}` : '/campaign'}>← {t('back')}</Link>
      </Button>
      <Card className="mx-auto w-full max-w-3xl gap-5 px-[22px] phone:px-[18px]">
        <h1 className="text-xl font-semibold text-ink">{t(initial ? 'editTitle' : 'title')}</h1>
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
                    aria-disabled={busy === 'confirm' || undefined}
                    onClick={() => goTo(s)}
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
              locked={saved !== null || busy !== null}
            />
          ) : null}
          {step === 'doi-tuong' ? (
            <WizardStepAudience
              me={me}
              draft={draft}
              dispatch={dispatch}
              errors={errorsOf('doi-tuong')}
              optional={
                draft.continuous !== undefined && draft.continuous.triggerType !== 'segment_entry'
              }
              preview={
                draft.continuous ? (
                  <WizardStepEligibility
                    draft={checkedDraft}
                    onResult={(key, dto) => setEligibility({ key, dto })}
                  />
                ) : undefined
              }
              onPreview={(dto) =>
                setPreviewResult({
                  segmentId: draft.segmentId,
                  channelAccountId: draft.channelAccountId,
                  options: JSON.stringify(audienceOptionsOf(draft)),
                  dto,
                })
              }
            />
          ) : null}
          {step === 'noi-dung' ? (
            draft.continuous ? (
              <WizardStepSequence
                continuous={draft.continuous}
                dispatch={dispatch}
                errors={errorsOf('noi-dung')}
              />
            ) : (
              <WizardStepContent
                draft={draft}
                dispatch={dispatch}
                errors={errorsOf('noi-dung')}
                branchName={branchName}
                sampleName={preview?.sample?.[0]?.greetingName ?? null}
                imageUrl={imageUrl}
                hasImage={hasImage}
              />
            )
          ) : null}
          {step === 'lich' ? (
            draft.continuous ? (
              <WizardStepEndDate
                continuous={draft.continuous}
                dispatch={dispatch}
                errors={errorsOf('lich')}
                nowMs={ctx.nowMs}
              />
            ) : (
              <WizardStepSchedule
                draft={draft}
                dispatch={dispatch}
                errors={errorsOf('lich')}
                window={sendWindow}
                defaultWindow={!canReadSettings || settings.isError}
                nowMs={ctx.nowMs}
              />
            )
          ) : null}
          {step === 'xac-nhan' ? (
            <WizardStepConfirm
              me={me}
              draft={draft}
              preview={preview}
              audienceCount={audienceCount}
              branchName={branchName}
              nowMs={ctx.nowMs}
              rules={settings.data ?? CAMPAIGN_SETTINGS_DEFAULTS}
              rulesAreDefault={!settings.data || !canReadSettings || settings.isError}
              startsAt={startsAtIso(draft.startDate, draft.startTime)}
              imageUrl={imageUrl}
              message={previewMessage(draft.template, {
                customerName: preview?.sample?.[0]?.greetingName ?? null,
                branchName,
                linkLabel: t('linkLabel'),
              })}
            />
          ) : null}
          {fieldError?.step === step ? (
            <FieldError
              id={`${hintId}-server-error`}
              show
              text={t(`serverErrors.${fieldError.key}`)}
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
          {saveState?.ok === false && (fieldError === null || saved !== null) ? (
            <Notice tone="danger" live>
              {fieldError === null ? errorText(saveState.error) : null}
              {campaignErrorKey(saveState.error) === 'channelUnavailable' &&
              can(me, 'channel.view') ? (
                <Link href="/cai-dat/kenh-zalo" className="ml-2 font-medium underline">
                  {t('connect')}
                </Link>
              ) : null}
              {saved !== null ? (
                <p className="mt-2">
                  {t('draftKept')}{' '}
                  <Link href={`/campaign/${saved.id}`} className="font-medium underline">
                    {t('viewDraft')}
                  </Link>
                </p>
              ) : null}
            </Notice>
          ) : null}
          <div className="flex justify-between gap-2 border-t border-line pt-4 phone:sticky phone:bottom-0 phone:bg-surface phone:pb-4">
            <Button asChild variant="ghost">
              <Link href={initial ? `/campaign/${initial.id}` : '/campaign'}>{t('cancel')}</Link>
            </Button>
            <div className="flex flex-wrap justify-end gap-2">
              {resubmit ? null : (
                <Button
                  type="button"
                  variant="outline"
                  aria-disabled={!saveAllowed || busy !== null || undefined}
                  aria-describedby={saveAllowed ? undefined : hintId}
                  onClick={() => void saveDraft('draft')}
                >
                  {t('saveDraft')}
                </Button>
              )}
              {back === null ? null : (
                <Button
                  variant="outline"
                  aria-disabled={busy === 'confirm' || undefined}
                  onClick={() => goTo(back)}
                >
                  {t('prev')}
                </Button>
              )}
              {step === 'xac-nhan' ? (
                <Button
                  key="confirm"
                  type="submit"
                  aria-disabled={busy !== null || undefined}
                  onClick={(event) => {
                    if (event.detail > 1) event.preventDefault();
                  }}
                >
                  {t(resubmit ? 'resubmit' : mode)}
                </Button>
              ) : forward === null ? null : (
                <Button key="next" type="submit">
                  {t('next')}
                </Button>
              )}
            </div>
          </div>
          {saveAllowed || resubmit ? null : (
            <p id={hintId} className="text-sm text-ink-muted">
              {t(draft.continuous ? 'draftHintContinuous' : 'draftHint')}
            </p>
          )}
        </form>
      </Card>
    </div>
  );
}
