'use client';
// S6-13b: the filter fields of a segment (segmentFilterV1Schema, except picking Sale users).
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { CUSTOMER_GENDERS, CUSTOMER_STAGES, CUSTOMER_TIERS, SEGMENT_SOURCES } from '@spamkt/shared';
import { Input } from '@/components/ui/input';
import { toggleValue, type SegmentDraft } from '@/lib/campaign/segment-draft';
import { useCustomerTagDefs } from '@/lib/inbox/queries';

export const SEGMENT_SELECT =
  'h-11 w-full rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand';
const MONTHS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

type Patch = (patch: Partial<SegmentDraft>) => void;

function CheckGroup<T extends string | number>({
  legend,
  options,
  value,
  label,
  onChange,
}: Readonly<{
  legend: string;
  options: readonly T[];
  value: readonly T[];
  label: (option: T) => string;
  onChange: (next: T[]) => void;
}>) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-2 text-sm font-medium text-ink">{legend}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <label
            key={option}
            className="flex min-h-11 cursor-pointer items-center gap-2 rounded-control border border-line bg-surface-raised px-3 text-sm text-ink"
          >
            <input
              type="checkbox"
              className="size-5 accent-brand"
              checked={value.includes(option)}
              onChange={() => onChange(toggleValue(value, option, options))}
            />
            {label(option)}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function DateField({
  label,
  value,
  onChange,
}: Readonly<{ label: string; value: string; onChange: (v: string) => void }>) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <label htmlFor={id} className="text-sm text-ink-muted">
        {label}
      </label>
      <Input id={id} type="date" value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

function TagGroups({ draft, onChange }: Readonly<{ draft: SegmentDraft; onChange: Patch }>) {
  const t = useTranslations('campaign.segment.form');
  const tags = useCustomerTagDefs(true);
  const items = tags.data ?? [];
  const ids = items.map((tag) => tag.id);
  // Keep ids chosen earlier (an archived tag) so saving does not drop them silently.
  const options = (chosen: string[]) => [...ids, ...chosen.filter((id) => !ids.includes(id))];
  const name = (id: string) => items.find((tag) => tag.id === id)?.name ?? id;
  return (
    <>
      <CheckGroup
        legend={t('tagsAny')}
        options={options(draft.tagIdsAny)}
        value={draft.tagIdsAny}
        label={name}
        onChange={(tagIdsAny) => onChange({ tagIdsAny })}
      />
      <CheckGroup
        legend={t('tagsNone')}
        options={options(draft.tagIdsNone)}
        value={draft.tagIdsNone}
        label={name}
        onChange={(tagIdsNone) => onChange({ tagIdsNone })}
      />
    </>
  );
}

export function SegmentFilterFields({
  draft,
  onChange,
  showTags,
}: Readonly<{ draft: SegmentDraft; onChange: Patch; showTags: boolean }>) {
  const t = useTranslations('campaign.segment.form');
  const tc = useTranslations('customers');
  const saleId = useId();
  const apptId = useId();
  return (
    <div className="flex flex-col gap-5">
      <CheckGroup
        legend={t('tiers')}
        options={CUSTOMER_TIERS}
        value={draft.tiers}
        label={(v) => tc(`tier.${v}`)}
        onChange={(tiers) => onChange({ tiers })}
      />
      <CheckGroup
        legend={t('stages')}
        options={CUSTOMER_STAGES}
        value={draft.stages}
        label={(v) => tc(`stage.${v}`)}
        onChange={(stages) => onChange({ stages })}
      />
      <CheckGroup
        legend={t('genders')}
        options={CUSTOMER_GENDERS}
        value={draft.genders}
        label={(v) => tc(`gender.${v}`)}
        onChange={(genders) => onChange({ genders })}
      />
      <CheckGroup
        legend={t('sources')}
        options={SEGMENT_SOURCES}
        value={draft.sources}
        label={(v) => tc(`source.${v}`)}
        onChange={(sources) => onChange({ sources })}
      />
      <CheckGroup
        legend={t('months')}
        options={MONTHS}
        value={draft.birthMonths}
        label={(n) => t('month', { n })}
        onChange={(birthMonths) => onChange({ birthMonths })}
      />
      {showTags ? <TagGroups draft={draft} onChange={onChange} /> : null}
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 text-sm font-medium text-ink">{t('created')}</legend>
        <div className="flex flex-col gap-3 sm:flex-row">
          <DateField
            label={t('from')}
            value={draft.createdFrom}
            onChange={(createdFrom) => onChange({ createdFrom })}
          />
          <DateField
            label={t('to')}
            value={draft.createdTo}
            onChange={(createdTo) => onChange({ createdTo })}
          />
        </div>
      </fieldset>
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={saleId} className="text-sm font-medium text-ink">
          {t('sale')}
        </label>
        <select
          id={saleId}
          className={SEGMENT_SELECT}
          value={draft.sale}
          onChange={(e) => onChange({ sale: e.target.value as SegmentDraft['sale'] })}
        >
          <option value="any">{t('saleAny')}</option>
          <option value="has_sale">{t('saleHas')}</option>
          <option value="no_sale">{t('saleNone')}</option>
          {draft.keptSale ? <option value="kept">{t('saleKept')}</option> : null}
        </select>
      </div>
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={apptId} className="text-sm font-medium text-ink">
            {t('appointment')}
          </label>
          <select
            id={apptId}
            className={SEGMENT_SELECT}
            value={draft.appointment}
            onChange={(e) =>
              onChange({ appointment: e.target.value as SegmentDraft['appointment'] })
            }
          >
            <option value="any">{t('apptAny')}</option>
            <option value="never">{t('apptNever')}</option>
            <option value="completed_between">{t('apptBetween')}</option>
          </select>
        </div>
        {draft.appointment === 'completed_between' ? (
          <div className="flex flex-col gap-3 sm:flex-row">
            <DateField
              label={t('from')}
              value={draft.apptFrom}
              onChange={(apptFrom) => onChange({ apptFrom })}
            />
            <DateField
              label={t('to')}
              value={draft.apptTo}
              onChange={(apptTo) => onChange({ apptTo })}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
