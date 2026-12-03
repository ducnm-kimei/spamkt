'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Input } from '@/components/ui/input';
import { useProducts, type Product } from '@/lib/inventory/products';
import type { Warehouse } from '@/lib/inventory/warehouses';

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
};

export function WarehouseSelect(props: Readonly<WarehouseSelectProps>) {
  const t = useTranslations('inventory.warehouses');
  const groups = [...new Set(props.warehouses.map((warehouse) => warehouse.branchId))];
  const groupLabel = (branchId: string | null) =>
    branchId === null
      ? t('central')
      : (props.branches.find((branch) => branch.id === branchId)?.name ?? t('unknownBranch'));
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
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

type ProductSelectProps = SelectProps<Product | null> & { status: 'active' | 'all' };

export function ProductSelect({
  id,
  label,
  value,
  onChange,
  status,
}: Readonly<ProductSelectProps>) {
  const t = useTranslations('inventory.stock');
  const [q, setQ] = useState('');
  const list = useProducts({ q, status });
  const products = list.data?.pages[0]?.items ?? [];
  const options =
    value && !products.some((product) => product.id === value.id) ? [value, ...products] : products;
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <label htmlFor={`${id}-search`} className="text-sm font-medium">
        {t('productSearch')}
      </label>
      <Input
        id={`${id}-search`}
        type="search"
        value={q}
        onChange={(event) => setQ(event.target.value)}
      />
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <select
        id={id}
        className={selectClass}
        value={value?.id ?? ''}
        onChange={(event) =>
          onChange(options.find((product) => product.id === event.target.value) ?? null)
        }
      >
        <option value="">{t('allProducts')}</option>
        {options.map((product) => (
          <option key={product.id} value={product.id}>
            {product.code} · {product.name}
          </option>
        ))}
      </select>
    </div>
  );
}
