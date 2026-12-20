'use client';

import {
  convertToBaseQuantity,
  MAX_UNIT_PRICE_VND,
  purchaseOrderReceiptBodySchema,
  purchaseOrderReceiptLotQuerySchema,
  purchaseOrderReceiptLotSchema,
  purchaseOrderReceiptSchema,
  STOCK_LINES_MAX,
} from '@spamkt/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import type { operations } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { ME_QUERY_KEY, type Me } from '@/lib/auth/use-me';
import {
  costViewCoversWarehouse,
  manageCoversBranch,
  manageCoversCentral,
} from '@/lib/inventory/access';
import { unitOptions } from '@/lib/inventory/document-form';
import { errorLineNo, useInventoryErrorText } from '@/lib/inventory/errors';
import {
  PURCHASE_ORDERS_KEY,
  purchaseOrderDetailKey,
  type PurchaseOrderDetail,
} from '@/lib/inventory/purchase-orders';
import {
  INVENTORY_AVAILABILITY_QUERY_KEY,
  INVENTORY_QUERY_KEY,
  runInventoryRequest,
} from '@/lib/inventory/queries';
import { WAREHOUSES_KEY, type Warehouse } from '@/lib/inventory/warehouses';

type Product =
  operations['listProducts']['responses'][200]['content']['application/json']['items'][number];
type ReceiptBody = operations['receivePurchaseOrder']['requestBody']['content']['application/json'];
type ReceiptLot =
  operations['getPurchaseOrderReceiptLot']['responses'][200]['content']['application/json'];
type OrderLine = PurchaseOrderDetail['lines'][number];
type Props = Readonly<{
  me: Me;
  generation: number;
  order: PurchaseOrderDetail;
  warehouse: Warehouse | undefined;
  refreshing: boolean;
}>;
type Lookup = { token: string; code: string } & (
  | { status: 'pending' }
  | { status: 'ready'; result: ReceiptLot }
  | { status: 'error'; error: unknown }
);
type Row = {
  key: string;
  lineId: string;
  unit: string;
  quantity: string;
  lotCode: string;
  expiryDate: string;
  unitCost: string;
  lookup: Lookup | null;
};
type FrozenWrite = Readonly<{ id: string; key: string; body: ReceiptBody; rowKeys: string[] }>;
type Validation =
  | 'line'
  | 'product'
  | 'unit'
  | 'quantity'
  | 'exceeds'
  | 'duplicate'
  | 'lot'
  | 'cost'
  | 'expiry'
  | 'lookup'
  | 'note'
  | 'lines';
type Errors = Record<string, Validation>;
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const receivable = (order: PurchaseOrderDetail) =>
  (order.status === 'approved' || order.status === 'partially_received') &&
  Number.isInteger(order.version) &&
  order.version >= 1;
const coversWarehouse = (me: Me, order: PurchaseOrderDetail, warehouse: Warehouse | undefined) =>
  warehouse !== undefined &&
  warehouse.status === 'active' &&
  sameId(warehouse.id, order.warehouseId) &&
  (warehouse.branchId === null
    ? manageCoversCentral(me)
    : manageCoversBranch(me, warehouse.branchId));

function scaled(value: string): bigint | null {
  if (!/^\d{1,11}(?:\.\d{1,3})?$/.test(value)) return null;
  const [whole = '', fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(3, '0'));
}
function remaining(line: OrderLine): bigint | null {
  const ordered = scaled(line.orderedQuantity);
  const received = scaled(line.receivedQuantity);
  return ordered === null || received === null || received > ordered ? null : ordered - received;
}
function decimal(value: bigint): string {
  const digits = value.toString().padStart(4, '0');
  return `${digits.slice(0, -3)}.${digits.slice(-3)}`;
}
function quantity(value: string): string {
  const normalized = value.trim().replace(',', '.');
  if (!/^(?:\d{1,11}(?:\.\d{1,3})?|\.\d{1,3})$/.test(normalized)) return '';
  return normalized.startsWith('.') ? `0${normalized}` : normalized;
}
const newRow = (lineId: string): Row => ({
  key: crypto.randomUUID(),
  lineId,
  unit: '',
  quantity: '',
  lotCode: '',
  expiryDate: '',
  unitCost: '',
  lookup: null,
});
function sameOrder(
  snapshot: PurchaseOrderDetail,
  latest: PurchaseOrderDetail | undefined,
  reconciliation = false,
): boolean {
  return (
    latest !== undefined &&
    sameId(snapshot.id, latest.id) &&
    sameId(snapshot.tenantId, latest.tenantId) &&
    sameId(snapshot.warehouseId, latest.warehouseId) &&
    (snapshot.status === latest.status ||
      (reconciliation &&
        (latest.status === 'partially_received' || latest.status === 'completed'))) &&
    (reconciliation
      ? Number.isInteger(latest.version) && latest.version >= snapshot.version
      : snapshot.version === latest.version) &&
    snapshot.lines.length === latest.lines.length &&
    snapshot.lines.every((line) =>
      latest.lines.some(
        (other) =>
          sameId(line.id, other.id) &&
          sameId(line.productId, other.productId) &&
          line.lineNo === other.lineNo &&
          line.orderedQuantity === other.orderedQuantity &&
          (reconciliation || line.receivedQuantity === other.receivedQuantity) &&
          line.orderedUnit === other.orderedUnit &&
          line.orderedUnitFactor === other.orderedUnitFactor &&
          line.orderedEnteredQuantity === other.orderedEnteredQuantity,
      ),
    )
  );
}

