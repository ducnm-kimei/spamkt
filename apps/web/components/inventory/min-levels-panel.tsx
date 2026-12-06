'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import { ME_QUERY_KEY, type Me, useMe } from '@/lib/auth/use-me';
import { manageCoversBranch, manageCoversCentral } from '@/lib/inventory/access';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import { buildMinLevelsBody, minimumInput } from '@/lib/inventory/min-level-form';
import {
  useMinimumProducts,
  useMinLevels,
  useSaveMinLevels,
  type MinLevelItem,
} from '@/lib/inventory/min-levels';
import { INVENTORY_AVAILABILITY_QUERY_KEY } from '@/lib/inventory/queries';
import { isAbort, useIdentityGeneration } from '@/lib/inventory/settings';
import { displayQuantity, useAllWarehouses } from '@/lib/inventory/stock';
import type { Warehouse } from '@/lib/inventory/warehouses';
import { InventoryFrame } from './inventory-frame';

const selectClass =
  'h-11 w-full rounded-control border border-line bg-surface-raised px-3 text-base text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand disabled:opacity-60 pointer-fine:text-sm';

/** Display only: whether any manage scope could write a minimum. The API checks every write. */
export function canWriteMinimums(me: Pick<Me, 'permissions'>): boolean {
  const manage = me.permissions['inventory.manage'];
  return manage !== undefined && (manage.all || manage.branchIds.length > 0);
}

export function coversMinimumWarehouse(me: Pick<Me, 'permissions'>, warehouse: Warehouse) {
  return (
    warehouse.status === 'active' &&
    (warehouse.branchId === null
      ? manageCoversCentral(me)
      : manageCoversBranch(me, warehouse.branchId))
  );
}

/** A pair to edit: an existing minimum (version ≥ 1) or an empty create form. */
export type MinimumSeed = {
  warehouseId: string;
  productId: string;
  productLabel: string;
  minQuantity: string;
  version: number;
} | null;

export function seedFromLevel(level: MinLevelItem): MinimumSeed {
  return {
    warehouseId: level.warehouseId.toLowerCase(),
    productId: level.productId.toLowerCase(),
    productLabel: `${level.productCode} · ${level.productName}`,
    minQuantity: level.minQuantity,
    version: level.version,
  };
}

/** Remembers the control that opened the editor and returns focus to it when the editor closes. */
export function useMinimumEditor() {
  const [state, setState] = useState<{ open: boolean; seed: MinimumSeed; key: number }>({
    open: false,
    seed: null,
    key: 0,
  });
  const opener = useRef<HTMLElement | null>(null);
  const open = (seed: MinimumSeed) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setState((current) => ({ open: true, seed, key: current.key + 1 }));
  };
  const close = () => {
    setState((current) => ({ ...current, open: false }));
    const target = opener.current;
    opener.current = null;
    if (target?.isConnected) queueMicrotask(() => target.focus());
  };
  return { ...state, openEditor: open, closeEditor: close };
}

export function MinLevelsPanel({ me, embedded = false }: Readonly<{ me: Me; embedded?: boolean }>) {
  const generation = useIdentityGeneration();
  const body = <MinLevelsBody key={generation} me={me} generation={generation} />;
  return embedded ? body : <InventoryFrame me={me}>{body}</InventoryFrame>;
}

