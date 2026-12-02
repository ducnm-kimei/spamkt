'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { ProductFilters as Filters } from '@/lib/inventory/products';

export function ProductFilters({
  filters,
  onChange,
}: Readonly<{ filters: Filters; onChange: (filters: Filters) => void }>) {
  const t = useTranslations('inventory.products');
  const id = useId();
  const [draft, setDraft] = useState(filters);
  const selectClass =
    'h-11 w-full rounded-control border border-line bg-surface-raised px-3 text-base text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand pointer-fine:text-sm';
  return (
    <form
      className="flex flex-wrap items-end gap-3 rounded-card border border-line bg-surface-raised p-4"
      onSubmit={(event) => {
        event.preventDefault();
        onChange({ ...draft, q: draft.q?.trim() ?? '' });
      }}
    >
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1.5">
        <label htmlFor={`${id}-q`} className="text-sm font-medium">
          {t('filters.search')}
        </label>
        <Input
          id={`${id}-q`}
          type="search"
          value={draft.q ?? ''}
          placeholder={t('filters.search')}
          onChange={(event) => setDraft({ ...draft, q: event.target.value })}
        />
      </div>
      <div className="flex min-w-36 flex-1 flex-col gap-1.5">
        <label htmlFor={`${id}-kind`} className="text-sm font-medium">
          {t('columns.kind')}
        </label>
        <select
          id={`${id}-kind`}
          className={selectClass}
          value={draft.kind ?? ''}
          onChange={(event) => {
            const value = event.target.value;
            const rest: Filters = { q: draft.q ?? '', status: draft.status ?? 'active' };
            setDraft(
              value === 'retail' || value === 'consumable' ? { ...rest, kind: value } : rest,
            );
          }}
        >
          <option value="">{t('filters.allKinds')}</option>
          <option value="retail">{t('kind.retail')}</option>
          <option value="consumable">{t('kind.consumable')}</option>
        </select>
      </div>
      <div className="flex min-w-36 flex-1 flex-col gap-1.5">
        <label htmlFor={`${id}-status`} className="text-sm font-medium">
          {t('columns.status')}
        </label>
        <select
          id={`${id}-status`}
          className={selectClass}
          value={draft.status ?? 'active'}
          onChange={(event) => {
            const value = event.target.value;
            if (value === 'active' || value === 'archived' || value === 'all')
              setDraft({ ...draft, status: value });
          }}
        >
          <option value="active">{t('status.active')}</option>
          <option value="archived">{t('status.archived')}</option>
          <option value="all">{t('filters.allStatuses')}</option>
        </select>
      </div>
      <Button type="submit" variant="outline">
        {t('filters.apply')}
      </Button>
      <Button
        variant="ghost"
        onClick={() => {
          setDraft({ status: 'active' });
          onChange({ status: 'active' });
        }}
      >
        {t('filters.clear')}
      </Button>
    </form>
  );
}
