'use client';

import { NORM_LINES_MAX } from '@spamkt/shared';
import {
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type FormEvent,
  type Ref,
} from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import {
  errorLineNo,
  inventoryErrorKey,
  useInventoryErrorText,
  type InventoryErrorKey,
} from '@/lib/inventory/errors';
import {
  buildNormBody,
  type NormFormResult,
  type NormLineDraft,
  type NormProduct,
} from '@/lib/inventory/norm-form';
import {
  useNormProducts,
  usePutServiceNorms,
  useServiceNorms,
  type CurrentContextGuard,
  type InventoryService,
  type NormSet,
  type Product,
} from '@/lib/inventory/norms';

type LineError = Extract<NormFormResult, { ok: false }>['lineErrors'][string];
type FormError = Extract<NormFormResult, { ok: false }>['formError'];

export interface NormFormCloseHandle {
  requestClose: (nextService: InventoryService) => void;
}

export interface NormFormDialogProps {
  open: boolean;
  service: InventoryService;
  initialNorms: NormSet;
  guard: CurrentContextGuard;
  onOpenChange: (open: boolean) => void;
  onSaved: (saved: NormSet) => void;
  onAccessError: (error: unknown) => void;
  /** A fresh server-side `Me` manage-all check; the parent owns its authorization contract. */
  authorizeWrite: () => Promise<boolean>;
  closeRequestRef?: Ref<NormFormCloseHandle>;
  onServiceChange?: (nextService: InventoryService) => void;
}

function rowsFromSnapshot(snapshot: NormSet): NormLineDraft[] {
  return snapshot.lines.map((line, index) => ({
    key: `saved-${index}`,
    product: {
      id: line.productId,
      code: line.productCode,
      name: line.productName,
      kind: 'consumable',
      status: line.productStatus,
      baseUnit: line.baseUnit,
    },
    quantity: line.quantity.replace('.', ','),
  }));
}

function productForDraft(product: Product): NormProduct {
  return {
    id: product.id,
    code: product.code,
    name: product.name,
    kind: product.kind,
    status: product.status,
    baseUnit: product.baseUnit,
  };
}

let nextDraftKey = 0;

