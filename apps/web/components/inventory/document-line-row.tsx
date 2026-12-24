'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ProductSelect, StockedProductSelect } from '@/components/inventory/stock-pickers';
import { displayQuantity, useStockBalances } from '@/lib/inventory/stock';
import { compareQuantities, type StockedProduct } from '@/lib/inventory/stocked-products';
import { useProductFetcher } from '@/lib/inventory/products';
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
  sourceBased,
  onHand,
  outOfStock,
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
  sourceBased: boolean;
  onHand?: { status: 'pending' | 'error' | 'ready'; quantity: string };
  outOfStock: boolean;
  line: LineDraft;
  error?: string;
  errorCode?: string;
  onChange: (line: LineDraft) => void;
  onRemove?: () => void;
  idPrefix: string;
}>) {
  const t = useTranslations('inventory.documents.form');
  const localId = useId();
  const fetchProduct = useProductFetcher();
  const [productLoadError, setProductLoadError] = useState<string | null>(null);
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
  const onHandId = `${localId}-onhand`;
  const costError = errorCode === 'cost';
  const quantityError = !!error && !costError;
  const showOnHand = onHand?.status === 'ready' && line.product !== null;
  const quantityDescribedBy =
    [quantityError ? errorId : undefined, showOnHand ? onHandId : undefined]
      .filter(Boolean)
      .join(' ') || undefined;
  const shownError = error ?? productLoadError ?? undefined;
  const set = (value: Partial<LineDraft>) => onChange({ ...line, ...value });
  const pickStocked = async (option: StockedProduct | null) => {
    setProductLoadError(null);
    if (!option) {
      onChange({ ...line, product: null, unit: '' });
      return;
    }
    try {
      const product = await fetchProduct(option.productId);
      onChange({ ...line, product, unit: product.baseUnit });
    } catch {
      setProductLoadError(t('productLoadError'));
    }
  };
  const productField = sourceBased ? (
    <StockedProductSelect
      id={`${localId}-product`}
      label={t('product')}
      warehouseId={warehouseId}
      value={line.product}
      onPick={(option) => void pickStocked(option)}
    />
  ) : (
    <ProductSelect
      id={`${localId}-product`}
      label={t('product')}
      value={line.product}
      status="active"
      onChange={(product) => {
        setProductLoadError(null);
        onChange({ ...line, product, unit: product?.baseUnit ?? '' });
      }}
    />
  );
  const quantityInput = (label: string) => (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={quantityId} className="text-sm font-medium">
        {label}
      </label>
      <Input
        id={quantityId}
        inputMode="decimal"
        value={line.quantity}
        aria-invalid={quantityError}
        aria-describedby={quantityDescribedBy}
        onChange={(event) => set({ quantity: event.target.value })}
      />
    </div>
  );

  return (
    <fieldset
      className={`flex min-w-0 flex-col gap-3 rounded-card border p-4 ${
        outOfStock ? 'border-danger' : 'border-line'
      }`}
    >
      <legend className="px-1 text-sm font-semibold">{t('line', { number: index + 1 })}</legend>
      <div
        className={
          kind === 'stocktake'
            ? 'grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]'
            : 'grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_9rem_8rem]'
        }
      >
        {productField}
        {kind !== 'stocktake' ? (
          <>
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
            {quantityInput(t('quantity'))}
          </>
        ) : (
          quantityInput(t('countedQuantity', { unit: line.product?.baseUnit ?? '' }))
        )}
      </div>
      {kind !== 'stocktake' && preview?.ok ? (
        <p aria-live="polite" className="text-sm text-ink-muted">
          {t('basePreview', {
            quantity: displayQuantity(preview.base),
            unit: line.product?.baseUnit ?? '',
          })}
        </p>
      ) : null}
      {showOnHand && onHand ? (
        <p id={onHandId} aria-live="polite" className="text-sm text-ink-muted">
          {t('onHand', {
            quantity: displayQuantity(onHand.quantity),
            unit: line.product?.baseUnit ?? '',
          })}
        </p>
      ) : null}
      {preview?.ok &&
      onHand?.status === 'ready' &&
      compareQuantities(preview.base, onHand.quantity) === 1 ? (
        <p role="status" className="text-sm text-warning">
          {t('overStock')}
        </p>
      ) : null}
      {kind === 'stocktake' && line.product ? (
        <p className="text-sm text-ink-muted" aria-live="polite">
          {t('bookStock', { quantity: displayQuantity(book), unit: line.product.baseUnit })}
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
      {shownError ? (
        <p id={errorId} role="alert" className="text-sm text-danger">
          {shownError}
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
