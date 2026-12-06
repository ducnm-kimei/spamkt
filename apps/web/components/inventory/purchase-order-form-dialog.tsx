'use client';

import { PURCHASE_ORDER_LINES_MAX } from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'use-intl';
import { PurchaseOrderLine } from '@/components/inventory/purchase-order-line';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { ME_QUERY_KEY, useMe, type Me } from '@/lib/auth/use-me';
import {
  inventoryReaderContext,
  managesWarehouse,
  protectedInventoryError,
} from '@/lib/inventory/alerts';
import { errorLineNo, useInventoryErrorText } from '@/lib/inventory/errors';
import {
  buildPurchaseOrderCreate,
  buildPurchaseOrderUpdate,
  newPurchaseOrderLine,
  purchaseOrderDraft,
  type PurchaseOrderCatalogs,
  type PurchaseOrderCreateBody,
  type PurchaseOrderDetail,
  type PurchaseOrderDraft,
  type PurchaseOrderFormErrors,
  type PurchaseOrderUpdateBody,
} from '@/lib/inventory/purchase-order-form';
import { PURCHASE_ORDERS_KEY } from '@/lib/inventory/purchase-orders';
import { INVENTORY_AVAILABILITY_QUERY_KEY, runInventoryRequest } from '@/lib/inventory/queries';

type Props = Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  order?: PurchaseOrderDetail;
  supplierId?: string;
  warehouseId?: string;
  prefill?: PurchaseOrderDraft;
  prefillExcludedCount?: number;
  contextKey?: string;
  contextReady?: boolean;
  onSaved?: (order: PurchaseOrderDetail) => void;
}>;
type Write =
  | { kind: 'create'; body: PurchaseOrderCreateBody }
  | { kind: 'update'; id: string; body: PurchaseOrderUpdateBody };

