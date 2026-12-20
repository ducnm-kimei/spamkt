'use client';

import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ProductSelect } from '@/components/inventory/stock-pickers';
import { displayQuantity, useStockBalances } from '@/lib/inventory/stock';
import {
  linePreview,
  unitOptions,
  type DocumentFormKind,
  type LineDraft,
} from '@/lib/inventory/document-form';

export function DocumentLineRow({
  index,
  kind,
  warehouseId,
  costAllowed,
  line,
  error,
  errorCode,
  onChange,
  onRemove,
  idPrefix,
}: Readonly<{
  index: number;
  kind: DocumentFormKind;
  warehouseId: string;
  costAllowed: boolean;
  line: LineDraft;
  error?: string;
  errorCode?: string;
  onChange: (line: LineDraft) => void;
  onRemove?: () => void;
  idPrefix: string;
}>) {
  const t = useTranslations('inventory.documents.form');
  const localId = useId();
  const units = unitOptions(line.product);
  const preview = linePreview(line);
  const balances = useStockBalances(
    {
      warehouseId,
      ...(line.product ? { productId: line.product.id } : {}),
      lotCode: line.lotCode.trim(),
    },
    { enabled: kind === 'stocktake' && !!warehouseId && !!line.product },
  );
  const book = balances.data?.pages.flatMap((page) => page.items)[0]?.quantity ?? '0.000';
  const quantityId = `${idPrefix}-q-${line.key}`;
  const errorId = `${localId}-error`;
  const costError = errorCode === 'cost';
  const quantityError = !!error && !costError;
  const set = (value: Partial<LineDraft>) => onChange({ ...line, ...value });

  return (
    <fieldset className="flex min-w-0 flex-col gap-3 rounded-card border border-line p-4">
      <legend className="px-1 text-sm font-semibold">{t('line', { number: index + 1 })}</legend>
      <ProductSelect
        id={`${localId}-product`}
        label={t('product')}
        value={line.product}
        status="active"
        onChange={(product) => onChange({ ...line, product, unit: product?.baseUnit ?? '' })}
      />
      {kind !== 'stocktake' ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${localId}-unit`} className="text-sm font-medium">
              {t('unit')}
            </label>
            <select
              id={`${localId}-unit`}
              value={line.unit}
              className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
              onChange={(event) => set({ unit: event.target.value })}
            >
              {units.map(({ name }) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={quantityId} className="text-sm font-medium">
              {t('quantity')}
            </label>
            <Input
              id={quantityId}
              inputMode="decimal"
              value={line.quantity}
              aria-invalid={quantityError}
              aria-describedby={quantityError ? errorId : undefined}
              onChange={(event) => set({ quantity: event.target.value })}
            />
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={quantityId} className="text-sm font-medium">
            {t('countedQuantity', { unit: line.product?.baseUnit ?? '' })}
          </label>
          <Input
            id={quantityId}
            inputMode="decimal"
            value={line.quantity}
            aria-invalid={quantityError}
            aria-describedby={quantityError ? errorId : undefined}
            onChange={(event) => set({ quantity: event.target.value })}
          />
          {line.product ? (
            <p className="text-sm text-ink-muted" aria-live="polite">
              {t('bookStock', { quantity: displayQuantity(book), unit: line.product.baseUnit })}
            </p>
          ) : null}
        </div>
      )}
      {kind !== 'stocktake' && preview?.ok ? (
        <p aria-live="polite" className="text-sm text-ink-muted">
          {t('basePreview', {
            quantity: displayQuantity(preview.base),
            unit: line.product?.baseUnit ?? '',
          })}
        </p>
      ) : null}
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${localId}-lot`} className="text-sm font-medium">
          {t('lotCode')}
        </label>
        <Input
          id={`${localId}-lot`}
          maxLength={40}
          value={line.lotCode}
          aria-describedby={kind === 'receipt' ? `${localId}-lotHint` : undefined}
          onChange={(event) => set({ lotCode: event.target.value })}
        />
        {kind === 'receipt' ? (
          <p id={`${localId}-lotHint`} className="text-sm text-ink-muted">
            {t('lotHint')}
          </p>
        ) : null}
      </div>
      {kind === 'receipt' ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${localId}-expiry`} className="text-sm font-medium">
              {t('expiryDate')}
            </label>
            <Input
              id={`${localId}-expiry`}
              type="date"
              value={line.expiryDate}
              onChange={(event) => set({ expiryDate: event.target.value })}
            />
          </div>
          {costAllowed ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${localId}-cost`} className="text-sm font-medium">
                {t('unitCost')}
              </label>
              <Input
                id={`${localId}-cost`}
                inputMode="numeric"
                maxLength={10}
                value={line.unitCost}
                aria-invalid={costError}
                aria-describedby={
                  costError ? `${localId}-error ${localId}-cost-hint` : `${localId}-cost-hint`
                }
                onChange={(event) => set({ unitCost: event.target.value })}
              />
              <p id={`${localId}-cost-hint`} className="text-xs text-ink-muted">
                {t('unitCostHint', { unit: line.product?.baseUnit ?? '' })}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {onRemove ? (
        <Button
          variant="ghost"
          className="self-start"
          aria-label={t('removeLine', { number: index + 1 })}
          onClick={onRemove}
        >
          {t('removeLine', { number: index + 1 })}
        </Button>
      ) : null}
    </fieldset>
  );
}
