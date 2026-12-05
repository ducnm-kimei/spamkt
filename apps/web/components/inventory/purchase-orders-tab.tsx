'use client';

import { useQueryClient } from '@tanstack/react-query';
import { ClipboardList } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { ME_QUERY_KEY, type Me } from '@/lib/auth/use-me';
import { manageCoversBranch, manageCoversCentral } from '@/lib/inventory/access';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import {
  PURCHASE_ORDERS_KEY,
  purchaseOrderDetailKey,
  useApprovePurchaseOrder,
  usePurchaseOrderApprovalSettings,
  usePurchaseOrderDetail,
  usePurchaseOrders,
  type PurchaseOrder,
  type PurchaseOrderDetail,
  type PurchaseOrderFilters,
  type PurchaseOrderStatus,
} from '@/lib/inventory/purchase-orders';
import { INVENTORY_AVAILABILITY_QUERY_KEY } from '@/lib/inventory/queries';
import { useSuppliers } from '@/lib/inventory/suppliers';
import { useWarehouses, type Warehouse } from '@/lib/inventory/warehouses';
import { InventoryFrame } from './inventory-frame';

const statuses: PurchaseOrderStatus[] = [
  'draft',
  'approved',
  'partially_received',
  'completed',
  'cancelled',
];
const tones = {
  draft: 'neutral',
  approved: 'brand',
  partially_received: 'warning',
  completed: 'success',
  cancelled: 'neutral',
} as const;
const isAccessError = (error: unknown): error is ApiError =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

