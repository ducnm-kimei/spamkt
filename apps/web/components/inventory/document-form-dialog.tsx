'use client';

import { STOCK_LINES_MAX, STOCK_TRANSFER_LINES_MAX } from '@spamkt/shared';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { DocumentLineRow } from '@/components/inventory/document-line-row';
import { WarehouseSelect } from '@/components/inventory/stock-pickers';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import type { Me } from '@/lib/auth/use-me';
import { costViewCoversWarehouse } from '@/lib/inventory/access';
import { errorLineNo, useInventoryErrorText } from '@/lib/inventory/errors';
import {
  buildDocumentBody,
  DOCUMENT_FORM_KINDS,
  newLine,
  type DocumentFormKind,
  type FormError,
  type LineDraft,
  type LineError,
} from '@/lib/inventory/document-form';
import { usePostStockDocument } from '@/lib/inventory/documents';
import { compareQuantities, useSourceStock } from '@/lib/inventory/stocked-products';
import type { Warehouse } from '@/lib/inventory/warehouses';

export function DocumentFormDialog({
  me,
  warehouses,
  open,
  onOpenChange,
}: Readonly<{
  me: Me;
  warehouses: Warehouse[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}>) {
  const t = useTranslations('inventory.documents');
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const sending = useRef(false);
  const [idemKey] = useState(() => crypto.randomUUID());
  const [kind, setKind] = useState<DocumentFormKind>('receipt');
  const [warehouseId, setWarehouseId] = useState(() =>
    warehouses.length === 1 ? warehouses[0]!.id : '',
  );
  const [destWarehouseId, setDestWarehouseId] = useState('');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState(() => [newLine(crypto.randomUUID())]);
  const [formError, setFormError] = useState<FormError | null>(null);
  const [lineErrors, setLineErrors] = useState<Record<string, LineError | string>>({});
  const [serverError, setServerError] = useState<unknown>(null);
  const post = usePostStockDocument();
  const pending = post.isPending;
  const changeOpen = (next: boolean) => {
    if (next || (!sending.current && !post.isPending)) onOpenChange(next);
  };
  const max = kind === 'transfer' ? STOCK_TRANSFER_LINES_MAX : STOCK_LINES_MAX;
  const destinations = warehouses.filter(
    ({ id: warehouse }) => warehouse.toLowerCase() !== warehouseId.toLowerCase(),
  );
  const selectedWarehouse = warehouses.find(
    (warehouse) => warehouse.id.toLowerCase() === warehouseId.toLowerCase(),
  );
  const costAllowed =
    kind === 'receipt' &&
    selectedWarehouse !== undefined &&
    costViewCoversWarehouse(me, selectedWarehouse);
  const sourceBased = kind === 'transfer' || kind === 'disposal';
  const productIds = [...new Set(lines.flatMap((line) => (line.product ? [line.product.id] : [])))];
  const stock = useSourceStock(warehouseId, productIds, sourceBased && !!warehouseId);
  const outOfStock = (line: LineDraft) => {
    if (!sourceBased || !line.product) return false;
    const entry = stock.get(line.product.id);
    return entry?.status === 'ready' && compareQuantities(entry.quantity, '0') <= 0;
  };
  const outOfStockProductIds = new Set<string>();
  for (const line of lines) {
    if (line.product && outOfStock(line)) outOfStockProductIds.add(line.product.id);
  }

  useEffect(() => {
    if (serverError) alertRef.current?.focus();
    else if (formError === 'destination' || formError === 'sameWarehouse')
      document.getElementById(`${id}-destination`)?.focus();
    else if (formError === 'warehouse') document.getElementById(`${id}-warehouse`)?.focus();
    else if (formError === 'tooManyLines')
      formRef.current?.querySelector<HTMLElement>('button[aria-disabled="true"]')?.focus();
    else if (Object.keys(lineErrors).length) {
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    }
  }, [formError, id, lineErrors, serverError]);

  useEffect(() => {
    const dialog = formRef.current?.closest('dialog');
    const preventPendingClose = (event: Event) => {
      if (sending.current || post.isPending) event.preventDefault();
    };
    dialog?.addEventListener('cancel', preventPendingClose);
    return () => dialog?.removeEventListener('cancel', preventPendingClose);
  }, [open, post.isPending]);

  const clearErrors = () => {
    setFormError(null);
    setLineErrors({});
    setServerError(null);
  };
  const updateLine = (updated: LineDraft) => {
    setLines((current) => current.map((line) => (line.key === updated.key ? updated : line)));
    clearErrors();
  };
  const addLine = () => setLines((current) => [...current, newLine(crypto.randomUUID())]);
  const formMessage = formError ? t(`form.validation.${formError}`, { max }) : null;
  const lineErrorText = (error: LineError | string | undefined) =>
    error && ['product', 'quantity', 'cost', 'duplicateLot', 'notInStock'].includes(error)
      ? t(`form.validation.${error as LineError}`)
      : error;

  return (
    <Dialog
      open={open}
      onOpenChange={changeOpen}
      title={t('form.title')}
      description={t('form.description')}
      className="max-w-3xl max-h-[90dvh] overflow-y-auto"
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" aria-disabled={pending} onClick={() => changeOpen(false)}>
            {t('form.cancel')}
          </Button>
          <Button type="submit" form={`${id}-form`} aria-disabled={pending}>
            {t(pending ? 'form.submitting' : 'form.submit')}
          </Button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        ref={formRef}
        noValidate
        className="flex flex-col gap-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (sending.current) return;
          const result = buildDocumentBody({
            kind,
            warehouseId,
            destWarehouseId,
            note,
            lines,
            costAllowed,
            outOfStockProductIds,
          });
          clearErrors();
          if (!result.ok) {
            setFormError(result.formError ?? null);
            setLineErrors(result.lineErrors);
            return;
          }
          sending.current = true;
          try {
            const document = await post.mutateAsync({ key: idemKey, body: result.body });
            toast({ title: t('form.success', { code: document.code }) });
            onOpenChange(false);
          } catch (error) {
            const lineNo = errorLineNo(error);
            const failedLine = lineNo ? lines[lineNo - 1] : undefined;
            if (failedLine) setLineErrors({ [failedLine.key]: errorText(error) });
            else setServerError(error);
          } finally {
            sending.current = false;
          }
        }}
      >
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-kind`} className="text-sm font-medium">
            {t('form.kind')}
          </label>
          <select
            id={`${id}-kind`}
            value={kind}
            className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
            onChange={(event) => {
              setKind(event.target.value as DocumentFormKind);
              clearErrors();
            }}
          >
            {DOCUMENT_FORM_KINDS.map((value) => (
              <option key={value} value={value}>
                {t(`kinds.${value}`)}
              </option>
            ))}
          </select>
        </div>
        <WarehouseSelect
          id={`${id}-warehouse`}
          label={t('form.warehouse')}
          value={warehouseId}
          onChange={(value) => {
            setWarehouseId(value);
            setDestWarehouseId('');
            clearErrors();
          }}
          warehouses={warehouses}
          branches={me.branches}
          allLabel={t('form.chooseWarehouse')}
        />
        {kind === 'transfer' ? (
          <WarehouseSelect
            id={`${id}-destination`}
            label={t('form.destination')}
            value={destWarehouseId}
            onChange={(value) => {
              setDestWarehouseId(value);
              clearErrors();
            }}
            warehouses={destinations}
            branches={me.branches}
            allLabel={t('form.chooseDestination')}
          />
        ) : null}
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-note`} className="text-sm font-medium">
            {t('form.note')}
          </label>
          <Input
            id={`${id}-note`}
            maxLength={500}
            value={note}
            onChange={(event) => {
              setNote(event.target.value);
              clearErrors();
            }}
          />
        </div>
        {formMessage ? (
          <p role="alert" className="text-sm text-danger">
            {formMessage}
          </p>
        ) : null}
        {serverError ? (
          <div
            ref={alertRef}
            role="alert"
            tabIndex={-1}
            className="rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
          >
            {errorText(serverError)}
          </div>
        ) : null}
        <div className="flex flex-col gap-3">
          {lines.map((line, index) => {
            const out = outOfStock(line);
            const rawError = lineErrors[line.key];
            return (
              <DocumentLineRow
                key={line.key}
                index={index}
                kind={kind}
                warehouseId={warehouseId}
                costAllowed={costAllowed}
                sourceBased={sourceBased}
                onHand={sourceBased && line.product ? stock.get(line.product.id) : undefined}
                outOfStock={out}
                line={line}
                error={
                  rawError
                    ? lineErrorText(rawError)
                    : out
                      ? t('form.validation.notInStock')
                      : undefined
                }
                errorCode={rawError ?? (out ? 'notInStock' : undefined)}
                onChange={updateLine}
                onRemove={
                  lines.length > 1
                    ? () => {
                        setLines((current) => current.filter(({ key }) => key !== line.key));
                        clearErrors();
                      }
                    : undefined
                }
                idPrefix={id}
              />
            );
          })}
          <Button
            variant="outline"
            className="self-start"
            aria-disabled={lines.length >= max}
            onClick={addLine}
          >
            {t('form.addLine')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
