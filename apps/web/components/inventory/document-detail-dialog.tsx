'use client';

import { useQueries } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import { formatVnd } from '@/lib/booking/services';
import {
  canReverseDocument,
  creatorKey,
  useReverseStockDocument,
  useStockDocument,
} from '@/lib/inventory/documents';
import { inventoryErrorKey, useInventoryErrorText } from '@/lib/inventory/errors';
import { PRODUCTS_KEY } from '@/lib/inventory/products';
import { displayQuantity } from '@/lib/inventory/stock';
import type { Warehouse } from '@/lib/inventory/warehouses';

export function DocumentDetailDialog({
  me,
  documentId,
  warehouses,
  onClose,
  onOpen,
}: Readonly<{
  me: Me;
  documentId: string | null;
  warehouses: ReadonlyMap<string, Warehouse>;
  onClose: () => void;
  onOpen: (id: string) => void;
}>) {
  const t = useTranslations('inventory.documents');
  const formatter = useFormatter();
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const session = useAuthSession();
  const query = useStockDocument(documentId);
  const doc = query.data;
  const reverse = useReverseStockDocument();
  const sending = useRef(false);
  const [reversed, setReversed] = useState(() => new Set<string>());
  const [confirm, setConfirm] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<{ id: string; text: string } | null>(null);
  const productIds = [...new Set(doc?.lines.map((line) => line.productId.toLowerCase()) ?? [])];
  const products = useQueries({
    queries: productIds.map((id) => ({
      queryKey: [...PRODUCTS_KEY, 'detail', id],
      retry: false,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        unwrap(session.api().GET('/inventory/products/{id}', { params: { path: { id } }, signal })),
    })),
  });
  const productMap = new Map(productIds.map((id, index) => [id, products[index]?.data]));
  const none = t('detail.none');
  const warehouseName = (id: string) => warehouses.get(id.toLowerCase())?.name ?? none;
  const warehouse = doc
    ? [doc.warehouseId, ...(doc.destWarehouseId ? [doc.destWarehouseId] : [])]
        .map(warehouseName)
        .join(' → ')
    : none;
  const eligible =
    doc && canReverseDocument(me, doc, warehouses) && !reversed.has(doc.id.toLowerCase());
  const submit = async () => {
    if (sending.current || !doc || !eligible) return;
    sending.current = true;
    setConfirmError(null);
    try {
      const result = await reverse.mutateAsync(doc.id);
      setReversed((ids) => new Set(ids).add(doc.id.toLowerCase()));
      toast({ title: t('reversal.success', { code: doc.code }) });
      setConfirm(false);
      onOpen(result.id);
    } catch (error) {
      const key = inventoryErrorKey(error);
      if (key === 'alreadyReversed' || key === 'reversalNotAllowed') {
        setReversed((ids) => new Set(ids).add(doc.id.toLowerCase()));
        setDetailError({ id: doc.id, text: errorText(error) });
        setConfirm(false);
      } else setConfirmError(errorText(error));
    } finally {
      sending.current = false;
    }
  };
  const showCost = doc?.lines.some((line) => Object.hasOwn(line, 'unitCostVnd')) ?? false;
  const columns = [
    'line',
    'product',
    ...(doc?.kind === 'transfer' ? (['movementKind'] as const) : []),
    'entered',
    'quantity',
    'lot',
    'expiry',
    ...(showCost ? (['cost'] as const) : []),
  ] as const;
  return (
    <>
      <Dialog
        open={documentId !== null}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        title={t('detail.title')}
        className="max-w-4xl max-h-[90dvh] overflow-y-auto"
      >
        {query.isPending ? (
          <div role="status" aria-label={t('detail.loading')}>
            <Skeleton className="h-40" />
          </div>
        ) : query.isError ? (
          <p role="alert">{errorText(query.error)}</p>
        ) : doc ? (
          <>
            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              {(
                [
                  ['code', doc.code],
                  ['kind', t(`kinds.${doc.kind}`)],
                  ['source', t(`sources.${doc.source}`)],
                  ['warehouse', warehouse],
                  ['creator', t(`creator.${creatorKey(doc.createdBy, me.user.id)}`)],
                  [
                    'time',
                    formatter.dateTime(new Date(doc.createdAt), {
                      dateStyle: 'short',
                      timeStyle: 'short',
                    }),
                  ],
                  ['note', doc.note ?? none],
                ] as const
              ).map(([key, value]) => (
                <div key={key} className="min-w-0">
                  <dt className="text-ink-muted">{t(`detail.${key}`)}</dt>
                  <dd className={key === 'code' ? 'break-words font-mono' : 'break-words'}>
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
            {doc.reversesDocumentId ? (
              <Button variant="outline" onClick={() => onOpen(doc.reversesDocumentId!)}>
                {t('detail.original')}
              </Button>
            ) : null}
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">{t('detail.caption')}</caption>
                <thead className="border-b border-line">
                  <tr>
                    {columns.map((key) => (
                      <th key={key} scope="col" className="p-3 font-medium">
                        {t(`detail.columns.${key}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {doc.lines.map((line) => {
                    const product = productMap.get(line.productId.toLowerCase());
                    const movementKind =
                      line.kind === 'transfer_out' || line.kind === 'transfer_in'
                        ? t(`movementKinds.${line.kind}`)
                        : none;
                    const cells = [
                      line.lineNo,
                      <div key="product">
                        {product?.name ?? none}
                        <p className="font-mono text-xs text-ink-muted">{product?.code ?? none}</p>
                      </div>,
                      ...(doc.kind === 'transfer' ? [movementKind] : []),
                      <div key="entered">
                        <span>
                          {displayQuantity(line.enteredQuantity)} {line.enteredUnit}
                        </span>
                        {Number(line.unitFactor) !== 1 ? (
                          <p className="text-xs text-ink-muted">
                            {t('detail.factor', { factor: displayQuantity(line.unitFactor) })}
                          </p>
                        ) : null}
                      </div>,
                      `${Number(line.quantity) > 0 ? '+' : ''}${displayQuantity(line.quantity)}`,
                      line.lotCode ?? none,
                      line.expiryDate
                        ? formatter.dateTime(new Date(`${line.expiryDate}T00:00:00+07:00`), {
                            dateStyle: 'short',
                          })
                        : none,
                      ...(showCost
                        ? [line.unitCostVnd == null ? none : formatVnd(line.unitCostVnd)]
                        : []),
                    ];
                    return (
                      <tr key={line.id} className="align-top">
                        {cells.map((cell, index) => (
                          <td key={columns[index]} className="p-3">
                            {cell}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {detailError?.id === doc.id ? (
              <p role="alert" className="text-danger">
                {detailError.text}
              </p>
            ) : null}
            {eligible ? (
              <Button
                variant="outline"
                onClick={() => {
                  setConfirmError(null);
                  setConfirm(true);
                }}
              >
                {t('reversal.action')}
              </Button>
            ) : null}
          </>
        ) : null}
      </Dialog>
      <ConfirmDialog
        open={confirm}
        title={t('reversal.title')}
        body={t('reversal.body')}
        confirmLabel={t('reversal.confirm')}
        cancelLabel={t('reversal.cancel')}
        pending={reverse.isPending}
        error={confirmError}
        onConfirm={() => void submit()}
        onClose={() => setConfirm(false)}
      />
    </>
  );
}