export function PurchaseOrdersTab({ me, generation }: Readonly<{ me: Me; generation: number }>) {
  const t = useTranslations('inventory.purchaseOrders');
  const formatter = useFormatter();
  const errorText = useInventoryErrorText();
  const session = useAuthSession();
  const client = useQueryClient();
  const id = useId();
  const searchParams = useSearchParams();
  const selectedId = searchParams.get('id')?.toLowerCase();
  const [filters, setFilters] = useState<PurchaseOrderFilters>({});
  const [draftFilters, setDraftFilters] = useState({ status: '', supplierId: '', warehouseId: '' });
  const list = usePurchaseOrders(generation, filters);
  const detail = usePurchaseOrderDetail(generation, selectedId ?? null);
  const suppliers = useSuppliers({ status: 'all' });
  const warehouses = useWarehouses({ status: 'all' });
  const {
    hasNextPage: moreSuppliers,
    isFetching: fetchingSuppliers,
    isError: supplierError,
    fetchNextPage: nextSuppliers,
  } = suppliers;
  const {
    hasNextPage: moreWarehouses,
    isFetching: fetchingWarehouses,
    isError: warehouseError,
    fetchNextPage: nextWarehouses,
  } = warehouses;
  useEffect(() => {
    if (moreSuppliers && !fetchingSuppliers && !supplierError)
      void nextSuppliers({ cancelRefetch: false });
  }, [moreSuppliers, fetchingSuppliers, supplierError, nextSuppliers]);
  useEffect(() => {
    if (moreWarehouses && !fetchingWarehouses && !warehouseError)
      void nextWarehouses({ cancelRefetch: false });
  }, [moreWarehouses, fetchingWarehouses, warehouseError, nextWarehouses]);

  const accessError = [list.error, detail.error, suppliers.error, warehouses.error].find(
    isAccessError,
  );
  const pageAccessError = [list.error, suppliers.error, warehouses.error].find(isAccessError);
  useEffect(() => {
    if (accessError?.status === 403 && session.identityGeneration() === generation) {
      void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
      void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
    }
  }, [accessError, client, generation, session]);

  const failure = (error: unknown, title: string, retry: () => unknown) => (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 rounded-card border border-danger bg-danger-soft p-4"
    >
      <div>
        <p>{title}</p>
        <p className="text-sm">{errorText(error)}</p>
      </div>
      <Button variant="outline" onClick={() => void retry()}>
        {t('retry')}
      </Button>
    </div>
  );
  const retryCatalogs = () => {
    if (suppliers.isError) void suppliers.refetch();
    if (warehouses.isError) void warehouses.refetch();
  };
  if (pageAccessError) {
    return (
      <InventoryFrame me={me}>
        {failure(pageAccessError, t('loadError'), () => {
          if (list.isError) void list.refetch();
          if (detail.isError) void detail.refetch();
          retryCatalogs();
        })}
      </InventoryFrame>
    );
  }

  const supplierItems = suppliers.data?.pages.flatMap((page) => page.items) ?? [];
  const warehouseItems = warehouses.data?.pages.flatMap((page) => page.items) ?? [];
  const supplierNames = new Map(supplierItems.map((item) => [item.id.toLowerCase(), item.name]));
  const warehouseNames = new Map(warehouseItems.map((item) => [item.id.toLowerCase(), item.name]));
  const supplierName = (order: PurchaseOrder) =>
    supplierNames.get(order.supplierId.toLowerCase()) ?? `${t('supplier')} · ${order.supplierId}`;
  const warehouseName = (order: PurchaseOrder) =>
    warehouseNames.get(order.warehouseId.toLowerCase()) ??
    `${t('warehouse')} · ${order.warehouseId}`;
  const selectedDetail =
    !detail.isError && detail.data?.id.toLowerCase() === selectedId ? detail.data : undefined;
  const orders = [
    ...new Map(
      (list.data?.pages.flatMap((page) => page.items) ?? []).map((order) => [
        order.id.toLowerCase(),
        order,
      ]),
    ).values(),
  ];
  const filtered = !!filters.status || !!filters.supplierId || !!filters.warehouseId;
  const clear = () => {
    setDraftFilters({ status: '', supplierId: '', warehouseId: '' });
    setFilters({});
  };
  const orderLink = (order: PurchaseOrder) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set('id', order.id);
    return (
      <Button
        asChild
        variant="link"
        className="h-auto min-h-11 max-w-full whitespace-normal break-all px-0 text-left aria-[current=true]:underline"
      >
        <Link
          href={`/kho/don-dat-hang?${params.toString()}`}
          scroll={false}
          aria-label={t('selectNamed', { code: order.code })}
          aria-current={selectedId === order.id.toLowerCase() ? 'true' : undefined}
        >
          {order.code}
        </Link>
      </Button>
    );
  };
  const statusBadges = (order: PurchaseOrder) => (
    <div className="flex flex-wrap gap-2">
      <Badge tone={tones[order.status]}>{t(`statuses.${order.status}`)}</Badge>
      {order.closedShort ? <Badge tone="warning">{t('closedShort')}</Badge> : null}
    </div>
  );
  const created = (order: PurchaseOrder) => (
    <time dateTime={order.createdAt}>
      {formatter.dateTime(new Date(order.createdAt), { dateStyle: 'short', timeStyle: 'short' })}
    </time>
  );
  const filterFields = [
    {
      key: 'status',
      label: t('status'),
      all: t('allStatuses'),
      pending: false,
      options: statuses.map((value) => ({ value, label: t(`statuses.${value}`) })),
    },
    {
      key: 'supplierId',
      label: t('supplier'),
      all: t('allSuppliers'),
      pending: suppliers.isPending,
      options: supplierItems.map((item) => ({
        value: item.id,
        label: item.status === 'archived' ? t('archived', { name: item.name }) : item.name,
      })),
    },
    {
      key: 'warehouseId',
      label: t('warehouse'),
      all: t('allWarehouses'),
      pending: warehouses.isPending,
      options: warehouseItems.map((item) => ({
        value: item.id,
        label: item.status === 'archived' ? t('archived', { name: item.name }) : item.name,
      })),
    },
  ] as const;

  return (
    <InventoryFrame me={me}>
      <div>
        <h2 className="text-lg font-semibold">{t('title')}</h2>
        <p className="text-sm text-ink-muted">{t('description')}</p>
      </div>
      <form
        aria-label={t('filtersLabel')}
        className="flex flex-col gap-3 rounded-card border border-line bg-surface-raised p-4 sm:flex-row sm:flex-wrap sm:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          setFilters({
            ...(draftFilters.status ? { status: draftFilters.status as PurchaseOrderStatus } : {}),
            ...(draftFilters.supplierId ? { supplierId: draftFilters.supplierId } : {}),
            ...(draftFilters.warehouseId ? { warehouseId: draftFilters.warehouseId } : {}),
          });
        }}
      >
        {filterFields.map((field) => (
          <div key={field.key} className="flex min-w-0 flex-1 flex-col gap-1.5">
            <label htmlFor={`${id}-${field.key}`} className="text-sm font-medium">
              {field.label}
            </label>
            <select
              id={`${id}-${field.key}`}
              value={draftFilters[field.key]}
              disabled={field.pending}
              onChange={(event) =>
                setDraftFilters((current) => ({ ...current, [field.key]: event.target.value }))
              }
              className="h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
            >
              <option value="">{field.all}</option>
              {field.options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        ))}
        <Button type="submit" variant="outline">
          {t('apply')}
        </Button>
        {filtered ? (
          <Button variant="ghost" onClick={clear}>
            {t('clear')}
          </Button>
        ) : null}
      </form>
      {suppliers.isError || warehouses.isError
        ? failure(suppliers.error ?? warehouses.error, t('catalogError'), retryCatalogs)
        : null}
      {list.isPending ? (
        <div role="status" aria-label={t('loading')} className="flex flex-col gap-3">
          <Skeleton className="h-14" />
          <Skeleton className="h-36" />
          <Skeleton className="h-36" />
        </div>
      ) : (
        <>
          {list.isError
            ? failure(list.error, t('loadError'), () =>
                list.isFetchNextPageError
                  ? list.fetchNextPage({ cancelRefetch: false })
                  : list.refetch(),
              )
            : null}
          {orders.length ? (
            <>
              <div className="hidden rounded-card border border-line bg-surface-raised md:block">
                <table className="w-full table-fixed text-left text-sm">
                  <caption className="sr-only">{t('caption')}</caption>
                  <thead className="border-b border-line text-ink-muted">
                    <tr>
                      {(
                        ['code', 'status', 'supplier', 'warehouse', 'lines', 'createdAt'] as const
                      ).map((column) => (
                        <th key={column} scope="col" className="p-3 font-medium">
                          {t(column)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {orders.map((order) => (
                      <tr key={order.id} className="align-top">
                        <th scope="row" className="break-words p-3">
                          {orderLink(order)}
                        </th>
                        <td className="p-3">{statusBadges(order)}</td>
                        <td className="break-words p-3">{supplierName(order)}</td>
                        <td className="break-words p-3">{warehouseName(order)}</td>
                        <td className="p-3">{t('lineCount', { count: order.lineCount })}</td>
                        <td className="p-3 text-ink-muted">{created(order)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <ul aria-label={t('caption')} className="flex flex-col gap-3 md:hidden">
                {orders.map((order) => (
                  <li
                    key={order.id}
                    className="min-w-0 rounded-card border border-line bg-surface-raised p-4"
                  >
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <h3 className="min-w-0">{orderLink(order)}</h3>
                      {statusBadges(order)}
                    </div>
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
                      <dt className="text-ink-muted">{t('supplier')}</dt>
                      <dd className="break-words">{supplierName(order)}</dd>
                      <dt className="text-ink-muted">{t('warehouse')}</dt>
                      <dd className="break-words">{warehouseName(order)}</dd>
                      <dt className="text-ink-muted">{t('lines')}</dt>
                      <dd>{t('lineCount', { count: order.lineCount })}</dd>
                      <dt className="text-ink-muted">{t('createdAt')}</dt>
                      <dd>{created(order)}</dd>
                    </dl>
                  </li>
                ))}
              </ul>
            </>
          ) : !list.isError ? (
            <EmptyState
              icon={ClipboardList}
              title={t(filtered ? 'filteredEmpty' : 'empty')}
              description={t(filtered ? 'filteredEmptyBody' : 'emptyBody')}
            />
          ) : null}
          {list.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="outline"
                aria-disabled={list.isFetchingNextPage || list.isRefetching}
                onClick={() => void list.fetchNextPage({ cancelRefetch: false })}
              >
                {t(list.isFetchingNextPage ? 'loadingMore' : 'loadMore')}
              </Button>
            </div>
          ) : null}
        </>
      )}
      {selectedId ? (
        <section
          aria-label={t('detail.region')}
          className="flex min-w-0 flex-col gap-4 rounded-card border border-line bg-surface-raised p-4 sm:p-5"
        >
          {detail.isPending ? (
            <div role="status" aria-busy="true" className="flex flex-col gap-3">
              <span className="sr-only">{t('detail.loading')}</span>
              <Skeleton className="h-7 w-2/3" />
              <Skeleton className="h-20" />
              <Skeleton className="h-24" />
            </div>
          ) : null}
          {detail.isError
            ? failure(detail.error, t('detail.loadError'), () => detail.refetch())
            : null}
          {selectedDetail ? (
            <>
              <header className="flex min-w-0 flex-col gap-2">
                <h3 className="break-all text-lg font-semibold">{selectedDetail.code}</h3>
                {statusBadges(selectedDetail)}
              </header>
              <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
                <dt className="text-ink-muted">{t('supplier')}</dt>
                <dd className="break-words">{supplierName(selectedDetail)}</dd>
                <dt className="text-ink-muted">{t('warehouse')}</dt>
                <dd className="break-words">{warehouseName(selectedDetail)}</dd>
                <dt className="text-ink-muted">{t('detail.note')}</dt>
                <dd className="break-words">{selectedDetail.note ?? t('detail.noNote')}</dd>
              </dl>
              <ul aria-label={t('detail.lines')} className="grid min-w-0 gap-3 sm:grid-cols-2">
                {selectedDetail.lines.map((line) => (
                  <li key={line.id} className="min-w-0 rounded-control border border-line p-3">
                    <h4 className="mb-3 font-medium">
                      {t('detail.line', { number: line.lineNo })}
                    </h4>
                    <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
                      <dt className="text-ink-muted">{t('detail.product')}</dt>
                      <dd className="break-all">{line.productId}</dd>
                      <dt className="text-ink-muted">{t('detail.orderedQuantity')}</dt>
                      <dd className="break-words">
                        {line.orderedEnteredQuantity} {line.orderedUnit}
                      </dd>
                      <dt className="text-ink-muted">{t('detail.baseQuantity')}</dt>
                      <dd>{line.orderedQuantity}</dd>
                      <dt className="text-ink-muted">{t('detail.unitFactor')}</dt>
                      <dd>{line.orderedUnitFactor}</dd>
                      <dt className="text-ink-muted">{t('detail.receivedQuantity')}</dt>
                      <dd>{line.receivedQuantity}</dd>
                    </dl>
                  </li>
                ))}
              </ul>
              {selectedDetail.status === 'draft' ? (
                <PurchaseOrderApproval
                  key={selectedDetail.id.toLowerCase()}
                  me={me}
                  generation={generation}
                  order={selectedDetail}
                  refreshing={detail.isFetching}
                  warehouse={
                    !warehouses.isPending && !warehouses.isError && !warehouses.isFetching
                      ? warehouseItems.find(
                          (item) =>
                            item.id.toLowerCase() === selectedDetail.warehouseId.toLowerCase(),
                        )
                      : undefined
                  }
                />
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}
    </InventoryFrame>
  );
}

function PurchaseOrderApproval({
  me,
  generation,
  order,
  warehouse,
  refreshing,
}: Readonly<{
  me: Me;
  generation: number;
  order: PurchaseOrderDetail;
  warehouse: Warehouse | undefined;
  refreshing: boolean;
}>) {
  const t = useTranslations('inventory.purchaseOrders.approval');
  const common = useTranslations('inventory.purchaseOrders');
  const errorText = useInventoryErrorText();
  const session = useAuthSession();
  const client = useQueryClient();
  const active = useRef(false);
  const sending = useRef(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const current = () => active.current && session.identityGeneration() === generation;
  const coversWarehouse = (user: Me) =>
    warehouse !== undefined &&
    warehouse.id.toLowerCase() === order.warehouseId.toLowerCase() &&
    (warehouse.branchId === null
      ? manageCoversCentral(user)
      : manageCoversBranch(user, warehouse.branchId));
  const canManageDraft = order.status === 'draft' && coversWarehouse(me);
  const settings = usePurchaseOrderApprovalSettings(generation, canManageDraft);
  const approval = useApprovePurchaseOrder(generation);
  const settingsReady = settings.isSuccess && !settings.isFetching;
  const creatorBlocked =
    settingsReady &&
    settings.data.requireSecondApprover &&
    me.user.id.toLowerCase() === order.createdBy.toLowerCase();
  const accessError = [settings.error, error].find(isAccessError);
  useEffect(() => {
    if (accessError?.status === 403 && session.identityGeneration() === generation) {
      void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
      void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
    }
  }, [accessError, client, generation, session]);

  async function approve() {
    const latestMe = client.getQueryData<Me>(ME_QUERY_KEY);
    const latestOrder = client.getQueryData<PurchaseOrderDetail>(
      purchaseOrderDetailKey(generation, order.id.toLowerCase()),
    );
    if (
      !current() ||
      sending.current ||
      approval.isPending ||
      approval.isSuccess ||
      refreshing ||
      !canManageDraft ||
      !settingsReady ||
      !latestMe ||
      !coversWarehouse(latestMe) ||
      latestOrder?.status !== 'draft' ||
      latestOrder.version !== order.version ||
      (settings.data.requireSecondApprover &&
        latestMe.user.id.toLowerCase() === order.createdBy.toLowerCase())
    )
      return;
    sending.current = true;
    try {
      await approval.mutateAsync({ id: order.id, expectedVersion: order.version });
      if (!current()) return;
      setError(null);
      void client.invalidateQueries({ queryKey: [...PURCHASE_ORDERS_KEY, generation] });
    } catch (cause) {
      if (current()) setError(cause);
    } finally {
      sending.current = false;
    }
  }

  return (
    <div className="flex flex-col items-start gap-3">
      {canManageDraft && !settingsReady && !settings.isError ? (
        <p role="status" aria-label={t('settingsLoading')} className="text-sm text-ink-muted">
          {t('settingsLoading')}
        </p>
      ) : null}
      {canManageDraft && settings.isError ? (
        <div role="alert" aria-label={t('settingsError')}>
          <Notice tone="danger">
            <p className="font-medium">{t('settingsError')}</p>
            <p>{errorText(settings.error)}</p>
            <Button
              variant="outline"
              aria-disabled={settings.isFetching}
              onClick={() => void settings.refetch({ cancelRefetch: false })}
            >
              {common('retry')}
            </Button>
          </Notice>
        </div>
      ) : null}
      {canManageDraft && creatorBlocked ? <Notice live>{t('creatorBlocked')}</Notice> : null}
      {error ? (
        <div role="alert" aria-label={t('error')}>
          <Notice tone="danger">
            <p className="font-medium">{t('error')}</p>
            <p>
              {error instanceof ApiError && error.code === 'SECOND_APPROVER_REQUIRED'
                ? t('creatorBlocked')
                : errorText(error)}
            </p>
          </Notice>
        </div>
      ) : null}
      {canManageDraft && settingsReady && !creatorBlocked ? (
        <Button
          aria-disabled={approval.isPending || approval.isSuccess || refreshing}
          aria-busy={approval.isPending}
          onClick={() => void approve()}
        >
          {t(approval.isPending ? 'pending' : 'submit')}
        </Button>
      ) : null}
    </div>
  );
}
