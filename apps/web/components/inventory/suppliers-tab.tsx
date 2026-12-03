'use client';

import { Building2, Plus } from 'lucide-react';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { can, type Me } from '@/lib/auth/use-me';
import { canManageAll } from '@/lib/inventory/access';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import { maskSupplierPhone } from '@/lib/inventory/supplier-form';
import {
  useArchiveSupplier,
  useRestoreSupplier,
  useSuppliers,
  type Supplier,
  type SupplierFilters as Filters,
} from '@/lib/inventory/suppliers';
import { InventoryFrame } from './inventory-frame';
import { SupplierFormDialog } from './supplier-form-dialog';

function SupplierActions({
  supplier,
  busy,
  onEdit,
  onArchive,
  onRestore,
}: Readonly<{
  supplier: Supplier;
  busy: boolean;
  onEdit: (supplier: Supplier) => void;
  onArchive: (supplier: Supplier) => void;
  onRestore: (supplier: Supplier) => void;
}>) {
  const t = useTranslations('inventory.suppliers');
  const archived = supplier.status === 'archived';
  return (
    <div className="flex flex-wrap gap-1">
      <Button
        variant="ghost"
        size="sm"
        aria-disabled={busy}
        aria-label={t('actions.editNamed', { name: supplier.name })}
        onClick={() => onEdit(supplier)}
      >
        {t('actions.edit')}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        aria-disabled={busy}
        aria-label={t(archived ? 'actions.restoreNamed' : 'actions.archiveNamed', {
          name: supplier.name,
        })}
        onClick={() => (archived ? onRestore(supplier) : onArchive(supplier))}
      >
        {t(archived ? 'actions.restore' : 'actions.archive')}
      </Button>
    </div>
  );
}

