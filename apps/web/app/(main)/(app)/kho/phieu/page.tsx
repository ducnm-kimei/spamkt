'use client';

import { STOCK_DOCUMENT_KINDS, type StockDocumentKind } from '@spamkt/shared';
import { ClipboardList, Plus } from 'lucide-react';
import { useId, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { DocumentDetailDialog } from '@/components/inventory/document-detail-dialog';
import { DocumentFormDialog } from '@/components/inventory/document-form-dialog';
import { InventoryFrame } from '@/components/inventory/inventory-frame';
import { InventoryGate } from '@/components/inventory/inventory-gate';
import { WarehouseSelect } from '@/components/inventory/stock-pickers';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { writableWarehouses } from '@/lib/inventory/document-form';
import { creatorKey, useStockDocuments } from '@/lib/inventory/documents';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import { useAllWarehouses } from '@/lib/inventory/stock';

function DocumentsTab({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('inventory.documents');
  const formatter = useFormatter();
  const errorText = useInventoryErrorText();
  const id = useId();
  const [filters, setFilters] = useState<{ warehouseId?: string; kind?: StockDocumentKind }>({});
  const [warehouseId, setWarehouseId] = useState('');
  const [kind, setKind] = useState<StockDocumentKind | ''>('');
  const [documentOpen, setDocumentOpen] = useState(false);
  const [documentKey, setDocumentKey] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const { warehouses } = useAllWarehouses();
  const writable = writableWarehouses(me, warehouses);
  const canCreateDocument = can(me, 'inventory.manage') && writable.length > 0;
  const warehouseMap = new Map(
    warehouses.map((warehouse) => [warehouse.id.toLowerCase(), warehouse]),
  );
  const warehouseName = (id: string) =>
    warehouseMap.get(id.toLowerCase())?.name ?? t('detail.none');
  const list = useStockDocuments(filters);
  const documents = list.data?.pages.flatMap((page) => page.items) ?? [];
  const clear = () => {
    setWarehouseId('');
    setKind('');
    setFilters({});
  };
  const clearButton = (
    <Button variant="ghost" onClick={clear}>
      {t('list.clear')}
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
      {t('list.create')}
    </Button>
  ) : undefined;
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
      <DocumentDetailDialog
        me={me}
        documentId={selected}
        warehouses={warehouseMap}
        onClose={() => setSelected(null)}
        onOpen={setSelected}
      />
      <form
        className="grid gap-3 lg:flex lg:flex-wrap lg:items-end rounded-card border border-line bg-surface-raised p-4"
        onSubmit={(event) => {
          event.preventDefault();
          setFilters({ ...(warehouseId ? { warehouseId } : {}), ...(kind ? { kind } : {}) });
        }}
      >
        <WarehouseSelect
          id={`${id}-warehouse`}
          label={t('list.warehouse')}
          value={warehouseId}
          onChange={setWarehouseId}
          warehouses={warehouses}
          branches={me.branches}
          allLabel={t('list.allWarehouses')}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <label htmlFor={`${id}-kind`} className="text-sm font-medium">
            {t('list.kind')}
          </label>
          <select
            id={`${id}-kind`}
            value={kind}
            onChange={(event) => setKind(event.target.value as StockDocumentKind | '')}
            className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
          >
            <option value="">{t('list.allKinds')}</option>
            {STOCK_DOCUMENT_KINDS.filter((value) => value !== 'sale_issue').map((value) => (
              <option key={value} value={value}>
                {t(`kinds.${value}`)}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" variant="outline">
          {t('list.apply')}
        </Button>
        {clearButton}
      </form>
      {list.isPending ? (
        <div role="status" aria-label={t('list.loading')}>
          <Skeleton className="h-36" />
        </div>
      ) : (
        <>
          {list.isError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-3 rounded-card border border-danger bg-danger-soft p-4"
            >
              <p>{errorText(list.error)}</p>
              <Button variant="outline" onClick={() => void list.refetch()}>
                {t('list.retry')}
              </Button>
            </div>
          ) : null}
          {documents.length ? (
            <ul aria-label={t('list.caption')} className="flex flex-col gap-3">
              {documents.map((doc) => (
                <li
                  key={doc.id}
                  className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-surface-raised p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono">{doc.code}</span>
                      <span>{t(`kinds.${doc.kind}`)}</span>
                      <Badge>{t(`sources.${doc.source}`)}</Badge>
                    </div>
                    <p className="break-words">
                      {[doc.warehouseId, ...(doc.destWarehouseId ? [doc.destWarehouseId] : [])]
                        .map(warehouseName)
                        .join(' → ')}
                    </p>
                    <div className="flex flex-wrap gap-x-3 text-ink-muted">
                      <span>{t('list.lines', { count: doc.lineCount })}</span>
                      <span>{t(`creator.${creatorKey(doc.createdBy, me.user.id)}`)}</span>
                      <time dateTime={doc.createdAt}>
                        {formatter.dateTime(new Date(doc.createdAt), {
                          dateStyle: 'short',
                          timeStyle: 'short',
                        })}
                      </time>
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    aria-label={t('list.viewNamed', { code: doc.code })}
                    onClick={() => setSelected(doc.id)}
                  >
                    {t('list.view')}
                  </Button>
                </li>
              ))}
            </ul>
          ) : !list.isError ? (
            <EmptyState
              icon={ClipboardList}
              title={t(filters.warehouseId || filters.kind ? 'list.filteredEmpty' : 'list.empty')}
              description={t('list.emptyBody')}
              actions={filters.warehouseId || filters.kind ? clearButton : undefined}
            />
          ) : null}
          {list.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="outline"
                aria-disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}
              >
                {t(list.isFetchingNextPage ? 'list.loading' : 'list.loadMore')}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </InventoryFrame>
  );
}

function DocumentsContent() {
  const me = useMe();
  return me.data ? <DocumentsTab me={me.data} /> : null;
}

export default function Page() {
  return (
    <InventoryGate>
      <DocumentsContent />
    </InventoryGate>
  );
}
