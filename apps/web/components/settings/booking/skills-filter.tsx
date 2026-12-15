'use client';

import { Fragment, useId, useRef } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { SearchBox } from '@/components/ui/search-box';
import {
  EMPTY_SKILLS_FILTER,
  isSkillsFilterActive,
  splitMatches,
  type SkillsFilter,
} from '@/lib/booking/skills';

const SELECT_CLASS =
  'h-11 rounded-control border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

export function HighlightedText({ text, query }: Readonly<{ text: string; query: string }>) {
  return (
    <>
      {splitMatches(text, query).map((piece, index) =>
        piece.match ? (
          <mark key={`${index}-${piece.text}`} className="rounded-badge bg-warning-soft text-ink">
            {piece.text}
          </mark>
        ) : (
          <Fragment key={`${index}-${piece.text}`}>{piece.text}</Fragment>
        ),
      )}
    </>
  );
}

export function SkillsFilterBar({
  filter,
  onChange,
  count,
}: Readonly<{
  filter: SkillsFilter;
  onChange: (filter: SkillsFilter) => void;
  count: number;
}>) {
  const t = useTranslations('settings.booking.skills');
  const searchRef = useRef<HTMLInputElement>(null);
  const statusId = useId();
  const doctorId = useId();
  return (
    <div className="sticky top-0 z-10 flex flex-wrap items-end gap-3 bg-surface-raised py-2">
      <div className="min-w-56 flex-1">
        <SearchBox
          ref={searchRef}
          label={t('filters.search')}
          placeholder={t('filters.searchPlaceholder')}
          value={filter.query}
          maxLength={100}
          onChange={(query) => onChange({ ...filter, query })}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={statusId} className="text-sm text-ink-muted">
          {t('filters.status')}
        </label>
        <select
          id={statusId}
          className={SELECT_CLASS}
          value={filter.status}
          onChange={(event) =>
            onChange({ ...filter, status: event.target.value as SkillsFilter['status'] })
          }
        >
          <option value="all">{t('statusFilter.all')}</option>
          <option value="missing">{t('statusFilter.missing')}</option>
          <option value="active">{t('statusFilter.active')}</option>
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={doctorId} className="text-sm text-ink-muted">
          {t('filters.doctor')}
        </label>
        <select
          id={doctorId}
          className={SELECT_CLASS}
          value={filter.doctor}
          onChange={(event) =>
            onChange({ ...filter, doctor: event.target.value as SkillsFilter['doctor'] })
          }
        >
          <option value="all">{t('doctorFilter.all')}</option>
          <option value="doctor">{t('doctorFilter.doctor')}</option>
          <option value="nonDoctor">{t('doctorFilter.nonDoctor')}</option>
        </select>
      </div>
      <p role="status" className="text-sm text-ink-muted">
        {t('count', { count })}
      </p>
      {isSkillsFilterActive(filter) ? (
        <Button
          variant="outline"
          onClick={() => {
            onChange(EMPTY_SKILLS_FILTER);
            searchRef.current?.focus();
          }}
        >
          {t('filters.clear')}
        </Button>
      ) : null}
    </div>
  );
}