export function SuppliersTab({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('inventory.suppliers');
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const [filters, setFilters] = useState<Filters>({ status: 'active' });
  const [filterDraft, setFilterDraft] = useState<Filters>({ status: 'active' });
  const [queryDraft, setQueryDraft] = useState('');
  const list = useSuppliers(filters);
  const archive = useArchiveSupplier();
  const restore = useRestoreSupplier();
  const [editor, setEditor] = useState<{ supplier: Supplier | null; key: number }>({
    supplier: null,
    key: 0,
  });
  const [formOpen, setFormOpen] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<Supplier | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const manage = canManageAll(me);
  const showFullPhone = can(me, 'customer.phone.full');
  const busy = archive.isPending || restore.isPending;
  const suppliers = list.data?.pages.flatMap((page) => page.items) ?? [];
  const filtered = Boolean(filters.q) || filters.status !== 'active';
  const openForm = (supplier: Supplier | null) => {
    setEditor((current) => ({ supplier, key: current.key + 1 }));
    setFormOpen(true);
  };
  const createButton = (
    <Button disabled={list.isPending || list.isError} onClick={() => openForm(null)}>
      <Plus aria-hidden="true" />
      {t('actions.create')}
    </Button>
  );
  const actionsFor = (supplier: Supplier) => (
    <SupplierActions
      supplier={supplier}
      busy={busy}
      onEdit={openForm}
      onArchive={(target) => {
        setActionError(null);
        setArchiveTarget(target);
        setArchiveOpen(true);
      }}
      onRestore={async (target) => {
        setActionError(null);
        try {
          await restore.mutateAsync(target.id);
          toast({ title: t('success.restored') });
        } catch (error) {
          setActionError(error);
        }
      }}
    />
  );

  return (
    <InventoryFrame me={me} actions={manage ? createButton : undefined}>
      <form
        className="flex flex-wrap items-end gap-3 rounded-card border border-line bg-surface-raised p-4"
        onSubmit={(event) => {
          event.preventDefault();
          setFilters({ ...filterDraft, q: queryDraft.trim() });
        }}
      >
        <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1.5">
          <label htmlFor="supplier-q" className="text-sm font-medium">
            {t('filters.search')}
          </label>
          <input
            id="supplier-q"
            name="q"
            type="search"
            value={queryDraft}
            placeholder={t('filters.search')}
            onChange={(event) => setQueryDraft(event.target.value)}
            className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand pointer-fine:text-sm"
          />
        </div>
        <div className="flex min-w-36 flex-1 flex-col gap-1.5">
          <label htmlFor="supplier-status" className="text-sm font-medium">
            {t('columns.status')}
          </label>
          <select
            id="supplier-status"
            aria-label={t('columns.status')}
            className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand pointer-fine:text-sm"
            value={filterDraft.status ?? 'active'}
            onChange={(event) => {
              const value = event.target.value;
              if (value === 'active' || value === 'archived' || value === 'all')
                setFilterDraft((current) => ({ ...current, status: value }));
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
            setFilters({ status: 'active' });
            setFilterDraft({ status: 'active' });
            setQueryDraft('');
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
          {suppliers.length > 0 ? (
            <>
              <div className="hidden overflow-hidden rounded-card border border-line bg-surface-raised md:block">
                <table className="w-full table-fixed text-left text-sm">
                  <caption className="sr-only">{t('caption')}</caption>
                  <thead className="border-b border-line text-ink-muted">
                    <tr>
                      {(['name', 'contactName', 'phone', 'status'] as const).map((column) => (
                        <th key={column} scope="col" className="p-3 font-medium">
                          {t(`columns.${column}`)}
                        </th>
                      ))}
                      {manage ? (
                        <th scope="col" className="w-40 p-3">
                          <span className="sr-only">{t('columns.actions')}</span>
                        </th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {suppliers.map((supplier) => (
                      <tr key={supplier.id} className="align-top">
                        <th scope="row" className="break-words p-3 font-semibold">
                          {supplier.name}
                        </th>
                        <td className="break-words p-3">{supplier.contactName ?? '—'}</td>
                        <td className="break-words p-3" dir="ltr">
                          {showFullPhone
                            ? (supplier.phoneE164 ?? '—')
                            : maskSupplierPhone(supplier.phoneE164)}
                        </td>
                        <td className="p-3">
                          <SupplierStatus status={supplier.status} />
                        </td>
                        {manage ? <td className="p-2">{actionsFor(supplier)}</td> : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <ul aria-label={t('caption')} className="flex flex-col gap-3 md:hidden">
                {suppliers.map((supplier) => (
                  <li
                    key={supplier.id}
                    className="min-w-0 rounded-card border border-line bg-surface-raised p-4"
                  >
                    <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                      <h2 className="break-words font-semibold">{supplier.name}</h2>
                      <SupplierStatus status={supplier.status} />
                    </div>
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
                      <dt className="text-ink-muted">{t('columns.contactName')}</dt>
                      <dd className="break-words">{supplier.contactName ?? '—'}</dd>
                      <dt className="text-ink-muted">{t('columns.phone')}</dt>
                      <dd dir="ltr">
                        {showFullPhone
                          ? (supplier.phoneE164 ?? '—')
                          : maskSupplierPhone(supplier.phoneE164)}
                      </dd>
                      <dt className="text-ink-muted">{t('columns.email')}</dt>
                      <dd className="break-words">{supplier.email ?? '—'}</dd>
                    </dl>
                    {manage ? (
                      <div className="mt-3 border-t border-line pt-2">{actionsFor(supplier)}</div>
                    ) : null}
                  </li>
                ))}
              </ul>
            </>
          ) : !list.isError ? (
            <EmptyState
              icon={Building2}
              title={t(filtered ? 'empty.filtered' : 'empty.title')}
              description={t(filtered ? 'empty.filteredBody' : 'empty.body')}
              actions={
                filtered ? (
                  <Button
                    variant="outline"
                    onClick={() => {
                      setFilters({ status: 'active' });
                      setFilterDraft({ status: 'active' });
                      setQueryDraft('');
                    }}
                  >
                    {t('filters.clear')}
                  </Button>
                ) : manage ? (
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
      {manage ? (
        <>
          <SupplierFormDialog
            key={editor.key}
            supplier={editor.supplier}
            canViewPhone={showFullPhone}
            open={formOpen}
            onOpenChange={setFormOpen}
          />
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
        </>
      ) : null}
    </InventoryFrame>
  );
}

function SupplierStatus({ status }: Readonly<{ status: Supplier['status'] }>) {
  const t = useTranslations('inventory.suppliers');
  return <Badge tone={status === 'active' ? 'success' : 'neutral'}>{t(`status.${status}`)}</Badge>;
}
