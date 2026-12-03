'use client';

import { Package, Plus } from 'lucide-react';
import { Fragment, useId, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { InventoryFrame } from '@/components/inventory/inventory-frame';
import { InventoryGate } from '@/components/inventory/inventory-gate';
import { ProductSelect, WarehouseSelect } from '@/components/inventory/stock-pickers';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { localDate } from '@/lib/appointments/model';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { DocumentFormDialog } from '@/components/inventory/document-form-dialog';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import { writableWarehouses } from '@/lib/inventory/document-form';
import type { Product } from '@/lib/inventory/products';
import {
  displayQuantity,
  expiryStatus,
  useAllWarehouses,
  useStockBalances,
  type StockFilters,
} from '@/lib/inventory/stock';

function StockTab({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('inventory.stock');
  const tw = useTranslations('inventory.warehouses');
  const formatter = useFormatter();
  const errorText = useInventoryErrorText();
  const id = useId();
  const [filters, setFilters] = useState<StockFilters>({});
  const [warehouseId, setWarehouseId] = useState('');
  const [product, setProduct] = useState<Product | null>(null);
  const [documentOpen, setDocumentOpen] = useState(false);
  const [documentKey, setDocumentKey] = useState(0);
  const { warehouses } = useAllWarehouses();
  const writable = writableWarehouses(me, warehouses);
  const canCreateDocument = can(me, 'inventory.manage') && writable.length > 0;
  const warehouseNames = new Map(warehouses.map((warehouse) => [warehouse.id, warehouse.name]));
  const list = useStockBalances(filters);
  const balances = list.data?.pages.flatMap((page) => page.items) ?? [];
  const filtered = !!filters.warehouseId || !!filters.productId;
  const clear = () => {
    setWarehouseId('');
    setProduct(null);
    setFilters({});
  };
  const clearButton = (
    <Button variant="ghost" onClick={clear}>
      {t('actions.clear')}
    </Button>
  );
  const documentAction = canCreateDocument ? (
    <Button
      onClick={() => {
        setDocumentKey((key) => key + 1);
        setDocumentOpen(true);
      }}
    >
      <Plus aria-hidden="true" />
      {t('actions.createDocument')}
    </Button>
  ) : undefined;
  const today = localDate(new Date().toISOString());
  const columns = ['warehouse', 'product', 'lot', 'expiry', 'quantity', 'status'] as const;
  const tones = { ok: 'success', expiring: 'warning', expired: 'danger' } as const;
  const rows = balances.map((balance) => {
    const status = expiryStatus(balance.expiryDate, today);
    return {
      key: JSON.stringify([balance.warehouseId, balance.productId, balance.lotCode]),
      cells: [
        warehouseNames.get(balance.warehouseId) ?? tw('unknownBranch'),
        <div key="product">
          {balance.productName}
          <p className="font-mono text-xs text-ink-muted">{balance.productCode}</p>
        </div>,
        balance.lotCode ?? t('none'),
        balance.expiryDate
          ? formatter.dateTime(new Date(`${balance.expiryDate}T00:00:00+07:00`), {
              dateStyle: 'short',
            })
          : t('none'),
        `${displayQuantity(balance.quantity)} ${balance.baseUnit}`,
        <Badge key="status" tone={tones[status]}>
          {t(`status.${status}`)}
        </Badge>,
      ],
    };
  });
  const stockList = (
    <>
      <table className="hidden w-full table-fixed rounded-card border border-line bg-surface-raised text-left text-sm md:table">
        <caption className="sr-only">{t('caption')}</caption>
        <thead className="border-b border-line text-ink-muted">
          <tr>
            {columns.map((column) => (
              <th key={column} scope="col" className="p-3 font-medium">
                {t(`columns.${column}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map(({ key, cells }) => (
            <tr key={key} className="align-top">
              {columns.map((column, index) => (
                <td key={column} className="break-words p-3">
                  {cells[index]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <ul aria-label={t('caption')} className="flex flex-col gap-3 md:hidden">
        {rows.map(({ key, cells }) => (
          <li key={key} className="min-w-0 rounded-card border border-line bg-surface-raised p-4">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
              {columns.map((column, index) => (
                <Fragment key={column}>
                  <dt className="text-ink-muted">{t(`columns.${column}`)}</dt>
                  <dd className="break-words">{cells[index]}</dd>
                </Fragment>
              ))}
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
  return (
    <InventoryFrame me={me} actions={documentAction}>
      {canCreateDocument ? (
        <DocumentFormDialog
          key={documentKey}
          me={me}
          warehouses={writable}
          open={documentOpen}
          onOpenChange={setDocumentOpen}
        />
      ) : null}
      <Notice>{t('notice')}</Notice>
      <form
        className="flex flex-wrap items-end gap-3 rounded-card border border-line bg-surface-raised p-4"
        onSubmit={(event) => {
          event.preventDefault();
          setFilters({
            ...(warehouseId ? { warehouseId } : {}),
            ...(product ? { productId: product.id } : {}),
          });
        }}
      >
        <WarehouseSelect
          id={`${id}-warehouse`}
          label={t('filters.warehouse')}
          value={warehouseId}
          onChange={setWarehouseId}
          warehouses={warehouses}
          branches={me.branches}
          allLabel={t('allWarehouses')}
        />
        <ProductSelect
          id={`${id}-product`}
          label={t('filters.product')}
          value={product}
          onChange={setProduct}
          status="all"
        />
        <Button type="submit" variant="outline">
          {t('actions.apply')}
        </Button>
        {clearButton}
      </form>
      {list.isPending ? (
        <div role="status" aria-label={t('loading')} className="flex flex-col gap-3">
          <Skeleton className="h-36" />
        </div>
      ) : (
        <>
          {list.isError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-3 rounded-card border border-danger bg-danger-soft p-4"
            >
              <p>
                {t('loadError')} {errorText(list.error)}
              </p>
              <Button variant="outline" onClick={() => void list.refetch()}>
                {t('actions.retry')}
              </Button>
            </div>
          ) : null}
          {balances.length ? (
            stockList
          ) : !list.isError ? (
            <EmptyState
              icon={Package}
              title={t(filtered ? 'empty.filtered' : 'empty.title')}
              description={t('empty.body')}
              actions={filtered ? clearButton : undefined}
            />
          ) : null}
          {list.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="outline"
                aria-disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}
              >
                {t(list.isFetchingNextPage ? 'loading' : 'actions.loadMore')}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </InventoryFrame>
  );
}

function StockContent() {
  const me = useMe();
  return me.data ? <StockTab me={me.data} /> : null;
}

export default function Page() {
  return (
    <InventoryGate>
      <StockContent />
    </InventoryGate>
  );
}
