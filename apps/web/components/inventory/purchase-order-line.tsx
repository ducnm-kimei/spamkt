'use client';

import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { unitOptions } from '@/lib/inventory/document-form';
import {
  purchaseOrderPreview,
  purchaseOrderUnitIsCurrent,
  type PurchaseOrderCatalogs,
  type PurchaseOrderFormErrors,
  type PurchaseOrderLineDraft,
} from '@/lib/inventory/purchase-order-form';
import { displayQuantity } from '@/lib/inventory/stock';

export function PurchaseOrderLine({
  line,
  index,
  products,
  errors,
  disabled,
  idPrefix,
  onChange,
  onRemove,
}: Readonly<{
  line: PurchaseOrderLineDraft;
  index: number;
  products: PurchaseOrderCatalogs['products'];
  errors: PurchaseOrderFormErrors;
  disabled: boolean;
  idPrefix: string;
  onChange: (line: PurchaseOrderLineDraft) => void;
  onRemove?: () => void;
}>) {
  const t = useTranslations('inventory.purchaseOrders.form');
  const id = `${idPrefix}-${line.key}`;
  const product = products.find((p) => p.id.toLowerCase() === line.productId.toLowerCase());
  const units = unitOptions(product ?? null);
  const preview = purchaseOrderPreview(line);
  const savedUnit = !!line.unit && !purchaseOrderUnitIsCurrent(line, product ?? null);
  const fieldError = (field: string) => errors[`${line.key}.${field}`];
  const errorProps = (field: string) => ({
    'aria-invalid': !!fieldError(field),
    'aria-describedby': fieldError(field) ? `${id}-${field}-error` : undefined,
  });
  const message = (field: string) => {
    const error = fieldError(field);
    return error ? (
      <p id={`${id}-${field}-error`} role="alert" className="text-sm text-danger">
        {t(`validation.${error}`)}
      </p>
    ) : null;
  };
  const selectClass =
    'h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 text-base text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-danger pointer-fine:text-sm';

  return (
    <fieldset
      disabled={disabled}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-line p-4"
    >
      <legend className="px-1 text-sm font-semibold">{t('line', { number: index + 1 })}</legend>
      <div className="flex min-w-0 flex-col gap-1.5" data-invalid={!!fieldError('productId')}>
        <label htmlFor={`${id}-productId`} className="text-sm font-medium">
          {t('product')}
        </label>
        <select
          id={`${id}-productId`}
          className={selectClass}
          value={product?.id ?? line.productId}
          {...errorProps('productId')}
          disabled={disabled}
          onChange={(event) => {
            const selected = products.find((p) => p.id === event.target.value);
            onChange({
              ...line,
              productId: selected?.id ?? '',
              unit: selected?.baseUnit ?? '',
              factor: selected ? '1' : '',
            });
          }}
        >
          <option value="">{t('chooseProduct')}</option>
          {line.productId && !product ? (
            <option value={line.productId}>{t('unknownProduct', { id: line.productId })}</option>
          ) : null}
          {products
            .filter((p) => p.status === 'active' || p.id === product?.id)
            .map((p) => (
              <option key={p.id} value={p.id} disabled={p.status !== 'active'}>
                {p.status === 'archived'
                  ? t('archived', { name: `${p.code} · ${p.name}` })
                  : `${p.code} · ${p.name}`}
              </option>
            ))}
        </select>
        {message('productId')}
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1.5" data-invalid={!!fieldError('unit')}>
          <label htmlFor={`${id}-unit`} className="text-sm font-medium">
            {t('unit')}
          </label>
          <select
            id={`${id}-unit`}
            value={
              savedUnit
                ? '__purchase_saved_unit__'
                : (units.find((u) => u.name.toLowerCase() === line.unit.toLowerCase())?.name ?? '')
            }
            className={selectClass}
            disabled={disabled || !product || product.status !== 'active'}
            {...errorProps('unit')}
            onChange={(event) => {
              const unit = units.find((u) => u.name === event.target.value);
              onChange({ ...line, unit: unit?.name ?? '', factor: unit?.factor ?? '' });
            }}
          >
            <option value="">{t('chooseUnit')}</option>
            {savedUnit ? (
              <option value="__purchase_saved_unit__" disabled>
                {t('savedUnit', { unit: line.unit, factor: displayQuantity(line.factor) })}
              </option>
            ) : null}
            {units.map((u) => (
              <option key={u.name} value={u.name}>
                {u.name}
              </option>
            ))}
          </select>
          {message('unit')}
        </div>
        <div className="flex min-w-0 flex-col gap-1.5" data-invalid={!!fieldError('quantity')}>
          <label htmlFor={`${id}-quantity`} className="text-sm font-medium">
            {t('quantity')}
          </label>
          <Input
            id={`${id}-quantity`}
            inputMode="decimal"
            value={line.quantity}
            disabled={disabled}
            {...errorProps('quantity')}
            onChange={(event) => onChange({ ...line, quantity: event.target.value })}
          />
          {message('quantity')}
        </div>
      </div>
      {line.unit && line.factor ? (
        <p className="break-words text-sm text-ink-muted">
          {t('factor', {
            unit: line.unit,
            factor: displayQuantity(line.factor),
            baseUnit: product?.baseUnit ?? '',
          })}
        </p>
      ) : null}
      {preview.ok ? (
        <p aria-live="polite" className="break-words text-sm text-ink-muted">
          {t('basePreview', {
            quantity: displayQuantity(preview.quantity),
            unit: product?.baseUnit ?? '',
          })}
        </p>
      ) : null}
      {onRemove ? (
        <Button variant="ghost" className="self-start" aria-disabled={disabled} onClick={onRemove}>
          {t('removeLine', { number: index + 1 })}
        </Button>
      ) : null}
    </fieldset>
  );
}