function MinLevelsBody({ me, generation }: Readonly<{ me: Me; generation: number }>) {
  const t = useTranslations('inventory.minLevels');
  const errorText = useInventoryErrorText();
  const id = useId();
  const levels = useMinLevels(generation, undefined);
  const { warehouses, isPending: warehousesPending } = useAllWarehouses();
  // Loaded before any edit opens, so the editor knows at once whether a product is archived.
  const products = useMinimumProducts(generation, canWriteMinimums(me));
  const editor = useMinimumEditor();
  const byId = new Map(warehouses.map((warehouse) => [warehouse.id.toLowerCase(), warehouse]));
  const items = levels.data ?? [];
  const writable = canWriteMinimums(me);
  const canEdit = (level: MinLevelItem) => {
    const warehouse = byId.get(level.warehouseId.toLowerCase());
    return !products.isPending && warehouse !== undefined && coversMinimumWarehouse(me, warehouse);
  };

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-4 rounded-card border border-line bg-surface-raised p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id={`${id}-title`} className="text-lg font-semibold">
            {t('title')}
          </h2>
          <p className="text-sm text-ink-muted">{t('description')}</p>
        </div>
        {writable ? (
          <Button variant="outline" onClick={() => editor.openEditor(null)}>
            {t('configure')}
          </Button>
        ) : null}
      </div>
      {levels.isPending || warehousesPending ? (
        <div role="status" aria-label={t('loading')}>
          <Skeleton className="h-20" />
        </div>
      ) : levels.isError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-control border border-danger bg-danger-soft p-3 text-sm"
        >
          <p>
            {t('loadError')} {errorText(levels.error)}
          </p>
          <Button variant="outline" onClick={() => void levels.refetch()}>
            {t('retry')}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('empty')}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {items.map((level) => {
            const warehouseName =
              byId.get(level.warehouseId.toLowerCase())?.name ?? t('unknownWarehouse');
            return (
              <li
                key={`${level.warehouseId}:${level.productId}`}
                className="flex flex-wrap items-center justify-between gap-3 py-3"
              >
                <div className="min-w-0">
                  <p className="break-words font-medium">{level.productName}</p>
                  <p className="font-mono text-xs text-ink-muted">{level.productCode}</p>
                  <p className="text-sm text-ink-muted">{warehouseName}</p>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{`${displayQuantity(level.minQuantity)} ${level.baseUnit}`}</span>
                  {canEdit(level) ? (
                    <Button
                      variant="ghost"
                      aria-label={t('editNamed', {
                        product: level.productName,
                        warehouse: warehouseName,
                      })}
                      onClick={() => editor.openEditor(seedFromLevel(level))}
                    >
                      {t('edit')}
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {writable && editor.open ? (
        <MinLevelEditor
          key={editor.key}
          me={me}
          generation={generation}
          warehouses={warehouses}
          warehousesReady={!warehousesPending}
          seed={editor.seed}
          onClose={editor.closeEditor}
        />
      ) : null}
    </section>
  );
}

const pairKey = (warehouseId: string, productId: string) =>
  warehouseId && productId ? `${warehouseId.toLowerCase()}:${productId.toLowerCase()}` : null;

/** The one minimum editor, shared by the settings page and the stock page. Mount only while open. */
export function MinLevelEditor({
  me,
  generation,
  warehouses,
  warehousesReady,
  seed,
  onClose,
}: Readonly<{
  me: Me;
  generation: number;
  warehouses: readonly Warehouse[];
  warehousesReady: boolean;
  seed: MinimumSeed;
  onClose: () => void;
}>) {
  const t = useTranslations('inventory.minLevels');
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const client = useQueryClient();
  const live = useMe();
  const id = useId();
  const [warehouseId, setWarehouseId] = useState(seed?.warehouseId ?? '');
  const [productId, setProductId] = useState(seed?.productId ?? '');
  const seeded = seed ? minimumInput(seed.minQuantity) : '';
  const [quantity, setQuantity] = useState(seeded);
  const [baseline, setBaseline] = useState(seeded);
  const [version, setVersion] = useState<number | null>(seed?.version ?? null);
  const [adoptedFor, setAdoptedFor] = useState<string | null>(
    seed ? pairKey(seed.warehouseId, seed.productId) : null,
  );
  const [switching, setSwitching] = useState<{
    field: 'warehouse' | 'product';
    value: string;
  } | null>(null);
  const [fieldError, setFieldError] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reloading, setReloading] = useState(false);
  const sending = useRef(false);
  const mounted = useRef(true);
  const quantityRef = useRef<HTMLInputElement>(null);
  const products = useMinimumProducts(generation);
  const levels = useMinLevels(generation, warehouseId || null);
  const save = useSaveMinLevels(generation);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (fieldError) quantityRef.current?.focus();
  }, [fieldError]);

  const key = pairKey(warehouseId, productId);
  const adopt = (items: readonly MinLevelItem[], force: boolean) => {
    const level = items.find((item) => item.productId.toLowerCase() === productId.toLowerCase());
    const value = level ? minimumInput(level.minQuantity) : '';
    // Typed input survives a late first load; only an explicit reload replaces it.
    if (force || quantity === baseline) setQuantity(value);
    setBaseline(value);
    setVersion(level?.version ?? 0);
    setAdoptedFor(key);
  };
  useEffect(() => {
    if (key !== null && adoptedFor !== key && levels.data && !levels.isFetching)
      adopt(levels.data, false);
  });

  const choices = warehouses.filter((warehouse) => coversMinimumWarehouse(me, warehouse));
  const active = products.data ?? [];
  const activeIds = new Set(active.map((product) => product.id.toLowerCase()));
  const archived =
    products.isSuccess && productId !== '' && !activeIds.has(productId.toLowerCase());
  const pending = save.isPending || reloading;
  const dirty = quantity !== baseline;
  const conflict = error instanceof ApiError && error.status === 409;
  const existing = adoptedFor === key && version !== null && version >= 1;

  const apply = (field: 'warehouse' | 'product', value: string) => {
    if (field === 'warehouse') setWarehouseId(value);
    else setProductId(value);
    setQuantity('');
    setBaseline('');
    setVersion(null);
    setAdoptedFor(null);
    setFieldError(false);
    setError(null);
    setSwitching(null);
  };
  const choose = (field: 'warehouse' | 'product', value: string) => {
    if (pending) return;
    if (dirty) setSwitching({ field, value });
    else apply(field, value);
  };

  const allowed = () => {
    const latest = live.data;
    const warehouse = warehouses.find(
      (item) => item.id.toLowerCase() === warehouseId.toLowerCase(),
    );
    return (
      latest !== undefined &&
      latest.user.id.toLowerCase() === me.user.id.toLowerCase() &&
      warehouse !== undefined &&
      coversMinimumWarehouse(latest, warehouse)
    );
  };
  const send = (minQuantity: string | null) => {
    if (sending.current || pending || key === null || adoptedFor !== key || version === null)
      return;
    const built = buildMinLevelsBody({
      warehouseId,
      levels: [{ key: 'line', productId, minQuantity, expectedVersion: version }],
    });
    if (!built.ok) {
      setFieldError(Boolean(built.errors['line.minQuantity']));
      return;
    }
    if (!allowed()) return;
    setFieldError(false);
    setError(null);
    sending.current = true;
    save.mutate(built.body, {
      onSuccess: () => {
        if (!mounted.current) return;
        toast({ title: t(minQuantity === null ? 'removed' : 'saved') });
        onClose();
      },
      onError: (failure) => {
        if (isAbort(failure) || !mounted.current) return;
        setError(failure);
        if (failure instanceof ApiError && failure.status === 403) {
          void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
          void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
        }
      },
      onSettled: () => {
        sending.current = false;
      },
    });
  };
  const reload = async () => {
    if (pending) return;
    setReloading(true);
    try {
      const result = await levels.refetch();
      if (mounted.current && result.data) {
        adopt(result.data, true);
        setError(null);
        setFieldError(false);
      }
    } finally {
      if (mounted.current) setReloading(false);
    }
  };

  const productOptions = [
    ...(archived && seed && seed.productId === productId.toLowerCase()
      ? [
          {
            id: productId,
            label: t('archivedProduct', { label: seed.productLabel }),
            disabled: true,
          },
        ]
      : []),
    ...active.map((product) => ({
      id: product.id.toLowerCase(),
      label: `${product.code} · ${product.name}`,
      disabled: false,
    })),
  ];

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !pending && !sending.current) onClose();
      }}
      title={t('dialogTitle')}
      description={t('dialogDescription')}
      dismissOnBackdrop={false}
    >
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!archived) send(quantity);
        }}
      >
        {error ? (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-3 rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
          >
            <p>{errorText(error)}</p>
            {conflict ? (
              <Button variant="outline" aria-disabled={pending} onClick={() => void reload()}>
                {t('reload')}
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-warehouse`} className="text-sm font-medium">
            {t('warehouse')}
          </label>
          {warehousesReady ? (
            <select
              id={`${id}-warehouse`}
              className={selectClass}
              value={warehouseId}
              disabled={pending}
              onChange={(event) => choose('warehouse', event.target.value)}
            >
              <option value="">{t('chooseWarehouse')}</option>
              {choices.map((warehouse) => (
                <option key={warehouse.id} value={warehouse.id.toLowerCase()}>
                  {warehouse.name}
                </option>
              ))}
            </select>
          ) : (
            <p id={`${id}-warehouse`} role="status" className="text-sm text-ink-muted">
              {t('loadingWarehouses')}
            </p>
          )}
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-product`} className="text-sm font-medium">
            {t('product')}
          </label>
          <select
            id={`${id}-product`}
            className={selectClass}
            value={productId}
            disabled={pending}
            aria-busy={products.isPending || undefined}
            onChange={(event) => choose('product', event.target.value)}
          >
            <option value="">{t(products.isPending ? 'loadingProducts' : 'chooseProduct')}</option>
            {productOptions.map((option) => (
              <option key={option.id} value={option.id} disabled={option.disabled}>
                {option.label}
              </option>
            ))}
          </select>
          {products.isError ? (
            <p className="text-sm text-danger">
              {t('productsError')}{' '}
              <Button variant="ghost" size="sm" onClick={() => void products.refetch()}>
                {t('retry')}
              </Button>
            </p>
          ) : null}
        </div>
        {switching ? (
          <div className="flex flex-col gap-2 rounded-control border border-warning bg-warning-soft p-3 text-sm">
            <p>{t('discardPrompt')}</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => setSwitching(null)}>
                {t('keep')}
              </Button>
              <Button onClick={() => apply(switching.field, switching.value)}>
                {t('discard')}
              </Button>
            </div>
          </div>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-quantity`} className="text-sm font-medium">
            {t('quantity')}
          </label>
          <Input
            ref={quantityRef}
            id={`${id}-quantity`}
            type="text"
            inputMode="decimal"
            value={quantity}
            disabled={pending || archived}
            aria-invalid={fieldError || undefined}
            aria-describedby={
              fieldError ? `${id}-quantity-error ${id}-quantity-hint` : `${id}-quantity-hint`
            }
            onChange={(event) => {
              setFieldError(false);
              setQuantity(event.target.value);
            }}
          />
          {fieldError ? (
            <p id={`${id}-quantity-error`} role="alert" className="text-sm text-danger">
              {t('quantityInvalid')}
            </p>
          ) : null}
          <p id={`${id}-quantity-hint`} className="text-xs text-ink-muted">
            {t(archived ? 'archivedHint' : 'quantityHint')}
          </p>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            aria-disabled={pending}
            onClick={() => {
              if (!pending) onClose();
            }}
          >
            {t('cancel')}
          </Button>
          {existing ? (
            <Button variant="outline" aria-disabled={pending} onClick={() => send(null)}>
              {t('remove')}
            </Button>
          ) : null}
          <Button
            type="submit"
            aria-disabled={pending || archived}
            aria-busy={pending || undefined}
          >
            {t('save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
