'use client';
// S18-07b: pick or exclude customers in the segment editor (tenant-wide search, 200 cap).
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { CUSTOMER_LOOKUP_MAX } from '@spamkt/shared';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useCampaignErrorText } from '@/lib/campaign/errors';
import { useCustomerLookup, useCustomerSearch } from '@/lib/campaign/segment-queries';

export interface PickerRow {
  id: string;
  name: string | null;
  phone: string | null;
}

const DEBOUNCE_MS = 300;
const RESULT_BUTTON =
  'flex min-h-11 w-full items-center justify-between gap-2 rounded-control border border-line bg-surface-raised px-3 text-left text-sm text-ink hover:bg-surface disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand';

export function SegmentCustomerPicker({
  kind,
  ids,
  savedIds,
  otherIds,
  onlyIncluded,
  onAdd,
  onRemove,
}: Readonly<{
  kind: 'include' | 'exclude';
  ids: string[];
  savedIds: string[];
  otherIds: string[];
  onlyIncluded: boolean;
  onAdd: (id: string) => void;
  onRemove: (id: string) => void;
}>) {
  const t = useTranslations('campaign.segment.picker');
  const tCustomers = useTranslations('customers');
  const errorText = useCampaignErrorText();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [term, setTerm] = useState('');
  const [q, setQ] = useState('');
  const [known, setKnown] = useState<Map<string, PickerRow>>(() => new Map());
  const [moved, setMoved] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setQ(term.trim()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [term]);

  const search = useCustomerSearch(q, true);
  const lookup = useCustomerLookup(savedIds, true);
  const title = t(kind === 'include' ? 'includeTitle' : 'excludeTitle');
  const help =
    kind === 'include'
      ? onlyIncluded
        ? t('onlyIncludedHelp')
        : t('includeHelp')
      : t('excludeHelp');
  const atMax = ids.length >= CUSTOMER_LOOKUP_MAX;
  const qLength = Array.from(q).length;
  const searching = qLength >= 2 && qLength <= 100;
  const lookupLoading = lookup.isPending && savedIds.length > 0;
  const nameOf = (row: PickerRow) => row.name ?? tCustomers('unnamed');
  const focusInput = () => inputRef.current?.focus();

  const pick = (row: PickerRow) => {
    const name = nameOf(row);
    setKnown((prev) => new Map(prev).set(row.id, row));
    setMoved(otherIds.includes(row.id) ? name : null);
    onAdd(row.id);
    focusInput();
  };

  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="text-sm font-medium text-ink">{title}</legend>
      <p className="text-sm text-ink-muted">{help}</p>
      <p className="text-sm text-ink-muted">
        {t('count', { count: ids.length, max: CUSTOMER_LOOKUP_MAX })}
      </p>
      {atMax ? (
        <p className="text-sm text-ink-muted">{t('limitReached', { max: CUSTOMER_LOOKUP_MAX })}</p>
      ) : null}
      <div className="flex flex-col gap-1">
        <label htmlFor={inputId} className="text-sm font-medium text-ink">
          {t('searchLabel', { title })}
        </label>
        <Input
          ref={inputRef}
          id={inputId}
          type="search"
          autoComplete="off"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
        />
      </div>
      {!searching ? (
        <p className="text-sm text-ink-muted">{t('searchHint')}</p>
      ) : search.isPending ? (
        <Skeleton className="h-10" />
      ) : search.isError ? (
        <Notice tone="danger" live>
          {errorText(search.error)}
        </Notice>
      ) : (search.data?.items.length ?? 0) === 0 ? (
        <p className="text-sm text-ink-muted">{t('noResults')}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {(search.data?.items ?? []).map((row) => {
            const selected = ids.includes(row.id);
            return (
              <li key={row.id}>
                <button
                  type="button"
                  className={RESULT_BUTTON}
                  disabled={selected || atMax}
                  onClick={() => pick(row)}
                >
                  <span className="min-w-0 truncate">
                    {nameOf(row)} · {row.phone}
                  </span>
                  {selected ? (
                    <span className="shrink-0 text-xs text-ink-muted">{t('selected')}</span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <p aria-live="polite" className="text-sm text-ink-muted">
        {moved ? t('moved', { name: moved, title }) : null}
      </p>
      {ids.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {ids.map((id) => {
            const row = known.get(id) ?? lookup.data?.items.find((item) => item.id === id);
            const name = row ? nameOf(row) : t('unavailable');
            return (
              <li
                key={id}
                className="flex w-full items-center gap-2 rounded-control border border-line bg-surface-raised px-3 py-1 text-sm text-ink"
              >
                {row ? (
                  <span className="min-w-0 flex-1 truncate">
                    {name}
                    {row.phone ? ` · ${row.phone}` : ''}
                  </span>
                ) : lookupLoading ? (
                  <Skeleton className="h-5 min-w-0 flex-1" />
                ) : (
                  <span className="min-w-0 flex-1 truncate text-ink-muted">{t('unavailable')}</span>
                )}
                <button
                  type="button"
                  aria-label={t('remove', { name })}
                  className="flex size-11 shrink-0 items-center justify-center rounded-control text-ink-muted hover:text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
                  onClick={() => {
                    onRemove(id);
                    focusInput();
                  }}
                >
                  <span aria-hidden="true">×</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </fieldset>
  );
}