export function NormFormDialog({
  open,
  service,
  initialNorms,
  guard,
  onOpenChange,
  onSaved,
  onAccessError,
  authorizeWrite,
  closeRequestRef,
  onServiceChange,
}: Readonly<NormFormDialogProps>) {
  const t = useTranslations('inventory.norms.editor');
  const productsT = useTranslations('inventory.products');
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const id = useId();
  // The dialog represents the context and editing snapshot selected by its parent at mount.
  const originGuard = useRef(guard).current;
  const normsQuery = useServiceNorms(originGuard);
  const [search, setSearch] = useState('');
  const productsQuery = useNormProducts(originGuard, search);
  const putNorms = usePutServiceNorms(originGuard);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const submitLock = useRef(false);
  const closingFromProp = useRef(false);
  const pendingService = useRef<InventoryService | null>(null);
  const [mountedSnapshot] = useState(() => ({
    rows: rowsFromSnapshot(initialNorms),
    version: initialNorms.version,
  }));
  const baseline = useRef(mountedSnapshot);
  const [rows, setRows] = useState<NormLineDraft[]>(mountedSnapshot.rows);
  const [expectedVersion, setExpectedVersion] = useState(mountedSnapshot.version);
  const [lineErrors, setLineErrors] = useState<Record<string, LineError>>({});
  const [formError, setFormError] = useState<FormError | null>(null);
  const [serverError, setServerError] = useState<unknown>(null);
  const [pending, setPending] = useState(false);
  const [activeRowKey, setActiveRowKey] = useState<string | null>(null);
  const [discardPrompt, setDiscardPrompt] = useState(false);
  const [clearPrompt, setClearPrompt] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [currentSnapshot, setCurrentSnapshot] = useState<NormSet | null>(null);
  const [replacePrompt, setReplacePrompt] = useState(false);
  const [compareError, setCompareError] = useState<unknown>(null);

  const errorKey: InventoryErrorKey | null = serverError ? inventoryErrorKey(serverError) : null;
  const conflict = errorKey === 'versionConflict';
  const dirty =
    expectedVersion !== baseline.current.version ||
    JSON.stringify(rows) !== JSON.stringify(baseline.current.rows);
  const products = (productsQuery.data?.pages.flatMap((page) => page.items) ?? [])
    .filter((product) => product.kind === 'consumable' && product.status === 'active')
    .map(productForDraft)
    .filter((product, index, all) => all.findIndex((item) => item.id === product.id) === index);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) {
      closingFromProp.current = true;
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    if (Object.keys(lineErrors).length === 0 && !formError && !serverError) return;
    const first = formRef.current?.querySelector<HTMLElement>(
      '[aria-invalid="true"]:not(:disabled)',
    );
    (first ?? alertRef.current)?.focus();
  }, [lineErrors, formError, serverError]);

  const finishClose = () => {
    if (submitLock.current || !originGuard.isCurrent()) return;
    originGuard.runIfCurrent(() => {
      const nextService = pendingService.current;
      pendingService.current = null;
      if (nextService) onServiceChange?.(nextService);
      onOpenChange(false);
    });
  };

  const requestClose = () => {
    if (submitLock.current || !originGuard.isCurrent()) return;
    if (dirty) {
      setDiscardPrompt(true);
      return;
    }
    finishClose();
  };

  useImperativeHandle(closeRequestRef, () => ({
    requestClose: (nextService: InventoryService) => {
      if (submitLock.current || !originGuard.isCurrent()) return;
      pendingService.current = nextService;
      requestClose();
    },
  }));

  const handleNativeClose = () => {
    if (closingFromProp.current) {
      closingFromProp.current = false;
      return;
    }
    requestClose();
  };

  const changeRows = (nextRows: NormLineDraft[]) => {
    setRows(nextRows);
    setLineErrors({});
    setFormError(null);
    setClearPrompt(false);
    if (!conflict) setServerError(null);
  };

  const addRow = () => {
    if (pending || rows.length >= NORM_LINES_MAX) return;
    const row = { key: `draft-${++nextDraftKey}`, product: null, quantity: '' };
    changeRows([...rows, row]);
    setActiveRowKey(row.key);
    setSearch('');
  };

  const removeRow = (key: string) => {
    if (pending) return;
    changeRows(rows.filter((row) => row.key !== key));
    if (activeRowKey === key) setActiveRowKey(null);
  };

  const selectProduct = (rowKey: string, product: NormProduct) => {
    if (pending) return;
    changeRows(rows.map((row) => (row.key === rowKey ? { ...row, product } : row)));
    setActiveRowKey(null);
    setSearch('');
  };

  const setQuantity = (rowKey: string, quantity: string) => {
    changeRows(rows.map((row) => (row.key === rowKey ? { ...row, quantity } : row)));
  };

  const showLineErrors = (next: Record<string, LineError>) => {
    setLineErrors(next);
    setFormError(null);
  };

  const submit = async (confirmClear = false) => {
    if (submitLock.current || !originGuard.isCurrent() || conflict) return;
    const validation = buildNormBody({
      expectedVersion,
      lines: rows,
      confirmClear,
    });
    if (!validation.ok) {
      showLineErrors(validation.lineErrors);
      setFormError(validation.formError ?? null);
      if (validation.formError === 'clearConfirmation') setClearPrompt(true);
      return;
    }

    submitLock.current = true;
    setPending(true);
    setServerError(null);
    try {
      const allowed = await authorizeWrite();
      if (!originGuard.isCurrent()) return;
      if (!allowed) {
        originGuard.runIfCurrent(() => onOpenChange(false));
        return;
      }
      const saved = await putNorms.mutateAsync(validation.body);
      if (!originGuard.isCurrent()) return;
      originGuard.runIfCurrent(() => {
        toast({ title: t('saved') });
        onSaved(saved);
        onOpenChange(false);
      });
    } catch (error) {
      if (!originGuard.isCurrent()) return;
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
        originGuard.runIfCurrent(() => onAccessError(error));
        return;
      }
      const mappedKey = inventoryErrorKey(error);
      const lineNo = errorLineNo(error);
      if (lineNo && lineNo > 0 && lineNo <= rows.length) {
        const row = rows[lineNo - 1]!;
        if (mappedKey === 'normInvalid') setLineErrors({ [row.key]: 'quantity' });
        else if (mappedKey === 'productArchived') setLineErrors({ [row.key]: 'productArchived' });
      }
      setServerError(error);
    } finally {
      submitLock.current = false;
      if (originGuard.isCurrent()) setPending(false);
    }
  };

  const loadMoreProducts = async () => {
    if (!productsQuery.hasNextPage || productsQuery.isFetchingNextPage) return;
    try {
      await productsQuery.fetchNextPage();
      if (!originGuard.isCurrent()) return;
    } catch (error) {
      if (!originGuard.isCurrent()) return;
      setCompareError(error);
    }
  };

  const retryProducts = async () => {
    try {
      await productsQuery.refetch();
      if (!originGuard.isCurrent()) return;
    } catch (error) {
      if (!originGuard.isCurrent()) return;
      setCompareError(error);
    }
  };

  const reloadForCompare = async () => {
    if (comparing || pending) return;
    setComparing(true);
    setCompareError(null);
    try {
      const result = await normsQuery.refetch();
      if (!originGuard.isCurrent()) return;
      if (result.isSuccess && result.data) setCurrentSnapshot(result.data);
      else if (result.error) setCompareError(result.error);
    } catch (error) {
      if (!originGuard.isCurrent()) return;
      setCompareError(error);
    } finally {
      if (originGuard.isCurrent()) setComparing(false);
    }
  };

  const replaceWithCurrent = () => {
    if (!originGuard.isCurrent() || !currentSnapshot || pending) return;
    const nextRows = rowsFromSnapshot(currentSnapshot);
    baseline.current = { rows: nextRows, version: currentSnapshot.version };
    setRows(nextRows);
    setExpectedVersion(currentSnapshot.version);
    setLineErrors({});
    setFormError(null);
    setServerError(null);
    setCurrentSnapshot(null);
    setReplacePrompt(false);
    setDiscardPrompt(false);
  };

  const renderLineError = (row: NormLineDraft, error: LineError | undefined) =>
    error ? (
      <p id={`${id}-${row.key}-error`} role="alert" className="text-sm text-danger">
        {t(`lineErrors.${error}`)}
      </p>
    ) : null;

  const serverText = serverError ? errorText(serverError) : null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      onCancel={(event) => {
        event.preventDefault();
        requestClose();
      }}
      onClose={handleNativeClose}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-3xl overflow-y-auto rounded-dialog border border-line bg-surface-raised p-0 text-ink shadow-dialog backdrop:bg-overlay phone:mb-0 phone:mt-auto phone:w-full phone:max-w-none phone:rounded-b-none"
    >
      <div className="flex flex-col gap-5 p-5">
        <header className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-semibold tracking-[0.14em] text-brand uppercase">
              {t('eyebrow')}
            </p>
            <h2 id={`${id}-title`} className="mt-1 text-xl leading-tight font-semibold">
              {t('title')}
            </h2>
            <p id={`${id}-description`} className="mt-1 text-sm text-ink-muted">
              {t('description', { name: service.name })}
            </p>
            {service.status === 'archived' ? (
              <p className="mt-2 inline-flex rounded-control bg-warning-soft px-2 py-1 text-xs font-medium text-warning">
                {productsT('status.archived')}
              </p>
            ) : null}
          </div>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('close')}
            disabled={pending}
            onClick={requestClose}
          >
            <span aria-hidden="true">×</span>
          </Button>
        </header>

        <form
          ref={formRef}
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            void submit();
          }}
        >
          {serverError ? (
            <div
              ref={alertRef}
              role="alert"
              tabIndex={-1}
              className="rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
            >
              <p>{serverText}</p>
              {conflict ? (
                <div className="mt-3 flex flex-col items-start gap-2">
                  <p>{t('conflictHint')}</p>
                  <Button
                    variant="outline"
                    disabled={pending || comparing}
                    onClick={() => void reloadForCompare()}
                  >
                    {comparing ? t('comparing') : t('compareCurrent')}
                  </Button>
                  {compareError ? <p className="text-danger">{errorText(compareError)}</p> : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {formError && !(formError === 'clearConfirmation' && clearPrompt) ? (
            <div
              role="alert"
              tabIndex={-1}
              className="rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
            >
              {formError === 'clearConfirmation'
                ? t('clearPrompt')
                : formError === 'tooManyLines'
                  ? t('tooManyLines')
                  : t('invalidVersion')}
            </div>
          ) : null}

          {discardPrompt ? (
            <div
              role="alert"
              tabIndex={-1}
              className="rounded-control border border-line bg-surface p-3 text-sm"
            >
              <p>{t('discardPrompt')}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button
                  autoFocus
                  onClick={() => {
                    pendingService.current = null;
                    setDiscardPrompt(false);
                  }}
                >
                  {t('keepEditing')}
                </Button>
                <Button variant="outline" onClick={finishClose}>
                  {t('discardChanges')}
                </Button>
              </div>
            </div>
          ) : null}

          {clearPrompt ? (
            <div
              ref={alertRef}
              role="alert"
              tabIndex={-1}
              className="rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
            >
              <p>{t('clearPrompt')}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button variant="outline" onClick={() => setClearPrompt(false)}>
                  {t('keepRecipe')}
                </Button>
                <Button disabled={pending} onClick={() => void submit(true)}>
                  {t('confirmClear')}
                </Button>
              </div>
            </div>
          ) : null}

          {currentSnapshot ? (
            <section
              aria-label={t('comparison')}
              className="rounded-card border border-line bg-surface p-4"
            >
              <h3 className="font-semibold">{t('comparison')}</h3>
              <p className="mt-1 text-sm text-ink-muted">
                {t('version', { version: currentSnapshot.version })}
              </p>
              {currentSnapshot.lines.length ? (
                <ul className="mt-2 flex flex-col gap-1 text-sm">
                  {currentSnapshot.lines.map((line) => (
                    <li key={line.productId}>
                      {line.productName} · {line.quantity} {line.baseUnit}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-sm text-ink-muted">{t('emptyCurrent')}</p>
              )}
              {replacePrompt ? (
                <div
                  role="alert"
                  tabIndex={-1}
                  className="mt-3 rounded-control border border-warning bg-warning-soft p-3 text-sm text-warning"
                >
                  <p>{t('replacePrompt')}</p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button autoFocus onClick={() => setReplacePrompt(false)}>
                      {t('keepDraft')}
                    </Button>
                    <Button variant="outline" onClick={replaceWithCurrent}>
                      {t('confirmReplace')}
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  variant="outline"
                  className="mt-3"
                  disabled={pending}
                  onClick={() => setReplacePrompt(true)}
                >
                  {t('replaceCurrent')}
                </Button>
              )}
            </section>
          ) : null}

          <div className="flex flex-col gap-3">
            {rows.map((row, index) => {
              const rowError = lineErrors[row.key];
              const selectorId = `${id}-${row.key}-product`;
              const quantityId = `${id}-${row.key}-quantity`;
              const searchId = `${id}-${row.key}-search`;
              const choicesId = `${id}-${row.key}-choices`;
              return (
                <fieldset
                  key={row.key}
                  className="min-w-0 rounded-card border border-line bg-surface p-3"
                >
                  <legend className="px-1 text-sm font-semibold">
                    {t('rowTitle', { number: index + 1 })}
                  </legend>
                  <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-[minmax(0,1fr)_12rem_auto]">
                    <div className="relative flex min-w-0 flex-col gap-1.5">
                      <label htmlFor={selectorId} className="text-sm font-medium">
                        {t('product')}
                      </label>
                      <Button
                        id={selectorId}
                        variant="outline"
                        className="w-full justify-between text-left whitespace-normal"
                        aria-label={
                          row.product
                            ? t('selectedProduct', {
                                number: index + 1,
                                name: row.product.name,
                              })
                            : t('selectProductForRow', { number: index + 1 })
                        }
                        aria-haspopup="listbox"
                        aria-expanded={activeRowKey === row.key}
                        aria-controls={choicesId}
                        aria-invalid={rowError === 'product' || rowError === 'productArchived'}
                        aria-describedby={rowError ? `${id}-${row.key}-error` : undefined}
                        disabled={pending}
                        onClick={() => {
                          setActiveRowKey(activeRowKey === row.key ? null : row.key);
                          setSearch('');
                        }}
                      >
                        <span className="min-w-0 truncate">
                          {row.product
                            ? `${row.product.name} · ${row.product.baseUnit}`
                            : t('chooseProduct')}
                        </span>
                        <span aria-hidden="true">⌄</span>
                      </Button>
                      {row.product?.status === 'archived' ? (
                        <p className="text-sm text-warning">{t('archivedWarning')}</p>
                      ) : null}
                      {activeRowKey === row.key ? (
                        <div className="z-10 flex min-w-0 flex-col gap-2 rounded-control border border-line bg-surface-raised p-3 shadow-dialog sm:absolute sm:top-full sm:right-0 sm:left-0">
                          <label htmlFor={searchId} className="text-sm font-medium">
                            {t('productSearch')}
                          </label>
                          <Input
                            id={searchId}
                            type="search"
                            role="searchbox"
                            aria-controls={choicesId}
                            aria-expanded={activeRowKey === row.key}
                            value={search}
                            disabled={pending}
                            onChange={(event) => setSearch(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'ArrowDown') {
                                event.preventDefault();
                                document
                                  .getElementById(choicesId)
                                  ?.querySelector<HTMLElement>('[role="option"]')
                                  ?.focus();
                              }
                              if (event.key === 'Escape') {
                                event.preventDefault();
                                setActiveRowKey(null);
                                document.getElementById(selectorId)?.focus();
                              }
                            }}
                          />
                          {productsQuery.isPending ? (
                            <p role="status" className="text-sm text-ink-muted">
                              {t('loadingProducts')}
                            </p>
                          ) : null}
                          {productsQuery.isError ? (
                            <div role="alert" className="flex flex-col items-start gap-2 text-sm">
                              <p>{t('productsError')}</p>
                              <Button variant="outline" onClick={() => void retryProducts()}>
                                {t('retry')}
                              </Button>
                            </div>
                          ) : null}
                          {productsQuery.isSuccess && products.length === 0 ? (
                            <p className="text-sm text-ink-muted">{t('noProducts')}</p>
                          ) : null}
                          {products.length ? (
                            <ul
                              id={choicesId}
                              role="listbox"
                              aria-label={t('productChoices')}
                              className="flex max-h-52 flex-col gap-1 overflow-y-auto"
                            >
                              {products.map((product) => (
                                <li key={product.id}>
                                  <Button
                                    role="option"
                                    aria-selected={row.product?.id === product.id}
                                    variant="ghost"
                                    className="h-auto min-h-11 w-full justify-start whitespace-normal px-2 py-2 text-left"
                                    disabled={pending}
                                    onClick={() => selectProduct(row.key, product)}
                                    onKeyDown={(event) => {
                                      const current = event.currentTarget.closest('li');
                                      if (event.key === 'ArrowDown') {
                                        event.preventDefault();
                                        current?.nextElementSibling
                                          ?.querySelector<HTMLElement>('button')
                                          ?.focus();
                                      }
                                      if (event.key === 'ArrowUp') {
                                        event.preventDefault();
                                        current?.previousElementSibling
                                          ?.querySelector<HTMLElement>('button')
                                          ?.focus();
                                      }
                                      if (event.key === 'Escape') {
                                        event.preventDefault();
                                        setActiveRowKey(null);
                                        document.getElementById(selectorId)?.focus();
                                      }
                                    }}
                                  >
                                    <span className="min-w-0">
                                      <span className="block truncate">{product.name}</span>
                                      <span className="block text-xs text-ink-muted">
                                        {product.code} · {product.baseUnit}
                                      </span>
                                    </span>
                                  </Button>
                                </li>
                              ))}
                            </ul>
                          ) : null}
                          {productsQuery.hasNextPage ? (
                            <Button
                              variant="outline"
                              disabled={productsQuery.isFetchingNextPage || pending}
                              onClick={() => void loadMoreProducts()}
                            >
                              {productsQuery.isFetchingNextPage ? t('loadingMore') : t('loadMore')}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                      {renderLineError(row, rowError)}
                    </div>
                    <div className="flex min-w-0 flex-col gap-1.5">
                      <label htmlFor={quantityId} className="text-sm font-medium">
                        {t('quantity', { number: index + 1 })}
                      </label>
                      <Input
                        id={quantityId}
                        inputMode="decimal"
                        value={row.quantity}
                        disabled={pending}
                        aria-invalid={rowError === 'quantity'}
                        aria-describedby={rowError ? `${id}-${row.key}-error` : undefined}
                        onChange={(event) => setQuantity(row.key, event.target.value)}
                      />
                      {row.product ? (
                        <p className="text-xs text-ink-muted">
                          {t('baseUnitHint', { unit: row.product.baseUnit })}
                        </p>
                      ) : null}
                    </div>
                    <Button
                      variant="outline"
                      className="sm:mt-6"
                      aria-label={t('removeRow', { number: index + 1 })}
                      disabled={pending}
                      onClick={() => removeRow(row.key)}
                    >
                      {t('remove')}
                    </Button>
                  </div>
                </fieldset>
              );
            })}
          </div>

          <Button
            variant="outline"
            className="self-start"
            disabled={pending || rows.length >= NORM_LINES_MAX}
            onClick={addRow}
          >
            {t('addRow')}
          </Button>
          <p className="text-xs text-ink-muted">{t('limitHint', { max: NORM_LINES_MAX })}</p>
          {compareError && !serverError ? (
            <p role="alert" className="text-sm text-danger">
              {errorText(compareError)}
            </p>
          ) : null}

          <footer className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
            <Button variant="outline" disabled={pending} onClick={requestClose}>
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              aria-disabled={pending || conflict || clearPrompt}
              disabled={pending || conflict || clearPrompt}
            >
              {pending ? t('saving') : t('save')}
            </Button>
          </footer>
        </form>
      </div>
    </dialog>
  );
}
