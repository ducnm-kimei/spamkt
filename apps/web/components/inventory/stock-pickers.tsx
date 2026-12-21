'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { ProductCombobox } from '@/components/inventory/product-combobox';
import { useProducts, type Product } from '@/lib/inventory/products';
import type { Warehouse } from '@/lib/inventory/warehouses';
import { useDebounced } from '@/lib/retail/use-debounced';

const selectClass =
  'h-11 w-full rounded-control border border-line bg-surface-raised px-3 text-base text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand pointer-fine:text-sm';

type SelectProps<T> = {
  id: string;
  label: string;
  value: T;
  onChange: (value: T) => void;
};
type WarehouseSelectProps = SelectProps<string> & {
  warehouses: Warehouse[];
  branches: { id: string; name: string }[];
  allLabel?: string;
  className?: string;
};

export function WarehouseSelect(props: Readonly<WarehouseSelectProps>) {
  const t = useTranslations('inventory.warehouses');
  const groups = [...new Set(props.warehouses.map((warehouse) => warehouse.branchId))];
  const groupLabel = (branchId: string | null) =>
    branchId === null
      ? t('central')
      : (props.branches.find((branch) => branch.id === branchId)?.name ?? t('unknownBranch'));
  return (
    <div className={props.className ?? 'flex min-w-0 flex-1 flex-col gap-1.5'}>
      <label htmlFor={props.id} className="text-sm font-medium">
        {props.label}
      </label>
      <select
        id={props.id}
        className={selectClass}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      >
        {props.allLabel !== undefined ? <option value="">{props.allLabel}</option> : null}
        {groups.map((branchId) => (
          <optgroup key={branchId ?? 'central'} label={groupLabel(branchId)}>
            {props.warehouses
              .filter((warehouse) => warehouse.branchId === branchId)
              .map((warehouse) => (
                <option key={warehouse.id} value={warehouse.id}>
                  {warehouse.name}
                  {warehouse.status === 'archived' ? ` (${t('status.archived')})` : ''}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}

type ProductSelectProps = {
  id: string;
  label: string;
  value: Product | null;
  onChange: (value: Product | null) => void;
  status: 'active' | 'all';
  allowAll?: boolean;
  invalid?: boolean;
  describedBy?: string;
};

export function ProductSelect({
  id,
  label,
  value,
  onChange,
  status,
  allowAll,
  invalid,
  describedBy,
}: Readonly<ProductSelectProps>) {
  const t = useTranslations('inventory.stock');
  const [q, setQ] = useState('');
  const debounced = useDebounced(q, 250);
  const list = useProducts({ q: debounced, status });
  const products = list.data?.pages[0]?.items ?? [];
  const options =
    value && !products.some((product) => product.id === value.id) ? [value, ...products] : products;
  return (
    <ProductCombobox
      id={id}
      label={label}
      selected={value ? { id: value.id, label: `${value.code} · ${value.name}` } : null}
      onSelect={(productId) => {
        if (productId === null) {
          onChange(null);
          return;
        }
        onChange(options.find((product) => product.id === productId) ?? null);
      }}
      options={options.map((product) => ({
        id: product.id,
        label: `${product.code} · ${product.name}`,
      }))}
      query={q}
      onQueryChange={setQ}
      isLoading={list.isPending || q !== debounced}
      isError={list.isError}
      onRetry={() => void list.refetch()}
      emptyText={t('combobox.empty')}
      placeholder={allowAll ? t('allProducts') : t('combobox.placeholder')}
      invalid={invalid}
      describedBy={describedBy}
    />
  );
}
