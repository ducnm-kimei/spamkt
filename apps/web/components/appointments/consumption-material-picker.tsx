'use client';
// Bounded search of extra materials for broad consume scopes (S8-17b2). Pages are merged with
// mergeExtraMaterials so a material already in the recipe, or returned twice, is listed once
// (issue 1495). Only names, codes and base units are shown: no stock amounts or costs.
import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useConsumptionExtras } from '@/lib/appointments/consumption';
import {
  mergeExtraMaterials,
  type ConsumptionAppointmentRef,
  type ConsumptionViewer,
  type ExtraMaterial,
} from '@/lib/appointments/consumption-model';
import type { ConsumptionOptions } from '@spamkt/shared';

export const SEARCH_DEBOUNCE_MS = 250;

export function ConsumptionMaterialPicker({
  viewer,
  appointment,
  options,
  disabled,
  onPick,
}: Readonly<{
  viewer: ConsumptionViewer;
  appointment: ConsumptionAppointmentRef;
  options: Pick<ConsumptionOptions, 'norm'>;
  disabled: boolean;
  onPick: (material: ExtraMaterial, lots: ConsumptionOptions['lots']) => void;
}>) {
  const t = useTranslations('appointmentConsumption');
  const panelId = useId();
  const searchId = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  const search = useConsumptionExtras(viewer, appointment, { q, enabled: open });
  const items = useMemo(
    () => mergeExtraMaterials([], search.items, options),
    [search.items, options],
  );

  return (
    <div className="grid gap-2">
      <Button
        variant="outline"
        className="justify-self-start"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        {t('addMaterial')}
      </Button>
      {open ? (
        <div id={panelId} className="grid gap-2 rounded-control border border-line p-3">
          <label htmlFor={searchId} className="text-sm">
            {t('searchMaterial')}
          </label>
          <Input
            id={searchId}
            type="search"
            autoComplete="off"
            maxLength={200}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          {search.status === 'loading' ? (
            <p role="status" className="text-sm text-ink-muted">
              {t('loading')}
            </p>
          ) : null}
          {search.status === 'error' ? (
            <Notice tone="danger" live>
              {t('errors.generic')}
            </Notice>
          ) : null}
          {search.status === 'ready' && items.length === 0 ? (
            <p role="status" className="text-sm text-ink-muted">
              {t('searchEmpty')}
            </p>
          ) : null}
          {items.length > 0 ? (
            <ul className="grid gap-1" aria-label={t('searchMaterial')}>
              {items.map((item) => (
                <li key={item.productId}>
                  <Button
                    variant="ghost"
                    className="h-auto min-h-11 w-full justify-start text-left whitespace-normal"
                    disabled={disabled}
                    onClick={() => {
                      onPick(item, search.lots);
                      setOpen(false);
                    }}
                  >
                    <span>
                      {item.name}{' '}
                      <span className="text-xs text-ink-muted">
                        · {item.code} · {item.baseUnit}
                      </span>
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          {search.hasMore ? (
            <Button
              variant="outline"
              size="sm"
              className="justify-self-start"
              aria-disabled={search.isLoadingMore || undefined}
              onClick={search.loadMore}
            >
              {t('searchMore')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
