'use client';

import { Warehouse as WarehouseIcon } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import { ME_QUERY_KEY, type Me } from '@/lib/auth/use-me';
import { canManageAll, manageCoversBranch, manageCoversCentral } from '@/lib/inventory/access';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import { INVENTORY_AVAILABILITY_QUERY_KEY } from '@/lib/inventory/queries';
import { isAbort, useIdentityGeneration } from '@/lib/inventory/settings';
import {
  useArchiveWarehouse,
  useRestoreWarehouse,
  useSetDefaultWarehouse,
  useWarehouses,
  type Warehouse,
  type WarehouseFilters as Filters,
} from '@/lib/inventory/warehouses';
import { InventoryFrame } from './inventory-frame';
import { WarehouseFormDialog } from './warehouse-form-dialog';

function WarehouseStatus({ warehouse }: Readonly<{ warehouse: Warehouse }>) {
  const t = useTranslations('inventory.warehouses');
  return (
    <div className="flex flex-wrap gap-2">
      <Badge tone={warehouse.status === 'active' ? 'success' : 'neutral'}>
        {t(`status.${warehouse.status}`)}
      </Badge>
      {warehouse.isDefault ? <Badge tone="brand">{t('defaultBadge')}</Badge> : null}
    </div>
  );
}

export function WarehousesPanel({
  me,
  embedded = false,
}: Readonly<{ me: Me; embedded?: boolean }>) {
  const t = useTranslations('inventory.warehouses');
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const [filters, setFilters] = useState<Filters>({ status: 'active' });
  const [draft, setDraft] = useState<Filters>({ status: 'active' });
  const list = useWarehouses(filters);
  const archive = useArchiveWarehouse();
  const restore = useRestoreWarehouse();
  const generation = useIdentityGeneration();
  const client = useQueryClient();
  const setDefault = useSetDefaultWarehouse(generation);
  const settingDefault = useRef(false);
  const titleId = useId();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [editor, setEditor] = useState<{ warehouse: Warehouse | null; key: number }>({
    warehouse: null,
    key: 0,
  });
  const [formOpen, setFormOpen] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<Warehouse | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const fullScope = canManageAll(me);
  const busy = archive.isPending || restore.isPending || setDefault.isPending;
  const warehouses = list.data?.pages.flatMap((page) => page.items) ?? [];
  const filtered = Boolean(filters.branchId) || filters.status !== 'active';
  const visibleBranches = fullScope
    ? me.branches
    : me.branches.filter((branch) => manageCoversBranch(me, branch.id));
  const canCreate = fullScope || visibleBranches.length > 0;
  const openForm = (warehouse: Warehouse | null) => {
    setEditor((current) => ({ warehouse, key: current.key + 1 }));
    setFormOpen(true);
  };
  const allowedToManage = (warehouse: Warehouse) =>
    warehouse.branchId === null
      ? manageCoversCentral(me)
      : manageCoversBranch(me, warehouse.branchId);
  // A branch default only: the central warehouse never is one (US-KHO-06).
  const canSetDefault = (warehouse: Warehouse) =>
    warehouse.status === 'active' &&
    !warehouse.isDefault &&
    warehouse.branchId !== null &&
    manageCoversBranch(me, warehouse.branchId);
  const makeDefault = (warehouse: Warehouse) => {
    if (settingDefault.current || setDefault.isPending || !canSetDefault(warehouse)) return;
    settingDefault.current = true;
    setActionError(null);
    setDefault.mutate(
      { id: warehouse.id, expectedVersion: warehouse.version },
      {
        onSuccess: () => {
          if (mounted.current) toast({ title: t('success.defaultSet', { name: warehouse.name }) });
        },
        onError: (error) => {
          if (isAbort(error) || !mounted.current) return;
          setActionError(error);
          if (error instanceof ApiError && error.status === 403) {
            void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
            void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
          }
        },
        onSettled: () => {
          settingDefault.current = false;
        },
      },
    );
  };
  const createButton = (
    <Button disabled={list.isPending || list.isError} onClick={() => openForm(null)}>
      {t('actions.create')}
    </Button>
  );

  const groups = [
    ...me.branches.flatMap((branch) => {
      const items = warehouses.filter((warehouse) => warehouse.branchId === branch.id);
      return items.length ? [{ name: branch.name, items }] : [];
    }),
    ...(() => {
      const items = warehouses.filter((warehouse) => warehouse.branchId === null);
      return items.length ? [{ name: t('central'), items }] : [];
    })(),
    ...(() => {
      const known = new Set([...me.branches.map(({ id }) => id), '']);
      const items = warehouses.filter(
        (warehouse) => warehouse.branchId !== null && !known.has(warehouse.branchId),
      );
      return items.length ? [{ name: t('unknownBranch'), items }] : [];
    })(),
  ];

  const body: ReactNode = (
    <>
      <form
        className="flex flex-wrap items-end gap-3 rounded-card border border-line bg-surface-raised p-4"
        onSubmit={(event) => {
          event.preventDefault();
          setFilters(draft);
        }}
      >
        <div className="flex min-w-44 flex-1 flex-col gap-1.5">
          <label htmlFor="warehouse-branch-filter" className="text-sm font-medium">
            {t('form.branch')}
          </label>
          <select
            id="warehouse-branch-filter"
            value={draft.branchId ?? ''}
            className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand pointer-fine:text-sm"
            onChange={(event) =>
              setDraft((current) => ({ ...current, branchId: event.target.value || undefined }))
            }
          >
            <option value="">{t('filters.allBranches')}</option>
            {me.branches.map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.name}
              </option>
            ))}
          </select>
        </div>
        <div className="flex min-w-36 flex-1 flex-col gap-1.5">
          <label htmlFor="warehouse-status-filter" className="text-sm font-medium">
            {t('columns.status')}
          </label>
          <select
            id="warehouse-status-filter"
            value={draft.status ?? 'active'}
            className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand pointer-fine:text-sm"
            onChange={(event) => {
              const value = event.target.value;
              if (value === 'active' || value === 'archived' || value === 'all')
                setDraft((current) => ({ ...current, status: value }));
            }}
          >
            <option value="active">{t('status.active')}</option>
            <option value="archived">{t('status.archived')}</option>
            <option value="all">{t('filters.allStatuses')}</option>
          </select>
        </div>
        <Button type="submit" variant="outline">
          {t('filters.apply')}
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            setDraft({ status: 'active' });
            setFilters({ status: 'active' });
          }}
        >
          {t('filters.clear')}
        </Button>
      </form>
      {actionError && !archiveOpen ? (
        <p
          role="alert"
          className="rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
        >
          {errorText(actionError)}
        </p>
      ) : null}
      {list.isPending ? (
        <div role="status" aria-label={t('loading')} className="flex flex-col gap-3">
          <Skeleton className="h-14" />
          <Skeleton className="h-36" />
          <Skeleton className="h-36" />
        </div>
      ) : (
        <>
          {list.isError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-3 rounded-card border border-danger bg-danger-soft p-4"
            >
              <div>
                <p>{t('loadError')}</p>
                <p className="text-sm">{errorText(list.error)}</p>
              </div>
              <Button variant="outline" onClick={() => void list.refetch()}>
                {t('actions.retry')}
              </Button>
            </div>
          ) : null}
          {groups.length > 0 ? (
            <div className="flex flex-col gap-5">
              {groups.map(({ name, items }) => (
                <section
                  key={name}
                  role="region"
                  aria-label={name}
                  className="rounded-card border border-line bg-surface-raised p-4"
                >
                  <div className="mb-3 flex items-center justify-between gap-3 border-b border-line pb-3">
                    <h2 className="text-base font-semibold">{name}</h2>
                    <span className="text-xs text-ink-muted">
                      {t('warehouseCount', { count: items.length })}
                    </span>
                  </div>
                  <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    {items.map((warehouse) => (
                      <li
                        key={warehouse.id}
                        className="min-w-0 rounded-control border border-line bg-surface p-4"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0">
                            <h3 className="break-words font-semibold">{warehouse.name}</h3>
                          </div>
                          <WarehouseStatus warehouse={warehouse} />
                        </div>
                        {allowedToManage(warehouse) ? (
                          <div className="mt-3 flex flex-wrap gap-1 border-t border-line pt-2">
                            {canSetDefault(warehouse) ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-disabled={busy}
                                aria-label={t('actions.setDefaultNamed', { name: warehouse.name })}
                                onClick={() => makeDefault(warehouse)}
                              >
                                {t('actions.setDefault')}
                              </Button>
                            ) : null}
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-disabled={busy}
                              aria-label={t('actions.renameNamed', { name: warehouse.name })}
                              onClick={() => openForm(warehouse)}
                            >
                              {t('actions.rename')}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-disabled={busy}
                              aria-label={t(
                                warehouse.status === 'archived'
                                  ? 'actions.restoreNamed'
                                  : 'actions.archiveNamed',
                                { name: warehouse.name },
                              )}
                              onClick={() => {
                                if (warehouse.status === 'archived') {
                                  setActionError(null);
                                  void restore.mutateAsync(warehouse.id).then(
                                    () => toast({ title: t('success.restored') }),
                                    (error: unknown) => setActionError(error),
                                  );
                                } else {
                                  setActionError(null);
                                  setArchiveTarget(warehouse);
                                  setArchiveOpen(true);
                                }
                              }}
                            >
                              {t(
                                warehouse.status === 'archived'
                                  ? 'actions.restore'
                                  : 'actions.archive',
                              )}
                            </Button>
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          ) : !list.isError ? (
            <EmptyState
              icon={WarehouseIcon}
              title={t(filtered ? 'empty.filtered' : 'empty.title')}
              description={t(filtered ? 'empty.filteredBody' : 'empty.body')}
              actions={
                filtered ? (
                  <Button
                    variant="outline"
                    onClick={() => {
                      setDraft({ status: 'active' });
                      setFilters({ status: 'active' });
                    }}
                  >
                    {t('filters.clear')}
                  </Button>
                ) : canCreate ? (
                  createButton
                ) : undefined
              }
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
      {canCreate ? (
        <WarehouseFormDialog
          key={editor.key}
          warehouse={editor.warehouse}
          open={formOpen}
          branches={visibleBranches}
          canManageAll={fullScope}
          onOpenChange={setFormOpen}
        />
      ) : null}
      {fullScope || warehouses.some(allowedToManage) ? (
        <Dialog
          open={archiveOpen}
          onOpenChange={(next) => {
            if (!archive.isPending) setArchiveOpen(next);
          }}
          title={t('archive.title')}
          description={t('archive.description', { name: archiveTarget?.name ?? '' })}
          dismissOnBackdrop={false}
          footer={
            <>
              <Button
                variant="outline"
                aria-disabled={archive.isPending}
                onClick={() => setArchiveOpen(false)}
              >
                {t('actions.cancel')}
              </Button>
              <Button
                aria-disabled={archive.isPending}
                onClick={async () => {
                  if (!archiveTarget) return;
                  setActionError(null);
                  try {
                    await archive.mutateAsync(archiveTarget.id);
                    setArchiveOpen(false);
                    toast({ title: t('success.archived') });
                  } catch (error) {
                    setActionError(error);
                  }
                }}
              >
                {t('archive.confirm')}
              </Button>
            </>
          }
        >
          {actionError ? (
            <p role="alert" className="text-sm text-danger">
              {errorText(actionError)}
            </p>
          ) : null}
        </Dialog>
      ) : null}
    </>
  );

  if (embedded) {
    return (
      <section aria-labelledby={titleId} className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 id={titleId} className="text-lg font-semibold">
              {t('settingsTitle')}
            </h2>
            <p className="text-sm text-ink-muted">{t('settingsDescription')}</p>
          </div>
          {canCreate ? createButton : null}
        </div>
        {body}
      </section>
    );
  }
  return (
    <InventoryFrame me={me} actions={canCreate ? createButton : undefined}>
      {body}
    </InventoryFrame>
  );
}
