'use client';

import { PRODUCT_UNITS_MAX } from '@spamkt/shared';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { EntityImageField, imageLabels } from '@/components/ui/entity-image-field';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { inventoryErrorKey, useInventoryErrorText } from '@/lib/inventory/errors';
import {
  conversionHint,
  toCreateBody,
  toUpdateBody,
  validateProductForm,
  type ProductForm,
  type ProductFormErrors,
  type ProductFormField,
} from '@/lib/inventory/product-form';
import {
  useCreateProduct,
  useProductReload,
  useRemoveProductImage,
  useUpdateProduct,
  useUploadProductImage,
  type Product,
} from '@/lib/inventory/products';

function initialForm(product: Product | null): ProductForm {
  return product
    ? {
        code: product.code,
        name: product.name,
        category: product.category ?? '',
        kind: product.kind,
        baseUnit: product.baseUnit,
        salePrice: product.salePriceVnd == null ? '' : String(product.salePriceVnd),
        units: product.units.map(({ name, factor }) => ({ name, factor })),
      }
    : {
        code: '',
        name: '',
        category: '',
        kind: 'consumable',
        baseUnit: '',
        salePrice: '',
        units: [],
      };
}

export function ProductFormDialog({
  open,
  product,
  categories,
  onOpenChange,
}: Readonly<{
  open: boolean;
  product: Product | null;
  categories: string[];
  onOpenChange: (open: boolean) => void;
}>) {
  const t = useTranslations('inventory.products');
  const imageT = useTranslations('inventory.products.image');
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const [snapshot, setSnapshot] = useState(product);
  const [form, setForm] = useState(() => initialForm(product));
  const [errors, setErrors] = useState<ProductFormErrors>({});
  const [serverError, setServerError] = useState<unknown>(null);
  const [baseUnitLocked, setBaseUnitLocked] = useState(false);
  const create = useCreateProduct();
  const update = useUpdateProduct();
  const uploadImage = useUploadProductImage();
  const removeImage = useRemoveProductImage();
  const reload = useProductReload(product?.id ?? '');
  const pending =
    create.isPending ||
    update.isPending ||
    uploadImage.isPending ||
    removeImage.isPending ||
    reload.isFetching;
  const errorKey = serverError ? inventoryErrorKey(serverError) : null;

  useEffect(() => {
    if (!serverError && Object.keys(errors).length === 0) return;
    const first = formRef.current?.querySelector<HTMLElement>(
      'input[aria-invalid="true"]:not(:disabled), select[aria-invalid="true"]:not(:disabled)',
    );
    (
      first ??
      formRef.current?.querySelector<HTMLElement>('fieldset[aria-invalid="true"]') ??
      alertRef.current
    )?.focus();
  }, [errors, serverError]);

  const fieldError = (field: ProductFormField) => {
    if (field === 'code' && errorKey === 'productCodeTaken') return errorText(serverError);
    if (field === 'units' && errorKey === 'unitNameDuplicate') return errorText(serverError);
    const key = errors[field];
    return key ? t(`validation.${key}`) : undefined;
  };
  const change = <K extends keyof ProductForm>(field: K, value: ProductForm[K]) => {
    setForm((current) => ({ ...current, [field]: value }));
    if (errorKey !== 'versionConflict') setServerError(null);
    setErrors((current) => (Object.keys(current).length ? {} : current));
  };
  const renderError = (field: ProductFormField) =>
    fieldError(field) ? (
      <p id={`${id}-${field}-error`} role="alert" className="text-sm text-danger">
        {fieldError(field)}
      </p>
    ) : null;
  const textField = (field: 'code' | 'name' | 'category' | 'baseUnit', maxLength: number) => (
    <div key={field} className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={`${id}-${field}`} className="text-sm font-medium">
        {t(`form.${field}`)}
      </label>
      <Input
        id={`${id}-${field}`}
        name={field}
        value={form[field]}
        maxLength={maxLength}
        required={field !== 'category'}
        disabled={
          pending || (field === 'code' && !!product) || (field === 'baseUnit' && baseUnitLocked)
        }
        list={field === 'category' ? `${id}-categories` : undefined}
        aria-invalid={!!fieldError(field)}
        aria-describedby={
          fieldError(field)
            ? `${id}-${field}-error`
            : field === 'baseUnit' && baseUnitLocked
              ? `${id}-base-locked`
              : undefined
        }
        onChange={(event) => change(field, event.target.value)}
      />
      {renderError(field)}
      {field === 'baseUnit' && baseUnitLocked ? (
        <p id={`${id}-base-locked`} className="text-sm text-ink-muted">
          {t('form.baseUnitLockedHint')}
        </p>
      ) : null}
    </div>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
      title={t(product ? 'form.editTitle' : 'form.createTitle')}
      description={t('form.description')}
      className="max-w-2xl max-h-[90dvh] overflow-y-auto"
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" aria-disabled={pending} onClick={() => onOpenChange(false)}>
            {t('actions.cancel')}
          </Button>
          <Button
            type="submit"
            form={`${id}-form`}
            aria-disabled={pending || errorKey === 'versionConflict'}
          >
            {t(pending ? 'actions.saving' : 'actions.save')}
          </Button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        ref={formRef}
        noValidate
        className="flex flex-col gap-5"
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending || errorKey === 'versionConflict') return;
          const nextErrors = validateProductForm(form);
          setErrors(nextErrors);
          setServerError(null);
          if (Object.keys(nextErrors).length) return;
          try {
            if (snapshot)
              await update.mutateAsync({
                id: snapshot.id,
                body: toUpdateBody(form, snapshot.version),
              });
            else await create.mutateAsync(toCreateBody(form));
            toast({ title: t(snapshot ? 'success.updated' : 'success.created') });
            onOpenChange(false);
          } catch (error) {
            setServerError(error);
            if (inventoryErrorKey(error) === 'baseUnitLocked' && snapshot) {
              setBaseUnitLocked(true);
              setForm((current) => ({ ...current, baseUnit: snapshot.baseUnit }));
            }
          }
        }}
      >
        {serverError && errorKey !== 'productCodeTaken' && errorKey !== 'unitNameDuplicate' ? (
          <div
            ref={alertRef}
            role="alert"
            tabIndex={-1}
            className="rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
          >
            <p>{errorText(serverError)}</p>
            {errorKey === 'versionConflict' ? (
              <Button
                variant="outline"
                className="mt-2"
                aria-disabled={pending}
                onClick={async () => {
                  const result = await reload.refetch();
                  if (result.isError) setServerError(result.error);
                  else if (result.data) {
                    setSnapshot(result.data);
                    setForm(initialForm(result.data));
                    setErrors({});
                    setServerError(null);
                    formRef.current
                      ?.querySelector<HTMLInputElement>('input:not(:disabled)')
                      ?.focus();
                  }
                }}
              >
                {t('actions.reload')}
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {textField('code', 40)}
          {textField('name', 200)}
          {textField('category', 60)}
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-kind`} className="text-sm font-medium">
              {t('form.kind')}
            </label>
            <select
              id={`${id}-kind`}
              value={form.kind}
              disabled={!!product || pending}
              className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand pointer-fine:text-sm"
              onChange={(event) => {
                const value = event.target.value;
                if (value === 'retail' || value === 'consumable') change('kind', value);
              }}
            >
              <option value="consumable">{t('kind.consumable')}</option>
              <option value="retail">{t('kind.retail')}</option>
            </select>
            {product ? <p className="text-xs text-ink-muted">{t('form.immutableHint')}</p> : null}
          </div>
          {textField('baseUnit', 20)}
          {form.kind === 'retail' ? (
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${id}-salePrice`} className="text-sm font-medium">
                {t('form.salePrice')}
              </label>
              <Input
                id={`${id}-salePrice`}
                name="salePrice"
                inputMode="numeric"
                maxLength={10}
                value={form.salePrice}
                disabled={pending}
                aria-invalid={!!fieldError('salePrice')}
                aria-describedby={
                  fieldError('salePrice')
                    ? `${id}-salePrice-error ${id}-salePrice-hint`
                    : `${id}-salePrice-hint`
                }
                onChange={(event) => change('salePrice', event.target.value)}
              />
              {renderError('salePrice')}
              <p id={`${id}-salePrice-hint`} className="text-xs text-ink-muted">
                {t('form.salePriceHint')}
              </p>
            </div>
          ) : null}
        </div>
        <datalist id={`${id}-categories`}>
          {categories.map((category) => (
            <option key={category} value={category} />
          ))}
        </datalist>
        <fieldset
          tabIndex={-1}
          aria-invalid={!!fieldError('units')}
          aria-describedby={fieldError('units') ? `${id}-units-error` : undefined}
          className="flex min-w-0 flex-col gap-3 border-t border-line pt-4"
        >
          <legend className="px-1 text-sm font-semibold">{t('form.units')}</legend>
          {form.units.map((unit, index) => {
            const nameField = `units.${index}.name` as const;
            const factorField = `units.${index}.factor` as const;
            const hintId = `${id}-unit-${index}-hint`;
            return (
              <div key={index} className="rounded-control border border-line bg-surface p-3">
                <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-[1fr_1fr_auto]">
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <label htmlFor={`${id}-${nameField}`} className="text-sm">
                      {t('form.unitName', { number: index + 1 })}
                    </label>
                    <Input
                      id={`${id}-${nameField}`}
                      value={unit.name}
                      maxLength={20}
                      disabled={pending}
                      aria-invalid={!!fieldError(nameField) || !!fieldError('units')}
                      aria-describedby={
                        fieldError(nameField)
                          ? `${id}-${nameField}-error`
                          : fieldError('units')
                            ? `${id}-units-error`
                            : hintId
                      }
                      onChange={(event) =>
                        change(
                          'units',
                          form.units.map((row, n) =>
                            n === index ? { ...row, name: event.target.value } : row,
                          ),
                        )
                      }
                    />
                    {renderError(nameField)}
                  </div>
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <label htmlFor={`${id}-${factorField}`} className="text-sm">
                      {t('form.factor', { number: index + 1 })}
                    </label>
                    <Input
                      id={`${id}-${factorField}`}
                      inputMode="decimal"
                      value={unit.factor}
                      disabled={pending}
                      aria-invalid={!!fieldError(factorField)}
                      aria-describedby={
                        fieldError(factorField) ? `${id}-${factorField}-error` : hintId
                      }
                      onChange={(event) =>
                        change(
                          'units',
                          form.units.map((row, n) =>
                            n === index ? { ...row, factor: event.target.value } : row,
                          ),
                        )
                      }
                    />
                    {renderError(factorField)}
                  </div>
                  <Button
                    className="sm:mt-6"
                    variant="ghost"
                    aria-disabled={pending}
                    aria-label={t('form.removeUnitNamed', { number: index + 1 })}
                    onClick={() =>
                      change(
                        'units',
                        form.units.filter((_, n) => n !== index),
                      )
                    }
                  >
                    {t('form.removeUnit')}
                  </Button>
                </div>
                <p id={hintId} className="mt-2 break-words text-xs text-ink-muted">
                  {unit.name.trim() && unit.factor.trim() && form.baseUnit.trim()
                    ? conversionHint(unit, form.baseUnit)
                    : t('form.conversionHint')}
                </p>
              </div>
            );
          })}
          {renderError('units')}
          <Button
            variant="outline"
            className="self-start"
            aria-disabled={pending || form.units.length >= PRODUCT_UNITS_MAX}
            onClick={() => change('units', [...form.units, { name: '', factor: '' }])}
          >
            {t('form.addUnit')}
          </Button>
          <p className="text-xs text-ink-muted">
            {t('form.unitsHint', { max: PRODUCT_UNITS_MAX })}
          </p>
        </fieldset>
        {snapshot ? (
          <EntityImageField
            name={snapshot.name}
            imageUrl={snapshot.imageUrl}
            hasImage={snapshot.hasImage}
            disabled={pending}
            labels={imageLabels(imageT)}
            upload={(file) =>
              uploadImage.mutateAsync({
                id: snapshot.id,
                file,
                expectedVersion: snapshot.version,
              })
            }
            remove={() =>
              removeImage.mutateAsync({ id: snapshot.id, expectedVersion: snapshot.version })
            }
            describeError={(error) => ({
              message: errorText(error),
              conflict: inventoryErrorKey(error) === 'versionConflict',
            })}
            onChanged={setSnapshot}
            onError={setServerError}
          />
        ) : (
          <p className="text-sm text-ink-muted">{imageT('saveFirst')}</p>
        )}
      </form>
    </Dialog>
  );
}
