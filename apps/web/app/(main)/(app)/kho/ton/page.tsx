'use client';

import { Package, Plus } from 'lucide-react';
import { Fragment, useId, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { InventoryFrame } from '@/components/inventory/inventory-frame';
import { InventoryGate } from '@/components/inventory/inventory-gate';
import {
  canWriteMinimums,
  coversMinimumWarehouse,
  MinLevelEditor,
  useMinimumEditor,
  type MinimumSeed,
} from '@/components/inventory/min-levels-panel';
import { ProductSelect, WarehouseSelect } from '@/components/inventory/stock-pickers';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { localDate } from '@/lib/appointments/model';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { formatVnd } from '@/lib/booking/services';
import { DocumentFormDialog } from '@/components/inventory/document-form-dialog';
import { canViewCost } from '@/lib/inventory/access';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import { writableWarehouses } from '@/lib/inventory/document-form';
import { useLowStockAlerts, useMinimumProducts, useMinLevels } from '@/lib/inventory/min-levels';
import type { Product } from '@/lib/inventory/products';
import { useIdentityGeneration, useInventorySettings } from '@/lib/inventory/settings';
import { projectStockMinimumRows } from '@/lib/inventory/stock-minimum-view';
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
  const generation = useIdentityGeneration();
  // Settings first: the expiry badges wait for the configured threshold, never a silent default.
  const settings = useInventorySettings(generation);
  const [warehouseId, setWarehouseId] = useState('');
  const [product, setProduct] = useState<Product | null>(null);
  const filters: StockFilters = {
    ...(warehouseId ? { warehouseId } : {}),
    ...(product ? { productId: product.id } : {}),
  };
  const [documentOpen, setDocumentOpen] = useState(false);
  const [documentKey, setDocumentKey] = useState(0);
  const { warehouses, isPending: warehousesPending } = useAllWarehouses();
  const writable = writableWarehouses(me, warehouses);
  const canCreateDocument = can(me, 'inventory.manage') && writable.length > 0;
  const list = useStockBalances(filters);
  const minimums = useMinLevels(generation, undefined);
  const lowStock = useLowStockAlerts(generation);
  const writableMinimums = canWriteMinimums(me);
  useMinimumProducts(generation, writableMinimums);
  const editor = useMinimumEditor();
  const balances = list.data?.pages.flatMap((page) => page.items) ?? [];
  const projected = projectStockMinimumRows({
    balances,
    levels: minimums.data ?? [],
    lowStockAlerts: lowStock.data ?? [],
    balancesComplete: list.isSuccess && !list.hasNextPage,
    // A synthetic zero row waits for every minimum and low-stock page.
    levelsComplete: minimums.isSuccess && lowStock.isSuccess,
    lowStockComplete: lowStock.isSuccess,
    filters,
  });
  const warehouseById = new Map(
    warehouses.map((warehouse) => [warehouse.id.toLowerCase(), warehouse]),
  );
  const filtered = !!filters.warehouseId || !!filters.productId;
  const clear = () => {
    setWarehouseId('');
    setProduct(null);
  };
  const clearButton = filtered ? (
    <Button variant="ghost" onClick={clear}>
      {t('actions.clear')}
    </Button>
  ) : null;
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
  ) : null;
  const minimumAction =
    writableMinimums && !warehousesPending ? (
      <Button variant="outline" onClick={() => editor.openEditor(null)}>
        {t('actions.configureMinimum')}
      </Button>
    ) : null;
  const actions =
    documentAction || minimumAction ? (
      <>
        {minimumAction}
        {documentAction}
      </>
    ) : undefined;
  const today = localDate(new Date().toISOString());
  const warnDays = settings.data?.expiryAlertDays;
  const showCost = canViewCost(me);
  const columns = [
    'warehouse',
    'product',
    'lot',
    'expiry',
    ...(showCost ? (['cost'] as const) : []),
    'quantity',
    'minimum',
    'status',
  ] as const;
  const tones = { ok: 'success', expiring: 'warning', expired: 'danger' } as const;
  const rows = projected.map((row) => {
    const warehouse = warehouseById.get(row.warehouseId);
    const warehouseName = warehouse?.name ?? tw('unknownBranch');
    // Without the configured threshold only "expired" is certain; nothing else is guessed.
    const status = row.synthetic
      ? null
      : warnDays !== undefined
        ? expiryStatus(row.expiryDate, today, warnDays)
        : row.expiryDate !== null && row.expiryDate < today
          ? 'expired'
          : null;
    const seed: MinimumSeed =
      row.minQuantity !== null && row.minimumVersion !== null
        ? {
            warehouseId: row.warehouseId,
            productId: row.productId,
            productLabel: `${row.productCode} · ${row.productName}`,
            minQuantity: row.minQuantity,
            version: row.minimumVersion,
          }
        : null;
    const editable =
      writableMinimums &&
      seed !== null &&
      warehouse !== undefined &&
      coversMinimumWarehouse(me, warehouse);
    return {
      key: row.key,
      cells: [
        warehouseName,
        <div key="product">
          {row.productName}
          <p className="font-mono text-xs text-ink-muted">{row.productCode}</p>
        </div>,
        row.lotCode ?? t('none'),
        row.expiryDate
          ? formatter.dateTime(new Date(`${row.expiryDate}T00:00:00+07:00`), {
              dateStyle: 'short',
            })
          : t('none'),
        ...(showCost ? [row.unitCostVnd == null ? t('none') : formatVnd(row.unitCostVnd)] : []),
        `${displayQuantity(row.quantity)} ${row.baseUnit}`,
        <div key="minimum" className="flex flex-wrap items-center gap-1">
          <span>
            {row.minQuantity !== null
              ? `${displayQuantity(row.minQuantity)} ${row.baseUnit}`
              : t('minimumNone')}
          </span>
          {editable ? (
            <Button
              variant="ghost"
              size="sm"
              aria-label={t('actions.editMinimumNamed', {
                product: row.productName,
                warehouse: warehouseName,
              })}
              onClick={() => editor.openEditor(seed)}
            >
              {t('actions.editMinimum')}
            </Button>
          ) : null}
        </div>,
        <div key="status" className="flex flex-wrap gap-1">
          {status ? <Badge tone={tones[status]}>{t(`status.${status}`)}</Badge> : null}
          {row.lowStock === true ? <Badge tone="warning">{t('lowStock')}</Badge> : null}
        </div>,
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
    <InventoryFrame me={me} actions={actions}>
      {writableMinimums && editor.open ? (
        <MinLevelEditor
          key={editor.key}
          me={me}
          generation={generation}
          warehouses={warehouses}
          warehousesReady={!warehousesPending}
          seed={editor.seed}
          onClose={editor.closeEditor}
        />
      ) : null}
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
      {settings.isPending ? (
        <Notice live>{t('settingsPending')}</Notice>
      ) : settings.isError ? (
        <Notice live tone="warning">
          {t('settingsError')}{' '}
          <Button variant="outline" size="sm" onClick={() => void settings.refetch()}>
            {t('actions.retrySettings')}
          </Button>
        </Notice>
      ) : null}
      {minimums.isError || lowStock.isError ? (
        <Notice live tone="warning">
          {t('minimumsError')}{' '}
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (minimums.isError) void minimums.refetch();
              if (lowStock.isError) void lowStock.refetch();
            }}
          >
            {t('actions.retryMinimums')}
          </Button>
        </Notice>
      ) : null}
      <form
        role="search"
        aria-label={t('filters.label')}
        onSubmit={(event) => event.preventDefault()}
        className="grid gap-3 rounded-card border border-line bg-surface-raised p-4 sm:grid-cols-2 lg:flex lg:flex-nowrap lg:items-end"
      >
        <WarehouseSelect
          id={`${id}-warehouse`}
          label={t('filters.warehouse')}
          value={warehouseId}
          onChange={setWarehouseId}
          warehouses={warehouses}
          branches={me.branches}
          allLabel={t('allWarehouses')}
          className="min-w-0 lg:w-64 lg:flex-none"
        />
        <div className="min-w-0 sm:col-span-2 lg:col-span-1 lg:flex-1">
          <ProductSelect
            id={`${id}-product`}
            label={t('filters.product')}
            value={product}
            onChange={setProduct}
            status="all"
            allowAll
          />
        </div>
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
          {rows.length ? (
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
