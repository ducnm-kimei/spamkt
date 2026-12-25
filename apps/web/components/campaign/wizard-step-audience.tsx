'use client';
// S6-13e: wizard step 2. A segment of the chosen branch (or tenant-wide) and its preview from the
// chosen Zalo account; the server computes every count.
import Link from 'next/link';
import { useId, useState, type Dispatch, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { parseSegmentFilter, type SegmentPreviewDto } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import type { Me } from '@/lib/auth/use-me';
import { useCampaignErrorText } from '@/lib/campaign/errors';
import { AUDIENCE_PRESETS, findAudienceSegment } from '@/lib/campaign/presets';
import { useCreateSegment, useSegmentList } from '@/lib/campaign/segment-queries';
import type { WizardAction, WizardDraft, WizardError } from '@/lib/campaign/wizard';
import { SEGMENT_SELECT } from './segment-filter-fields';
import { WizardAudienceOptions } from './wizard-audience-options';
import { SegmentPreview } from './segment-preview';
import { FieldError } from './wizard-step-basics';

export function WizardStepAudience({
  me,
  draft,
  dispatch,
  errors,
  onPreview,
  optional = false,
  preview,
}: Readonly<{
  me: Me;
  draft: WizardDraft;
  dispatch: Dispatch<WizardAction>;
  errors: readonly WizardError[];
  onPreview: (dto: SegmentPreviewDto) => void;
  optional?: boolean;
  preview?: ReactNode;
}>) {
  const t = useTranslations('campaign');
  const errorText = useCampaignErrorText();
  const id = useId();
  const list = useSegmentList('active');
  const invalid = errors.includes('segment');
  const usable = (list.data?.pages ?? [])
    .flatMap((page) => page.items)
    .filter((s) => s.branchId === draft.branchId || s.branchId === null);
  const chosen = usable.find((s) => s.id === draft.segmentId);
  const createSegment = useCreateSegment();
  const [pickError, setPickError] = useState<unknown>(null);
  // S17-02: ready-made audiences exist for a one-off send only; the others take their audience
  // from the trigger. Find the branch's saved segment, else create it once.
  const showPresets = draft.continuous === undefined && list.isSuccess && !list.isError;
  const pickPreset = async (preset: (typeof AUDIENCE_PRESETS)[number]) => {
    if (createSegment.isPending) return;
    setPickError(null);
    const existing = findAudienceSegment(usable, preset.name, draft.branchId);
    if (existing) return dispatch({ type: 'set', patch: { segmentId: existing.id } });
    try {
      const made = await createSegment.mutateAsync({
        name: preset.name,
        branchId: draft.branchId,
        filter: preset.filter,
      });
      dispatch({ type: 'set', patch: { segmentId: made.id } });
    } catch (error: unknown) {
      setPickError(error);
    }
  };

  let field: ReactNode;
  if (list.isPending) field = <Skeleton className="h-11" />;
  else if (list.isError)
    field = (
      <Notice tone="danger" live>
        {errorText(list.error)}
      </Notice>
    );
  else if (!optional && usable.length === 0 && !list.hasNextPage)
    field = <Notice>{t('wizard.noSegment')}</Notice>;
  else
    field = (
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="text-sm font-medium text-ink">
          {t('wizard.segment')}
        </label>
        <select
          id={id}
          className={SEGMENT_SELECT}
          value={chosen?.id ?? ''}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${id}-error` : undefined}
          onChange={(e) => dispatch({ type: 'set', patch: { segmentId: e.target.value } })}
        >
          <option value="" disabled={!optional}>
            {t(optional ? 'wizard.segmentNone' : 'wizard.segmentPlaceholder')}
          </option>
          {usable.map((s) => (
            <option key={s.id} value={s.id}>
              {s.branchId === null ? `${s.name} · ${t('segment.tenantWide')}` : s.name}
            </option>
          ))}
        </select>
      </div>
    );
  const parsed =
    chosen === undefined ? null : parseSegmentFilter(chosen.filterVersion, chosen.filter);
  const lists =
    parsed?.ok === true
      ? {
          include: parsed.filter.includeCustomerIds?.length ?? 0,
          exclude: parsed.filter.excludeCustomerIds?.length ?? 0,
        }
      : null;
  const onlyIncluded = parsed?.ok === true && parsed.filter.onlyIncluded === true;

  return (
    <div className="flex flex-col gap-4">
      {showPresets ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-medium text-ink">
            {t('wizard.audienceQuestion')}
          </legend>
          <div className="flex flex-wrap gap-2">
            {AUDIENCE_PRESETS.map((preset) => (
              <Button
                key={preset.key}
                variant={chosen?.name === preset.name ? 'default' : 'outline'}
                size="sm"
                aria-pressed={chosen?.name === preset.name}
                aria-disabled={createSegment.isPending || undefined}
                onClick={() => void pickPreset(preset)}
              >
                {preset.name}
              </Button>
            ))}
          </div>
          {pickError !== null ? (
            <Notice tone="danger" live>
              {errorText(pickError)}
            </Notice>
          ) : null}
        </fieldset>
      ) : null}
      {field}
      <FieldError id={`${id}-error`} show={invalid} text={t('wizard.errors.segment')} />
      {chosen !== undefined && lists !== null && lists.include + lists.exclude > 0 ? (
        <div className="flex flex-col gap-1 text-sm text-ink-muted">
          <p>{t('wizard.manualCount', lists)}</p>
          {onlyIncluded ? <p>{t('wizard.onlyIncluded')}</p> : null}
          <Link
            href={`/campaign/segment?sua=${chosen.id}`}
            target="_blank"
            rel="noopener"
            className="self-start text-brand underline"
          >
            {t('wizard.editSegment')}
          </Link>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {list.hasNextPage ? (
          <Button
            variant="outline"
            size="sm"
            aria-disabled={list.isFetchingNextPage}
            onClick={() => {
              if (!list.isFetchingNextPage) void list.fetchNextPage();
            }}
          >
            {t('wizard.moreSegments')}
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" onClick={() => void list.refetch()}>
          {t('wizard.refresh')}
        </Button>
        <Button asChild variant="ghost" size="sm">
          <Link href="/campaign/segment?sua=moi" target="_blank" rel="noopener">
            {t('wizard.newSegment')}
          </Link>
        </Button>
      </div>
      {draft.continuous === undefined ? (
        <WizardAudienceOptions draft={draft} dispatch={dispatch} />
      ) : null}
      {preview !== undefined ? (
        preview
      ) : chosen === undefined ? null : (
        <SegmentPreview
          me={me}
          branchId={draft.branchId}
          source={{ segmentId: chosen.id }}
          channelAccountId={draft.channelAccountId}
          audienceOptions={draft.audienceOptions}
          auto
          onResult={onPreview}
        />
      )}
    </div>
  );
}