async function catalogPages<T extends { id: string }>(
  request: (cursor?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const items = new Map<string, T>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await request(cursor);
    for (const item of page.items) items.set(item.id.toLowerCase(), item);
    cursor = page.nextCursor ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error('Repeated catalog cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return [...items.values()];
}

export function PurchaseOrderFormDialog(props: Props) {
  const session = useAuthSession();
  const generation = useSyncExternalStore(
    session.subscribe,
    () => session.identityGeneration(),
    () => 0,
  );
  const { onOpenChange } = props;
  useEffect(() => {
    const identity = session.identityGeneration();
    return session.subscribe(() => {
      if (session.identityGeneration() !== identity) onOpenChange(false);
    });
  }, [session, onOpenChange]);
  // A reopened dialog gets a new snapshot. Background refetches of the same order never reseed it.
  return props.open ? <DraftEditor key={generation} {...props} generation={generation} /> : null;
}

function DraftEditor({
  onOpenChange,
  order,
  supplierId = '',
  warehouseId = '',
  prefill,
  prefillExcludedCount = 0,
  contextKey,
  contextReady = true,
  onSaved,
  generation,
}: Props & { generation: number }) {
  const t = useTranslations('inventory.purchaseOrders.form');
  const errorText = useInventoryErrorText();
  const session = useAuthSession();
  const me = useMe();
  const client = useQueryClient();
  const { toast } = useToast();
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const focusField = useRef<string | null>(null);
  const active = useRef(true);
  const sending = useRef(false);
  const [snapshot, setSnapshot] = useState(order);
  const requestedId =
    contextKey ??
    order?.id.toLowerCase() ??
    `create-${(prefill?.warehouseId ?? warehouseId).toLowerCase()}`;
  const [contextId, setContextId] = useState(requestedId);
  const latestContext = useRef(requestedId);
  latestContext.current = requestedId;
  const contextChanged = contextId !== requestedId;
  const [input, setInput] = useState<PurchaseOrderDraft>(() =>
    order
      ? purchaseOrderDraft(order)
      : prefill
        ? { ...prefill, lines: prefill.lines.map((line) => ({ ...line })) }
        : {
            supplierId,
            warehouseId,
            note: '',
            lines: [newPurchaseOrderLine(crypto.randomUUID())],
          },
  );
  const [errors, setErrors] = useState<PurchaseOrderFormErrors>({});
  const [serverError, setServerError] = useState<unknown>(null);
  const [conflict, setConflict] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadFailed, setReloadFailed] = useState(false);
  const current = () =>
    active.current &&
    session.identityGeneration() === generation &&
    latestContext.current === contextId;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (focusField.current) document.getElementById(focusField.current)?.focus();
    focusField.current = null;
  }, [input]);

  const catalogKey = [
    ...PURCHASE_ORDERS_KEY,
    'form-catalogs',
    generation,
    me.data ? inventoryReaderContext(me.data) : null,
  ] as const;
  const catalogs = useQuery({
    queryKey: catalogKey,
    enabled: !!me.data,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }): Promise<PurchaseOrderCatalogs> =>
      runInventoryRequest(session, async () => {
        const [suppliers, warehouses, products] = await Promise.all([
          catalogPages((cursor) =>
            unwrap(
              session.api().GET('/inventory/suppliers', {
                params: { query: { limit: 50, status: 'all', ...(cursor ? { cursor } : {}) } },
                signal,
              }),
            ),
          ),
          catalogPages((cursor) =>
            unwrap(
              session.api().GET('/inventory/warehouses', {
                params: { query: { limit: 50, status: 'all', ...(cursor ? { cursor } : {}) } },
                signal,
              }),
            ),
          ),
          catalogPages((cursor) =>
            unwrap(
              session.api().GET('/inventory/products', {
                params: { query: { limit: 50, status: 'all', ...(cursor ? { cursor } : {}) } },
                signal,
              }),
            ),
          ),
        ]);
        return { suppliers, warehouses, products };
      }),
  });
  useEffect(() => {
    if (
      catalogs.error instanceof ApiError &&
      catalogs.error.status === 403 &&
      active.current &&
      session.identityGeneration() === generation &&
      latestContext.current === contextId
    ) {
      void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
      void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
    }
  }, [catalogs.error, client, contextId, generation, session]);
  const mutation = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: (write: Write) =>
      runInventoryRequest(session, () =>
        write.kind === 'create'
          ? unwrap(session.api().POST('/inventory/purchase-orders', { body: write.body }))
          : unwrap(
              session.api().PATCH('/inventory/purchase-orders/{id}', {
                params: { path: { id: write.id } },
                body: write.body,
              }),
            ),
      ),
  });
  const readOnly = snapshot !== undefined && snapshot.status !== 'draft';
  const busy = mutation.isPending || reloading;
  const disabled = busy || readOnly;
  const submitBlocked =
    disabled ||
    conflict ||
    uncertain ||
    contextChanged ||
    !contextReady ||
    !catalogs.data ||
    catalogs.isError ||
    catalogs.isFetching;
  const close = (next: boolean) => {
    if (!sending.current && !busy) onOpenChange(next);
  };
  useEffect(() => {
    const dialog = form.current?.closest('dialog');
    const cancel = (event: Event) => {
      if (sending.current || busy) event.preventDefault();
    };
    dialog?.addEventListener('cancel', cancel);
    return () => dialog?.removeEventListener('cancel', cancel);
  }, [busy]);
  useEffect(() => {
    if (serverError || uncertain || reloadFailed || errors.form || errors.lines)
      alert.current?.focus();
    else if (Object.keys(errors).length)
      form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors, serverError, uncertain, reloadFailed]);
  const change = (next: PurchaseOrderDraft) => {
    setInput(next);
    setErrors({});
    if (!conflict && !uncertain) setServerError(null);
  };

  async function submit() {
    if (sending.current || submitBlocked || !catalogs.data || !current()) return;
    setErrors({});
    setServerError(null);
    let write: Write;
    if (snapshot) {
      const result = buildPurchaseOrderUpdate(input, snapshot, catalogs.data);
      if (!result.ok) {
        setErrors(result.errors);
        return;
      }
      write = { kind: 'update', id: snapshot.id, body: result.body };
    } else {
      const result = buildPurchaseOrderCreate(input, catalogs.data);
      if (!result.ok) {
        setErrors(result.errors);
        return;
      }
      write = { kind: 'create', body: result.body };
    }
    const latestMe = client.getQueryData<Me>(ME_QUERY_KEY);
    const selectedWarehouse = catalogs.data.warehouses.find(
      (w) => w.id.toLowerCase() === input.warehouseId.toLowerCase(),
    );
    if (
      !latestMe ||
      latestMe.user.id.toLowerCase() !== me.data?.user.id.toLowerCase() ||
      !selectedWarehouse ||
      !managesWarehouse(latestMe, selectedWarehouse) ||
      client.getQueryState(INVENTORY_AVAILABILITY_QUERY_KEY)?.status === 'error'
    )
      return;
    sending.current = true;
    try {
      const saved = await mutation.mutateAsync(write);
      if (!current()) return;
      void client.invalidateQueries({ queryKey: PURCHASE_ORDERS_KEY });
      toast({ title: t('success', { code: saved.code }) });
      onSaved?.(saved);
      onOpenChange(false);
    } catch (error) {
      if (!current()) return;
      setServerError(error);
      if (error instanceof ApiError && error.status === 403) {
        void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
        void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
      }
      if (error instanceof ApiError) {
        const failedLine =
          input.lines[(errorLineNo(error) ?? (input.lines.length === 1 ? 1 : 0)) - 1];
        if (error.code === 'QUANTITY_INVALID' && failedLine)
          setErrors({ [`${failedLine.key}.quantity`]: 'quantity' });
        if (['SUPPLIER_ARCHIVED', 'WAREHOUSE_ARCHIVED', 'PRODUCT_ARCHIVED'].includes(error.code)) {
          // Keep the rejected selection visible; never substitute another active reference.
          client.setQueryData<PurchaseOrderCatalogs>(catalogKey, (old) =>
            old
              ? {
                  ...old,
                  suppliers: old.suppliers.map((s) =>
                    error.code === 'SUPPLIER_ARCHIVED' &&
                    s.id.toLowerCase() === input.supplierId.toLowerCase()
                      ? { ...s, status: 'archived' }
                      : s,
                  ),
                  warehouses: old.warehouses.map((w) =>
                    error.code === 'WAREHOUSE_ARCHIVED' &&
                    w.id.toLowerCase() === input.warehouseId.toLowerCase()
                      ? { ...w, status: 'archived' }
                      : w,
                  ),
                  products: old.products.map((p) =>
                    error.code === 'PRODUCT_ARCHIVED' &&
                    p.id.toLowerCase() === failedLine?.productId.toLowerCase()
                      ? { ...p, status: 'archived' }
                      : p,
                  ),
                }
              : old,
          );
          if (error.code === 'PRODUCT_ARCHIVED' && !failedLine) void catalogs.refetch();
        }
      }
      if (
        snapshot &&
        error instanceof ApiError &&
        (error.status === 409 || error.code === 'PURCHASE_ORDER_NOT_EDITABLE')
      )
        setConflict(true);
      if (
        !snapshot &&
        (!(error instanceof ApiError) ||
          error.status >= 500 ||
          error.status === 408 ||
          error.code === 'INVALID_RESPONSE')
      )
        setUncertain(true);
    } finally {
      sending.current = false;
    }
  }

  async function reload() {
    if (!snapshot || sending.current || busy || contextChanged) return;
    sending.current = true;
    setReloading(true);
    setReloadFailed(false);
    try {
      const latest = await runInventoryRequest(session, () =>
        unwrap(
          session
            .api()
            .GET('/inventory/purchase-orders/{id}', { params: { path: { id: snapshot.id } } }),
        ),
      );
      if (!current()) return;
      setSnapshot(latest);
      focusField.current = `${id}-note`;
      setInput(purchaseOrderDraft(latest));
      setErrors({});
      setServerError(null);
      setConflict(false);
      void catalogs.refetch();
    } catch {
      if (current()) setReloadFailed(true);
    } finally {
      sending.current = false;
      if (active.current && session.identityGeneration() === generation) setReloading(false);
    }
  }

  const catalog = protectedInventoryError(catalogs.error) ? undefined : catalogs.data;
  const errorProps = (field: string) => ({
    'aria-invalid': !!errors[field],
    'aria-describedby': errors[field] ? `${id}-${field}-error` : undefined,
  });
  const message = (field: string) =>
    errors[field] ? (
      <p id={`${id}-${field}-error`} role="alert" className="text-sm text-danger">
        {t(`validation.${errors[field]}`)}
      </p>
    ) : null;
  const selectClass =
    'h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 text-base text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-danger pointer-fine:text-sm';
  const references = [
    {
      field: 'supplierId' as const,
      label: t('supplier'),
      choose: t('chooseSupplier'),
      options: catalog?.suppliers ?? [],
    },
    {
      field: 'warehouseId' as const,
      label: t('warehouse'),
      choose: t('chooseWarehouse'),
      options: catalog?.warehouses ?? [],
    },
  ];
  const specificError =
    serverError instanceof ApiError && serverError.code === 'SUPPLIER_ARCHIVED'
      ? t('validation.supplierArchived')
      : serverError instanceof ApiError && serverError.code === 'PURCHASE_ORDER_NOT_EDITABLE'
        ? t('validation.notEditable')
        : errorText(serverError);

  return (
    <Dialog
      open
      onOpenChange={close}
      title={t(snapshot ? 'editTitle' : 'createTitle')}
      description={t('description')}
      dismissOnBackdrop={false}
      className="max-w-3xl max-h-[90dvh] overflow-y-auto"
      footer={
        <>
          <Button variant="outline" aria-disabled={busy} onClick={() => close(false)}>
            {t('cancel')}
          </Button>
          <Button type="submit" form={`${id}-form`} aria-disabled={submitBlocked}>
            {t(busy ? 'saving' : snapshot ? 'save' : 'create')}
          </Button>
        </>
      }
    >
      <form
        ref={form}
        id={`${id}-form`}
        noValidate
        aria-busy={busy}
        className="flex min-w-0 flex-col gap-4 [&_input]:scroll-mb-28 [&_select]:scroll-mb-28"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {catalogs.isPending ? <p role="status">{t('loading')}</p> : null}
        {catalogs.isError ? (
          <Notice tone="danger" live>
            <p>{t('catalogError')}</p>
            <Button variant="outline" onClick={() => void catalogs.refetch()}>
              {t('retry')}
            </Button>
          </Notice>
        ) : null}
        {readOnly ? <Notice tone="warning">{t('validation.notEditable')}</Notice> : null}
        {snapshot ? (
          <p className="text-sm font-semibold">{t('orderCode', { code: snapshot.code })}</p>
        ) : null}
        {!snapshot && prefill ? (
          <p role="status">{t('prefillCount', { count: input.lines.length })}</p>
        ) : null}
        {!snapshot && prefillExcludedCount > 0 ? (
          <Notice tone="warning">{t('prefillExcluded', { count: prefillExcludedCount })}</Notice>
        ) : null}
        {contextChanged ? (
          <Notice tone="warning">
            <p>{t('contextChanged')}</p>
            <Button
              variant="outline"
              aria-disabled={busy || !contextReady}
              onClick={() => {
                if (sending.current || busy || !contextReady) return;
                setSnapshot(order);
                setContextId(requestedId);
                focusField.current = `${id}-note`;
                setInput(
                  order
                    ? purchaseOrderDraft(order)
                    : prefill
                      ? { ...prefill, lines: prefill.lines.map((line) => ({ ...line })) }
                      : {
                          supplierId,
                          warehouseId,
                          note: '',
                          lines: [newPurchaseOrderLine(crypto.randomUUID())],
                        },
                );
                setErrors({});
                setServerError(null);
                setConflict(false);
                setUncertain(false);
                setReloadFailed(false);
              }}
            >
              {t('switchContext')}
            </Button>
          </Notice>
        ) : null}
        {snapshot ? <p className="text-sm text-ink-muted">{t('immutableReferences')}</p> : null}
        <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
          {references.map(({ field, label, choose, options }) => {
            const selected = options.find(
              (option) => option.id.toLowerCase() === input[field].toLowerCase(),
            );
            return (
              <div
                key={field}
                className="flex min-w-0 flex-col gap-1.5"
                data-invalid={!!errors[field]}
              >
                <label htmlFor={`${id}-${field}`} className="text-sm font-medium">
                  {label}
                </label>
                <select
                  id={`${id}-${field}`}
                  value={selected?.id ?? input[field]}
                  className={selectClass}
                  disabled={disabled || !!snapshot}
                  {...errorProps(field)}
                  onChange={(event) => change({ ...input, [field]: event.target.value })}
                >
                  <option value="">{choose}</option>
                  {input[field] && !selected ? (
                    <option value={input[field]}>{input[field]}</option>
                  ) : null}
                  {options
                    .filter((option) => option.status === 'active' || option.id === selected?.id)
                    .map((option) => (
                      <option
                        key={option.id}
                        value={option.id}
                        disabled={option.status !== 'active'}
                      >
                        {option.status === 'archived'
                          ? t('archived', { name: option.name })
                          : option.name}
                      </option>
                    ))}
                </select>
                {message(field)}
              </div>
            );
          })}
        </div>
        <div className="flex flex-col gap-1.5" data-invalid={!!errors.note}>
          <label htmlFor={`${id}-note`} className="text-sm font-medium">
            {t('note')}
          </label>
          <Input
            id={`${id}-note`}
            value={input.note}
            disabled={disabled}
            {...errorProps('note')}
            onChange={(event) => change({ ...input, note: event.target.value })}
          />
          {message('note')}
        </div>
        {serverError || uncertain || errors.form || errors.lines || reloadFailed ? (
          <div
            ref={alert}
            role="alert"
            tabIndex={-1}
            className="flex flex-col gap-2 rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
          >
            {errors.form ? <p>{t(`validation.${errors.form}`)}</p> : null}
            {errors.lines ? <p>{t(`validation.${errors.lines}`)}</p> : null}
            {serverError ? <p>{specificError}</p> : null}
            {uncertain ? <p>{t('uncertainCreate')}</p> : null}
            {conflict ? (
              <>
                <p>{t('reloadWarning')}</p>
                <Button
                  variant="outline"
                  aria-disabled={busy || contextChanged}
                  onClick={() => void reload()}
                >
                  {t('reload')}
                </Button>
              </>
            ) : null}
            {reloadFailed ? <p>{t('reloadFailed')}</p> : null}
          </div>
        ) : null}
        <div className="flex min-w-0 flex-col gap-3">
          {input.lines.map((line, index) => (
            <PurchaseOrderLine
              key={line.key}
              line={line}
              index={index}
              products={catalog?.products ?? []}
              errors={errors}
              disabled={disabled}
              idPrefix={id}
              onChange={(updated) =>
                change({
                  ...input,
                  lines: input.lines.map((row) => (row.key === updated.key ? updated : row)),
                })
              }
              onRemove={
                input.lines.length > 1
                  ? () => {
                      const remaining = input.lines.filter((row) => row.key !== line.key);
                      focusField.current = `${id}-${
                        remaining[Math.max(0, index - 1)]!.key
                      }-productId`;
                      change({ ...input, lines: remaining });
                    }
                  : undefined
              }
            />
          ))}
          <Button
            variant="outline"
            className="self-start"
            aria-disabled={disabled || input.lines.length >= PURCHASE_ORDER_LINES_MAX}
            onClick={() => {
              if (input.lines.length >= PURCHASE_ORDER_LINES_MAX) return;
              const line = newPurchaseOrderLine(crypto.randomUUID());
              focusField.current = `${id}-${line.key}-productId`;
              change({ ...input, lines: [...input.lines, line] });
            }}
          >
            {t('addLine')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
