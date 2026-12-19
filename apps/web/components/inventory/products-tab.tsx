'use client';

import { FileUp, Package, Plus } from 'lucide-react';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { Me } from '@/lib/auth/use-me';
import { canManageAll } from '@/lib/inventory/access';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import {
  useArchiveProduct,
  useProducts,
  useRestoreProduct,
  type Product,
  type ProductFilters as Filters,
} from '@/lib/inventory/products';
import { InventoryFrame } from './inventory-frame';
import { ProductFilters } from './product-filters';
import { ProductImportDialog } from './product-import-dialog';
import { ProductFormDialog } from './product-form-dialog';
import { ProductTable } from './product-table';

export function ProductsTab({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('inventory.products');
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const [filters, setFilters] = useState<Filters>({ status: 'active' });
  const list = useProducts(filters);
  const archive = useArchiveProduct();
  const restore = useRestoreProduct();
  const [editor, setEditor] = useState<{ product: Product | null; key: number }>({
    product: null,
    key: 0,
  });
  const [formOpen, setFormOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<Product | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const manage = canManageAll(me);
  const busy = archive.isPending || restore.isPending;
  const products = list.data?.pages.flatMap((page) => page.items) ?? [];
  const categories = [
    ...new Set(products.flatMap((product) => (product.category ? [product.category] : []))),
  ];
  const filtered = !!filters.q || !!filters.kind || filters.status !== 'active';
  const openForm = (product: Product | null) => {
    setEditor((current) => ({ product, key: current.key + 1 }));
    setFormOpen(true);
  };
  const createButton = (
    <Button disabled={list.isPending || list.isError} onClick={() => openForm(null)}>
      <Plus aria-hidden="true" />
      {t('actions.create')}
    </Button>
  );

  const importButton = (
    <Button variant="outline" onClick={() => setImportOpen(true)}>
      <FileUp aria-hidden="true" />
      {t('import.open')}
    </Button>
  );

  return (
    <InventoryFrame
      me={me}
      actions={
        manage ? (
          <>
            {createButton}
            {importButton}
          </>
        ) : undefined
      }
    >
      <ProductFilters key={JSON.stringify(filters)} filters={filters} onChange={setFilters} />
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
          {products.length ? (
            <ProductTable
              products={products}
              canManageAll={manage}
              busy={busy}
              onEdit={openForm}
              onArchive={(product) => {
                setActionError(null);
                setArchiveTarget(product);
                setArchiveOpen(true);
              }}
              onRestore={async (product) => {
                setActionError(null);
                try {
                  await restore.mutateAsync(product.id);
                  toast({ title: t('success.restored') });
                } catch (error) {
                  setActionError(error);
                }
              }}
            />
          ) : !list.isError ? (
            <EmptyState
              icon={Package}
              title={t(filtered ? 'empty.filtered' : 'empty.title')}
              description={t(filtered ? 'empty.filteredBody' : 'empty.body')}
              actions={
                filtered ? (
                  <Button variant="outline" onClick={() => setFilters({ status: 'active' })}>
                    {t('filters.clear')}
                  </Button>
                ) : manage ? (
                  <>
                    {createButton}
                    {importButton}
                  </>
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
          <ProductImportDialog open={importOpen} onOpenChange={setImportOpen} />
          <ProductFormDialog
            key={editor.key}
            product={editor.product}
            open={formOpen}
            categories={categories}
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
