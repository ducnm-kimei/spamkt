'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { useEffect, useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { ME_QUERY_KEY, type Me } from '@/lib/auth/use-me';
import {
  alertRowKey,
  inventoryReaderContext,
  protectedInventoryError,
  useAlerts,
  useAlertWarehouses,
  validInventoryId,
  type AlertKind,
} from '@/lib/inventory/alerts';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import { INVENTORY_AVAILABILITY_QUERY_KEY } from '@/lib/inventory/queries';
import { InventoryFrame } from './inventory-frame';
import { PendingIssuesPanel } from './pending-issues-panel';
import { StockAlertCard } from './stock-alert-card';

const kinds: AlertKind[] = ['low_stock', 'expiring', 'expired'];
const countKeys = { low_stock: 'lowStock', expiring: 'expiring', expired: 'expired' } as const;

export function AlertsTab({ me, generation }: Readonly<{ me: Me; generation: number }>) {
  const t = useTranslations('inventory.alerts');
  const params = useSearchParams();
  const initialKind = params.get('kind');
  const initialWarehouse = params.get('warehouseId');
  const malformed =
    (initialKind !== null &&
      initialKind !== 'pending' &&
      !kinds.includes(initialKind as AlertKind)) ||
    (initialWarehouse !== null && !validInventoryId(initialWarehouse));
  const [kind, setKind] = useState<AlertKind>(
    kinds.includes(initialKind as AlertKind) ? (initialKind as AlertKind) : 'low_stock',
  );
  const [warehouseId, setWarehouseId] = useState(
    initialWarehouse && validInventoryId(initialWarehouse) ? initialWarehouse.toLowerCase() : '',
  );
  const id = useId();
  const client = useQueryClient();
  const session = useAuthSession();
  const errorText = useInventoryErrorText();
  const access = inventoryReaderContext(me);
  const warehouses = useAlertWarehouses(generation, access);
  const list = useAlerts(generation, access, kind, warehouseId || undefined);
  const accessError = [list.error, warehouses.error].find(protectedInventoryError);
  useEffect(() => {
    if (accessError?.status === 403 && session.identityGeneration() === generation) {
      void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
      void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
    }
  }, [accessError, client, generation, session]);
  const rows = accessError
    ? []
    : [
        ...new Map(
          (list.data?.pages.flatMap((p) => p.items) ?? []).map((r) => [alertRowKey(r), r]),
        ).values(),
      ];
  const counts = list.data?.pages[0]?.counts;
  const warehouseItems = warehouses.isError ? [] : (warehouses.data ?? []);
  const clear = () => {
    setWarehouseId('');
    setKind('low_stock');
  };
  const retry = () => {
    if (warehouses.isError) void warehouses.refetch();
    if (list.isError)
      void (list.isFetchNextPageError
        ? list.fetchNextPage({ cancelRefetch: false })
        : list.refetch());
  };
  return (
    <InventoryFrame me={me}>
      <section aria-label={t('title')} className="flex min-w-0 flex-col gap-4">
        <h2 className="text-lg font-semibold">{t('title')}</h2>
        {malformed ? <p role="alert">{t('malformed')}</p> : null}
        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor={`${id}-warehouse`}>{t('warehouse')}</label>
          <select
            id={`${id}-warehouse`}
            value={warehouseId}
            disabled={warehouses.isPending}
            className="h-11 min-w-0 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-brand"
            onChange={(event) => setWarehouseId(event.target.value)}
          >
            <option value="">{t('allWarehouses')}</option>
            {warehouseItems.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </div>
        <div
          role="tablist"
          aria-label={t('kinds')}
          className="flex flex-wrap gap-2"
          onKeyDown={(event) => {
            const index = kinds.indexOf(kind);
            const next =
              event.key === 'ArrowRight'
                ? kinds[(index + 1) % kinds.length]
                : event.key === 'ArrowLeft'
                  ? kinds[(index + kinds.length - 1) % kinds.length]
                  : event.key === 'Home'
                    ? kinds[0]
                    : event.key === 'End'
                      ? kinds[kinds.length - 1]
                      : undefined;
            if (next) {
              event.preventDefault();
              setKind(next);
              document.getElementById(`${id}-${next}`)?.focus();
            }
          }}
        >
          {kinds.map((value) => (
            <Button
              key={value}
              role="tab"
              tabIndex={kind === value ? 0 : -1}
              id={`${id}-${value}`}
              aria-controls={`${id}-rows`}
              aria-selected={kind === value}
              variant={kind === value ? 'default' : 'outline'}
              onClick={() => setKind(value)}
            >
              {t(value)} ({counts?.[countKeys[value]] ?? 0})
            </Button>
          ))}
        </div>
        {list.isPending ? <p role="status">{t('loading')}</p> : null}
        {list.isError || warehouses.isError ? (
          <div role="alert" className="rounded-card border border-danger bg-danger-soft p-4">
            <p>{t('loadError')}</p>
            <p>{errorText(list.error ?? warehouses.error)}</p>
            <Button
              variant="outline"
              aria-disabled={list.isFetching || warehouses.isFetching}
              onClick={retry}
            >
              {t('retry')}
            </Button>
          </div>
        ) : null}
        <div id={`${id}-rows`} role="tabpanel" aria-labelledby={`${id}-${kind}`}>
          {rows.length ? (
            <ul className="grid min-w-0 gap-3 sm:grid-cols-2">
              {rows.map((row) => (
                <StockAlertCard
                  key={alertRowKey(row)}
                  row={row}
                  me={me}
                  warehouse={warehouseItems.find(
                    (w) => w.id.toLowerCase() === row.warehouseId.toLowerCase(),
                  )}
                />
              ))}
            </ul>
          ) : !list.isPending && !list.isError && !accessError ? (
            <p>{t(warehouseId ? 'filteredEmpty' : 'empty')}</p>
          ) : null}
        </div>
        {warehouseId ? (
          <Button variant="ghost" className="self-start" onClick={clear}>
            {t('clear')}
          </Button>
        ) : null}
        {list.hasNextPage && !accessError ? (
          <Button
            variant="outline"
            aria-disabled={list.isFetching}
            onClick={() => {
              if (!list.isFetching) void list.fetchNextPage({ cancelRefetch: false });
            }}
          >
            {t(list.isFetchingNextPage ? 'loading' : 'more')}
          </Button>
        ) : null}
      </section>
      <PendingIssuesPanel
        key={`${generation}-${warehouseId}`}
        me={me}
        generation={generation}
        warehouseId={warehouseId || undefined}
        warehouses={warehouseItems}
        count={counts?.pendingIssues ?? 0}
        focus={params.get('panel') === 'pending' || initialKind === 'pending'}
      />
    </InventoryFrame>
  );
}