export function PurchaseOrderReceiptDialog(props: Props) {
  const t = useTranslations('inventory.purchaseOrders.receipt');
  const session = useAuthSession();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const { generation, me, order, warehouse, refreshing } = props;
  const allowed =
    session.identityGeneration() === generation &&
    receivable(order) &&
    coversWarehouse(me, order, warehouse);
  useEffect(
    () =>
      session.subscribe(() => {
        if (session.identityGeneration() !== generation) setOpen(false);
      }),
    [session, generation],
  );
  return (
    <>
      {allowed ? (
        <Button
          disabled={refreshing}
          onClick={() => {
            const latestMe = client.getQueryData<Me>(ME_QUERY_KEY);
            const latestOrder = client.getQueryData<PurchaseOrderDetail>(
              purchaseOrderDetailKey(generation, order.id.toLowerCase()),
            );
            if (
              !refreshing &&
              session.identityGeneration() === generation &&
              latestMe &&
              sameId(latestMe.user.id, me.user.id) &&
              coversWarehouse(latestMe, order, warehouse) &&
              sameOrder(order, latestOrder)
            )
              setOpen(true);
          }}
        >
          {t('title')}
        </Button>
      ) : null}
      {open ? <ReceiptEditor {...props} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function ReceiptEditor({
  me,
  generation,
  order,
  warehouse,
  refreshing,
  onClose,
}: Props & { onClose: () => void }) {
  const t = useTranslations('inventory.purchaseOrders.receipt');
  const errorText = useInventoryErrorText();
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const focusField = useRef<string | null>(null);
  const active = useRef(true);
  const sending = useRef(false);
  const [actorId] = useState(me.user.id);
  const [snapshot] = useState(() => ({
    ...order,
    lines: order.lines.map((line) => ({ ...line })),
  }));
  const [receivingWarehouse] = useState(warehouse);
  const [rows, setRows] = useState<Row[]>(() =>
    snapshot.lines.filter((line) => (remaining(line) ?? 0n) > 0n).map((line) => newRow(line.id)),
  );
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [serverError, setServerError] = useState<unknown>(null);
  const [stale, setStale] = useState(false);
  const [frozen, setFrozen] = useState<FrozenWrite | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const catalogKey = useMemo(
    () => [...PURCHASE_ORDERS_KEY, 'receipt-products', generation] as const,
    [generation],
  );
  const lotPrefix = useMemo(
    () =>
      [
        ...PURCHASE_ORDERS_KEY,
        'receipt-lot',
        generation,
        snapshot.id.toLowerCase(),
        snapshot.version,
        snapshot.warehouseId.toLowerCase(),
        id,
      ] as const,
    [generation, snapshot.id, snapshot.version, snapshot.warehouseId, id],
  );
  const current = () => active.current && session.identityGeneration() === generation;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      void client.cancelQueries({ queryKey: lotPrefix });
    };
  }, [client, lotPrefix]);
  useEffect(() => {
    if (focusField.current) document.getElementById(focusField.current)?.focus();
    focusField.current = null;
  }, [rows]);

  const catalogs = useQuery({
    queryKey: catalogKey,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }): Promise<Product[]> =>
      runInventoryRequest(session, async () => {
        const products = new Map<string, Product>();
        const seen = new Set<string>();
        let cursor: string | undefined;
        do {
          if (session.identityGeneration() !== generation || signal.aborted)
            throw new DOMException('Receipt context changed', 'AbortError');
          const page = await unwrap(
            session.api().GET('/inventory/products', {
              params: { query: { limit: 50, status: 'all', ...(cursor ? { cursor } : {}) } },
              signal,
            }),
          );
          for (const product of page.items) products.set(product.id.toLowerCase(), product);
          cursor = page.nextCursor ?? undefined;
          if (cursor && seen.has(cursor)) throw new Error('Repeated catalog cursor');
          if (cursor) seen.add(cursor);
        } while (cursor);
        if (session.identityGeneration() !== generation || signal.aborted)
          throw new DOMException('Receipt context changed', 'AbortError');
        return [...products.values()];
      }),
  });

  // Read the caches again at the write boundary; props alone can lag a permission or order update.
  function contextIsCurrent(reconciliation = false): boolean {
    const latestMe = client.getQueryData<Me>(ME_QUERY_KEY);
    const latestOrder = client.getQueryData<PurchaseOrderDetail>(
      purchaseOrderDetailKey(generation, snapshot.id.toLowerCase()),
    );
    const warehousePages = client.getQueryData<{ pages: { items: Warehouse[] }[] }>([
      ...WAREHOUSES_KEY,
      'list',
      { status: 'all' },
    ]);
    const latestWarehouse = warehousePages?.pages
      .flatMap((page) => page.items)
      .find((item) => sameId(item.id, snapshot.warehouseId));
    const products = client.getQueryData<Product[]>(catalogKey);
    return (
      current() &&
      sameOrder(snapshot, order, reconciliation) &&
      receivable(snapshot) &&
      latestMe !== undefined &&
      sameId(me.user.id, actorId) &&
      sameId(latestMe.user.id, actorId) &&
      client.getQueryState(ME_QUERY_KEY)?.status === 'success' &&
      client.getQueryState(purchaseOrderDetailKey(generation, snapshot.id.toLowerCase()))
        ?.status === 'success' &&
      sameOrder(snapshot, latestOrder, reconciliation) &&
      coversWarehouse(latestMe, snapshot, latestWarehouse) &&
      receivingWarehouse !== undefined &&
      latestWarehouse?.branchId?.toLowerCase() === receivingWarehouse.branchId?.toLowerCase() &&
      (!costAllowed || costViewCoversWarehouse(latestMe, receivingWarehouse)) &&
      products !== undefined &&
      snapshot.lines.every((line) =>
        products.some(
          (product) => sameId(product.id, line.productId) && product.status === 'active',
        ),
      )
    );
  }
  const mutation = useMutation({
    retry: false,
    mutationFn: ({ write, reconciliation }: { write: FrozenWrite; reconciliation: boolean }) =>
      runInventoryRequest(session, async () => {
        if (
          !contextIsCurrent(reconciliation) ||
          !sameId(write.id, snapshot.id) ||
          (reconciliation && (!uncertain || write !== frozen))
        )
          throw new ApiError(409, null, '', 'VERSION_CONFLICT');
        const result = await unwrap(
          session.api().POST('/inventory/purchase-orders/{id}/receipts', {
            params: { path: { id: write.id }, header: { 'Idempotency-Key': write.key } },
            body: write.body,
          }),
        );
        const parsed = purchaseOrderReceiptSchema.safeParse(result);
        if (
          !parsed.success ||
          !sameId(result.order.id, snapshot.id) ||
          !sameId(result.order.tenantId, snapshot.tenantId) ||
          !sameId(result.order.warehouseId, snapshot.warehouseId) ||
          !sameId(result.document.warehouseId, snapshot.warehouseId) ||
          result.document.kind !== 'receipt' ||
          result.document.source !== 'purchase_receipt'
        )
          throw new ApiError(200, null, '', 'INVALID_RESPONSE');
        return result;
      }),
  });
  const locked = frozen !== null || mutation.isPending;
  const changed = stale || !sameOrder(snapshot, order);
  const allowed = receivable(order) && coversWarehouse(me, order, warehouse);
  const costAllowed =
    receivingWarehouse !== undefined && costViewCoversWarehouse(me, receivingWarehouse);
  // A committed receipt can change progress before its lost response is explicitly reconciled.
  const canReconcile =
    uncertain &&
    frozen !== null &&
    !catalogs.isError &&
    !catalogs.isFetching &&
    contextIsCurrent(true);
  const submitBlocked =
    locked ||
    refreshing ||
    changed ||
    !allowed ||
    !catalogs.data ||
    catalogs.isError ||
    catalogs.isFetching;
  const lookupError = rows.find((row) => row.lookup?.status === 'error')?.lookup;
  const accessError = [
    serverError,
    catalogs.error,
    lookupError?.status === 'error' ? lookupError.error : null,
  ].find((error) => error instanceof ApiError && error.status === 403);
  useEffect(() => {
    if (accessError && session.identityGeneration() === generation) {
      void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
      void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
    }
  }, [accessError, client, session, generation]);
  useEffect(() => {
    const dialog = form.current?.closest('dialog');
    const cancel = (event: Event) => {
      if (sending.current || locked) event.preventDefault();
    };
    dialog?.addEventListener('cancel', cancel);
    return () => dialog?.removeEventListener('cancel', cancel);
  }, [locked]);
  useEffect(() => {
    if (serverError || changed || errors.form) alert.current?.focus();
    else if (Object.keys(errors).length)
      form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors, serverError, changed]);

  function changeRow(key: string, patch: Partial<Row>) {
    if (!current() || sending.current || locked) return;
    if (patch.lotCode !== undefined || patch.lineId !== undefined)
      void client.cancelQueries({ queryKey: [...lotPrefix, key] });
    setRows((old) =>
      old.map((row) => {
        if (row.key !== key) return row;
        if (patch.lineId !== undefined) return { ...newRow(patch.lineId), key };
        if (
          patch.expiryDate !== undefined &&
          row.lookup?.status === 'ready' &&
          row.lookup.result.exists
        )
          return row;
        return {
          ...row,
          ...patch,
          ...(patch.lotCode !== undefined
            ? {
                lookup: null,
                expiryDate:
                  row.lookup?.status === 'ready' && row.lookup.result.exists ? '' : row.expiryDate,
              }
            : {}),
        };
      }),
    );
    setErrors({});
    setServerError(null);
  }

  async function lookupLot(row: Row, force = false) {
    if (sending.current || locked || !contextIsCurrent() || !row.lotCode.trim()) return;
    if (!force && row.lookup && row.lookup.code === row.lotCode && row.lookup.status !== 'error')
      return;
    const line = snapshot.lines.find((line) => sameId(line.id, row.lineId));
    if (
      !line ||
      !purchaseOrderReceiptLotQuerySchema.safeParse({
        productId: line.productId,
        lotCode: row.lotCode,
      }).success
    ) {
      setErrors((old) => ({ ...old, [`${row.key}.lotCode`]: 'lot' }));
      return;
    }
    const token = crypto.randomUUID();
    const matches = (candidate: Row) =>
      candidate.key === row.key &&
      candidate.lineId === row.lineId &&
      candidate.lotCode === row.lotCode &&
      candidate.lookup?.token === token;
    setRows((old) =>
      old.map<Row>((candidate) =>
        candidate.key === row.key
          ? { ...candidate, lookup: { token, code: row.lotCode, status: 'pending' } }
          : candidate,
      ),
    );
    try {
      const result = await client.fetchQuery({
        queryKey: [...lotPrefix, row.key, line.id, line.productId, row.lotCode, token],
        retry: false,
        staleTime: 0,
        queryFn: ({ signal }) =>
          runInventoryRequest(session, async () => {
            if (!contextIsCurrent() || signal.aborted)
              throw new DOMException('Receipt context changed', 'AbortError');
            const result = await unwrap(
              session.api().GET('/inventory/purchase-orders/{id}/receipt-lot', {
                params: {
                  path: { id: snapshot.id },
                  query: { productId: line.productId, lotCode: row.lotCode },
                },
                signal,
                cache: 'no-store',
              }),
            );
            const parsed = purchaseOrderReceiptLotSchema.safeParse(result);
            if (!parsed.success) throw new ApiError(200, null, '', 'INVALID_RESPONSE');
            if (!contextIsCurrent() || signal.aborted)
              throw new DOMException('Receipt context changed', 'AbortError');
            return parsed.data;
          }),
      });
      if (!contextIsCurrent() || sending.current) return;
      setRows((old) =>
        old.map<Row>((candidate) =>
          matches(candidate)
            ? {
                ...candidate,
                lookup: { token, code: row.lotCode, status: 'ready', result },
                expiryDate: result.exists ? (result.expiryDate ?? '') : candidate.expiryDate,
              }
            : candidate,
        ),
      );
    } catch (error) {
      if (!contextIsCurrent() || sending.current) return;
      setRows((old) =>
        old.map<Row>((candidate) =>
          matches(candidate)
            ? { ...candidate, lookup: { token, code: row.lotCode, status: 'error', error } }
            : candidate,
        ),
      );
    }
  }

  function buildBody(products: Product[]): ReceiptBody | null {
    const nextErrors: Errors = {};
    const seen = new Set<string>();
    const totals = new Map<string, bigint>();
    const lines: ReceiptBody['lines'] = rows.map((row) => {
      const line = snapshot.lines.find((line) => sameId(line.id, row.lineId));
      const product = products.find((product) => line && sameId(product.id, line.productId));
      const unit = unitOptions(product ?? null).find(
        (unit) => unit.name === (row.unit || product?.baseUnit),
      );
      const converted = convertToBaseQuantity(quantity(row.quantity), unit?.factor ?? '');
      const lotCode = row.lotCode.trim() ? row.lotCode : undefined;
      let expiryDate = row.expiryDate || undefined;
      if (!line || remaining(line) === null) nextErrors[`${row.key}.lineId`] = 'line';
      else if (!product || product.status !== 'active') nextErrors[`${row.key}.lineId`] = 'product';
      if (!unit) nextErrors[`${row.key}.unit`] = 'unit';
      if (!converted.ok) nextErrors[`${row.key}.quantity`] = 'quantity';
      else if (line) {
        const total = (totals.get(line.id) ?? 0n) + (scaled(converted.quantity) ?? 0n);
        totals.set(line.id, total);
        if (total > (remaining(line) ?? 0n)) nextErrors[`${row.key}.quantity`] = 'exceeds';
      }
      if (line && lotCode) {
        const pair = `${line.productId.toLowerCase()}\u0000${lotCode}`;
        if (seen.has(pair)) nextErrors[`${row.key}.lotCode`] = 'duplicate';
        seen.add(pair);
      }
      const costText = costAllowed ? row.unitCost.trim() : '';
      if (
        costAllowed &&
        costText !== '' &&
        (!/^\d+$/.test(costText) || Number(costText) > MAX_UNIT_PRICE_VND)
      )
        nextErrors[`${row.key}.unitCost`] = 'cost';
      if (lotCode) {
        if (
          !purchaseOrderReceiptLotQuerySchema.safeParse({ productId: line?.productId, lotCode })
            .success
        )
          nextErrors[`${row.key}.lotCode`] = 'lot';
        else if (row.lookup?.status !== 'ready' || row.lookup.code !== lotCode)
          nextErrors[`${row.key}.lotCode`] = 'lookup';
        else if (row.lookup.result.exists) expiryDate = row.lookup.result.expiryDate ?? undefined;
      }
      return {
        lineId: row.lineId,
        enteredUnit: unit?.name ?? row.unit,
        enteredQuantity: quantity(row.quantity),
        ...(lotCode ? { lotCode } : {}),
        ...(expiryDate ? { expiryDate } : {}),
        ...(costText ? { unitCostVnd: Number(costText) } : {}),
      };
    });
    const body: ReceiptBody = { lines, ...(note === '' ? {} : { note }) };
    const parsed = purchaseOrderReceiptBodySchema.safeParse(body);
    if (!parsed.success)
      for (const issue of parsed.error.issues) {
        const [field, index, column] = issue.path;
        if (field === 'note') nextErrors.note = 'note';
        else if (field === 'lines' && typeof index === 'number' && rows[index]) {
          let columnName: 'quantity' | 'unit' | 'lotCode' | 'expiryDate' | 'unitCost' | 'lineId' =
            'lineId';
          let validation: Validation = 'line';
          if (column === 'enteredQuantity') [columnName, validation] = ['quantity', 'quantity'];
          else if (column === 'enteredUnit') [columnName, validation] = ['unit', 'unit'];
          else if (column === 'lotCode') [columnName, validation] = ['lotCode', 'lot'];
          else if (column === 'expiryDate') [columnName, validation] = ['expiryDate', 'expiry'];
          else if (column === 'unitCostVnd') [columnName, validation] = ['unitCost', 'cost'];
          nextErrors[`${rows[index].key}.${columnName}`] ??= validation;
        } else nextErrors.form = 'lines';
      }
    if (Object.keys(nextErrors).length) {
      setErrors(nextErrors);
      return null;
    }
    return body;
  }

  async function send(write: FrozenWrite, reconciliation = false) {
    sending.current = true;
    setFrozen(write);
    if (!reconciliation) setUncertain(false);
    setServerError(null);
    try {
      const result = await mutation.mutateAsync({ write, reconciliation });
      if (!current()) return;
      toast({ title: t('success', { code: result.document.code, order: result.order.code }) });
      onClose();
      // One invalidation refreshes orders, stock, documents, pending issues, and alerts together.
      void client.invalidateQueries({ queryKey: INVENTORY_QUERY_KEY });
    } catch (error) {
      if (!current()) return;
      setServerError(error);
      if (reconciliation) {
        setUncertain(true);
      } else if (
        !(error instanceof ApiError) ||
        error.status === 408 ||
        error.status >= 500 ||
        error.code === 'INVALID_RESPONSE'
      ) {
        setUncertain(true);
      } else {
        setFrozen(null);
        const rowKey =
          write.rowKeys[(errorLineNo(error) ?? (write.rowKeys.length === 1 ? 1 : 0)) - 1];
        if (rowKey && error.code === 'QUANTITY_INVALID')
          setErrors({ [`${rowKey}.quantity`]: 'quantity' });
        if (rowKey && error.code === 'RECEIVE_EXCEEDS_ORDERED')
          setErrors({ [`${rowKey}.quantity`]: 'exceeds' });
        if (error.code === 'LOT_EXPIRY_MISMATCH')
          setRows((old) =>
            old.map((row) => (!rowKey || row.key === rowKey ? { ...row, lookup: null } : row)),
          );
      }
    } finally {
      sending.current = false;
    }
  }
  async function submit() {
    if (!current() || sending.current || submitBlocked) return;
    if (!contextIsCurrent()) {
      setStale(true);
      return;
    }
    const products = client.getQueryData<Product[]>(catalogKey);
    if (!products) return;
    setErrors({});
    setServerError(null);
    const body = buildBody(products);
    if (!body) return;
    // Freeze before the first send, including nested values; retries never rebuild from inputs.
    body.lines.forEach((line) => Object.freeze(line));
    Object.freeze(body.lines);
    Object.freeze(body);
    await send(
      Object.freeze({
        id: snapshot.id,
        key: crypto.randomUUID(),
        body,
        rowKeys: rows.map((row) => row.key),
      }),
    );
  }
  const close = () => {
    if (current() && !sending.current && !locked) onClose();
  };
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
    'h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 text-base text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand disabled:opacity-50 aria-invalid:border-danger pointer-fine:text-sm';
  const specificError =
    serverError instanceof ApiError && serverError.code === 'RECEIVE_EXCEEDS_ORDERED'
      ? t('validation.exceeds')
      : serverError instanceof ApiError &&
          (serverError.code === 'INVALID_TRANSITION' ||
            serverError.code === 'PURCHASE_ORDER_NOT_EDITABLE')
        ? t('changed')
        : errorText(serverError);
  return (
    <Dialog
      open
      title={t('title')}
      description={t('description')}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      dismissOnBackdrop={false}
      className="max-w-3xl max-h-[90dvh] overflow-y-auto"
      footer={
        <>
          <Button variant="outline" disabled={locked} onClick={close}>
            {t('dismiss')}
          </Button>
          {uncertain ? (
            <Button
              disabled={mutation.isPending || refreshing || !canReconcile}
              aria-busy={mutation.isPending}
              onClick={() => {
                if (!frozen || sending.current || mutation.isPending || !current()) return;
                if (!contextIsCurrent(true)) {
                  setStale(true);
                  return;
                }
                void send(frozen, true);
              }}
            >
              {t('retryReceipt')}
            </Button>
          ) : (
            <Button
              type="submit"
              form={`${id}-form`}
              disabled={submitBlocked}
              aria-busy={mutation.isPending}
            >
              {t(mutation.isPending ? 'pending' : 'confirm')}
            </Button>
          )}
        </>
      }
    >
      <form
        ref={form}
        id={`${id}-form`}
        noValidate
        aria-busy={mutation.isPending}
        className="flex min-w-0 flex-col gap-4 [&_input]:scroll-mb-28 [&_select]:scroll-mb-28"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p className="break-words text-sm font-semibold">
          {t('order', {
            code: snapshot.code,
            warehouse: receivingWarehouse?.name ?? snapshot.warehouseId,
          })}
        </p>
        {catalogs.isPending ? <p role="status">{t('loading')}</p> : null}
        {catalogs.isError ? (
          <Notice tone="danger" live>
            <p>{t('catalogError')}</p>
            <Button variant="outline" disabled={locked} onClick={() => void catalogs.refetch()}>
              {t('retry')}
            </Button>
          </Notice>
        ) : null}
        <ul aria-label={t('remainders')} className="grid min-w-0 gap-2 sm:grid-cols-2">
          {snapshot.lines.map((line) => {
            const product = catalogs.data?.find((product) => sameId(product.id, line.productId));
            const rest = remaining(line);
            return (
              <li
                key={line.id}
                className="min-w-0 rounded-control border border-line bg-surface p-3"
              >
                <p className="break-words text-sm font-medium">
                  {t('lineProduct', { number: line.lineNo, name: product?.name ?? line.productId })}
                </p>
                <p className="mt-1 text-sm text-ink-muted">
                  {t('remaining')}:{' '}
                  <span className="font-semibold tabular-nums text-ink">
                    {rest === null
                      ? t('unavailable')
                      : `${decimal(rest)} ${product?.baseUnit ?? ''}`}
                  </span>
                </p>
              </li>
            );
          })}
        </ul>
        {rows.map((row, index) => {
          const line = snapshot.lines.find((line) => sameId(line.id, row.lineId));
          const product = catalogs.data?.find(
            (product) => line && sameId(product.id, line.productId),
          );
          const units = unitOptions(product ?? null);
          const selectedUnit = row.unit || product?.baseUnit || '';
          const factor = units.find((unit) => unit.name === selectedUnit)?.factor ?? '';
          const preview = convertToBaseQuantity(quantity(row.quantity), factor);
          const expiryLocked = row.lookup?.status === 'ready' && row.lookup.result.exists;
          return (
            <fieldset
              key={row.key}
              disabled={locked || !allowed}
              className="flex min-w-0 flex-col gap-3 rounded-card border border-line p-3 sm:p-4"
            >
              <legend className="px-1 text-sm font-semibold">
                {t('row', { number: index + 1 })}
              </legend>
              <div
                className="flex min-w-0 flex-col gap-1.5"
                data-invalid={!!errors[`${row.key}.lineId`]}
              >
                <label htmlFor={`${id}-${row.key}-lineId`} className="text-sm font-medium">
                  {t('product')}
                </label>
                <select
                  id={`${id}-${row.key}-lineId`}
                  className={selectClass}
                  value={row.lineId}
                  disabled={locked || !allowed}
                  {...errorProps(`${row.key}.lineId`)}
                  onChange={(event) => changeRow(row.key, { lineId: event.target.value })}
                >
                  {snapshot.lines.map((item) => (
                    <option key={item.id} value={item.id} disabled={(remaining(item) ?? 0n) <= 0n}>
                      {t('lineProduct', {
                        number: item.lineNo,
                        name:
                          catalogs.data?.find((product) => sameId(product.id, item.productId))
                            ?.name ?? item.productId,
                      })}
                    </option>
                  ))}
                </select>
                {message(`${row.key}.lineId`)}
              </div>
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <div
                  className="flex min-w-0 flex-col gap-1.5"
                  data-invalid={!!errors[`${row.key}.quantity`]}
                >
                  <label htmlFor={`${id}-${row.key}-quantity`} className="text-sm font-medium">
                    {t('quantity')}
                  </label>
                  <Input
                    id={`${id}-${row.key}-quantity`}
                    inputMode="decimal"
                    value={row.quantity}
                    disabled={locked || !allowed}
                    {...errorProps(`${row.key}.quantity`)}
                    onChange={(event) => changeRow(row.key, { quantity: event.target.value })}
                  />
                  {message(`${row.key}.quantity`)}
                </div>
                <div
                  className="flex min-w-0 flex-col gap-1.5"
                  data-invalid={!!errors[`${row.key}.unit`]}
                >
                  <label htmlFor={`${id}-${row.key}-unit`} className="text-sm font-medium">
                    {t('unit')}
                  </label>
                  <select
                    id={`${id}-${row.key}-unit`}
                    className={selectClass}
                    value={selectedUnit}
                    disabled={locked || !allowed}
                    {...errorProps(`${row.key}.unit`)}
                    onChange={(event) => changeRow(row.key, { unit: event.target.value })}
                  >
                    <option value="">{t('chooseUnit')}</option>
                    {row.unit && !units.some((unit) => unit.name === row.unit) ? (
                      <option value={row.unit}>{row.unit}</option>
                    ) : null}
                    {units.map((unit) => (
                      <option key={unit.name} value={unit.name}>
                        {unit.name}
                      </option>
                    ))}
                  </select>
                  {message(`${row.key}.unit`)}
                </div>
              </div>
              {preview.ok ? (
                <p className="text-sm tabular-nums text-ink-muted">
                  {t('preview', { quantity: preview.quantity, unit: product?.baseUnit ?? '' })}
                </p>
              ) : null}
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <div
                  className="flex min-w-0 flex-col gap-1.5"
                  data-invalid={!!errors[`${row.key}.lotCode`] || row.lookup?.status === 'error'}
                >
                  <label htmlFor={`${id}-${row.key}-lotCode`} className="text-sm font-medium">
                    {t('lotCode')}
                  </label>
                  <Input
                    id={`${id}-${row.key}-lotCode`}
                    value={row.lotCode}
                    disabled={locked || !allowed}
                    {...errorProps(`${row.key}.lotCode`)}
                    aria-invalid={!!errors[`${row.key}.lotCode`] || row.lookup?.status === 'error'}
                    aria-describedby={
                      errors[`${row.key}.lotCode`]
                        ? `${id}-${row.key}.lotCode-error`
                        : `${id}-${row.key}-lotHint ${id}-${row.key}-lookup`
                    }
                    onChange={(event) => changeRow(row.key, { lotCode: event.target.value })}
                    onBlur={() => void lookupLot(row)}
                  />
                  <p id={`${id}-${row.key}-lotHint`} className="text-sm text-ink-muted">
                    {t('lotHint')}
                  </p>
                  {message(`${row.key}.lotCode`)}
                  <div
                    id={`${id}-${row.key}-lookup`}
                    className="text-sm text-ink-muted"
                    aria-live="polite"
                  >
                    {row.lookup?.status === 'pending' ? (
                      <p role="status">{t('lookupPending')}</p>
                    ) : null}
                    {row.lookup?.status === 'ready' ? (
                      <p>{t(row.lookup.result.exists ? 'existingLot' : 'newLot')}</p>
                    ) : null}
                    {row.lookup?.status === 'error' ? (
                      <>
                        <p role="alert">{errorText(row.lookup.error)}</p>
                        <Button variant="outline" onClick={() => void lookupLot(row, true)}>
                          {t('retryLot')}
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>
                <div
                  className="flex min-w-0 flex-col gap-1.5"
                  data-invalid={!!errors[`${row.key}.expiryDate`]}
                >
                  <label htmlFor={`${id}-${row.key}-expiryDate`} className="text-sm font-medium">
                    {t('expiryDate')}
                  </label>
                  <Input
                    id={`${id}-${row.key}-expiryDate`}
                    type="date"
                    value={row.expiryDate}
                    readOnly={expiryLocked}
                    disabled={locked || !allowed || row.lookup?.status === 'pending'}
                    {...errorProps(`${row.key}.expiryDate`)}
                    onChange={(event) => changeRow(row.key, { expiryDate: event.target.value })}
                  />
                  {message(`${row.key}.expiryDate`)}
                </div>
              </div>
              {costAllowed ? (
                <div
                  className="flex min-w-0 flex-col gap-1.5 sm:max-w-[calc(50%-0.375rem)]"
                  data-invalid={!!errors[`${row.key}.unitCost`]}
                >
                  <label htmlFor={`${id}-${row.key}-unitCost`} className="text-sm font-medium">
                    {t('unitCost')}
                  </label>
                  <Input
                    id={`${id}-${row.key}-unitCost`}
                    inputMode="numeric"
                    maxLength={10}
                    value={row.unitCost}
                    disabled={locked || !allowed}
                    {...errorProps(`${row.key}.unitCost`)}
                    aria-describedby={
                      errors[`${row.key}.unitCost`]
                        ? `${id}-${row.key}.unitCost-error`
                        : `${id}-${row.key}-unitCost-hint`
                    }
                    onChange={(event) => changeRow(row.key, { unitCost: event.target.value })}
                  />
                  {message(`${row.key}.unitCost`)}
                  <p id={`${id}-${row.key}-unitCost-hint`} className="text-sm text-ink-muted">
                    {t('unitCostHint', { unit: product?.baseUnit ?? '' })}
                  </p>
                </div>
              ) : null}
              {rows.length > 1 ? (
                <Button
                  variant="ghost"
                  className="self-start"
                  disabled={locked || !allowed}
                  onClick={() => {
                    if (!current() || sending.current || locked) return;
                    void client.cancelQueries({ queryKey: [...lotPrefix, row.key] });
                    const retained = rows.filter((item) => item.key !== row.key);
                    focusField.current = `${id}-${retained[Math.max(0, index - 1)]!.key}-quantity`;
                    setRows((old) => old.filter((item) => item.key !== row.key));
                    setErrors({});
                  }}
                >
                  {t('removeRow', { number: index + 1 })}
                </Button>
              ) : null}
            </fieldset>
          );
        })}
        <Button
          variant="outline"
          className="self-start"
          disabled={
            locked ||
            !allowed ||
            rows.length >= STOCK_LINES_MAX ||
            !snapshot.lines.some((line) => (remaining(line) ?? 0n) > 0n)
          }
          onClick={() => {
            if (!current() || sending.current || locked || rows.length >= STOCK_LINES_MAX) return;
            const line = snapshot.lines.find((line) => (remaining(line) ?? 0n) > 0n);
            if (!line) return;
            const row = newRow(rows.at(-1)?.lineId ?? line.id);
            focusField.current = `${id}-${row.key}-quantity`;
            setRows((old) => [...old, row]);
            setErrors({});
          }}
        >
          {t('addRow')}
        </Button>
        <div className="flex min-w-0 flex-col gap-1.5" data-invalid={!!errors.note}>
          <label htmlFor={`${id}-note`} className="text-sm font-medium">
            {t('note')}
          </label>
          <Input
            id={`${id}-note`}
            value={note}
            disabled={locked || !allowed}
            {...errorProps('note')}
            onChange={(event) => {
              if (current() && !sending.current && !locked) {
                setNote(event.target.value);
                setErrors({});
                setServerError(null);
              }
            }}
          />
          {message('note')}
          <p className="text-sm text-ink-muted">{t('noteHelp')}</p>
        </div>
        {serverError || uncertain || changed || !allowed || errors.form ? (
          <div ref={alert} role="alert" tabIndex={-1}>
            <Notice tone="danger">
              {serverError ? <p>{specificError}</p> : null}
              {uncertain ? <p>{t('uncertain')}</p> : null}
              {changed || !allowed ? <p>{t('changed')}</p> : null}
              {errors.form ? <p>{t(`validation.${errors.form}`)}</p> : null}
            </Notice>
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}
