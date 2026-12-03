'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import {
  maskSupplierPhone,
  toSupplierCreateBody,
  toSupplierUpdateBody,
  validateSupplierForm,
  type SupplierForm,
  type SupplierFormErrors,
  type SupplierFormField,
} from '@/lib/inventory/supplier-form';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import { useCreateSupplier, useUpdateSupplier, type Supplier } from '@/lib/inventory/suppliers';

const emptyForm: SupplierForm = {
  name: '',
  contactName: '',
  phoneE164: '',
  email: '',
  note: '',
};

function initialForm(supplier: Supplier | null): SupplierForm {
  return supplier
    ? {
        name: supplier.name,
        contactName: supplier.contactName ?? '',
        phoneE164: supplier.phoneE164 ?? '',
        email: supplier.email ?? '',
        note: supplier.note ?? '',
      }
    : emptyForm;
}

export function SupplierFormDialog({
  open,
  supplier,
  canViewPhone,
  onOpenChange,
}: Readonly<{
  open: boolean;
  supplier: Supplier | null;
  canViewPhone: boolean;
  onOpenChange: (open: boolean) => void;
}>) {
  const t = useTranslations('inventory.suppliers');
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const [form, setForm] = useState(() => initialForm(supplier));
  const [errors, setErrors] = useState<SupplierFormErrors>({});
  const [serverError, setServerError] = useState<unknown>(null);
  const create = useCreateSupplier();
  const update = useUpdateSupplier();
  const pending = create.isPending || update.isPending;

  useEffect(() => {
    if (!serverError && Object.keys(errors).length === 0) return;
    (
      formRef.current?.querySelector<HTMLElement>(
        'input[aria-invalid="true"]:not(:disabled), textarea[aria-invalid="true"]:not(:disabled)',
      ) ?? alertRef.current
    )?.focus();
  }, [errors, serverError]);

  const change = (field: SupplierFormField, value: string) => {
    setForm((current) => ({ ...current, [field]: value }));
    setErrors({});
    setServerError(null);
  };
  const fieldError = (field: SupplierFormField) => {
    const error = errors[field];
    return error ? t(`validation.${error}`) : undefined;
  };
  const renderField = (
    field: SupplierFormField,
    options: { type?: string; maxLength: number; required?: boolean; hint?: string },
  ) => {
    const error = fieldError(field);
    const errorId = `${id}-${field}-error`;
    const hintId = `${id}-${field}-hint`;
    const phoneRedacted =
      field === 'phoneE164' && supplier !== null && !canViewPhone && supplier.phoneE164 !== null;
    const hint = phoneRedacted ? t('form.phoneMaskedHint') : options.hint;
    return (
      <div key={field} className="flex min-w-0 flex-col gap-1.5">
        <label htmlFor={`${id}-${field}`} className="text-sm font-medium">
          {t(`form.${field}`)}
        </label>
        <Input
          id={`${id}-${field}`}
          type={options.type ?? 'text'}
          name={field}
          value={phoneRedacted ? maskSupplierPhone(form.phoneE164) : form[field]}
          maxLength={options.maxLength}
          required={options.required}
          disabled={pending || phoneRedacted}
          aria-invalid={!!error}
          aria-describedby={error ? errorId : hint ? hintId : undefined}
          onChange={(event) => change(field, event.target.value)}
        />
        {hint ? (
          <p id={hintId} className="text-xs text-ink-muted">
            {hint}
          </p>
        ) : null}
        {error ? (
          <p id={errorId} role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
      </div>
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
      title={t(supplier ? 'form.editTitle' : 'form.createTitle')}
      description={t('form.description')}
      dismissOnBackdrop={false}
      className="max-h-[90dvh] overflow-y-auto"
      footer={
        <>
          <Button variant="outline" aria-disabled={pending} onClick={() => onOpenChange(false)}>
            {t('actions.cancel')}
          </Button>
          <Button type="submit" form={`${id}-form`} aria-disabled={pending}>
            {t(pending ? 'actions.saving' : 'actions.save')}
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
          if (pending) return;
          const nextErrors = validateSupplierForm(form);
          setErrors(nextErrors);
          setServerError(null);
          if (Object.keys(nextErrors).length > 0) return;
          try {
            if (supplier) {
              await update.mutateAsync({
                id: supplier.id,
                body: toSupplierUpdateBody(form, supplier.version),
              });
            } else {
              await create.mutateAsync(toSupplierCreateBody(form));
            }
            toast({ title: t(supplier ? 'success.updated' : 'success.created') });
            onOpenChange(false);
          } catch (error) {
            setServerError(error);
          }
        }}
      >
        {serverError ? (
          <p
            ref={alertRef}
            role="alert"
            tabIndex={-1}
            className="rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
          >
            {errorText(serverError)}
          </p>
        ) : null}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {renderField('name', { maxLength: 200, required: true })}
          {renderField('contactName', { maxLength: 100 })}
          {renderField('phoneE164', { type: 'tel', maxLength: 16, hint: t('form.phoneHint') })}
          {renderField('email', { type: 'email', maxLength: 200 })}
          <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
            <label htmlFor={`${id}-note`} className="text-sm font-medium">
              {t('form.note')}
            </label>
            <textarea
              id={`${id}-note`}
              name="note"
              rows={3}
              maxLength={1000}
              value={form.note}
              disabled={pending}
              aria-invalid={!!fieldError('note')}
              aria-describedby={fieldError('note') ? `${id}-note-error` : undefined}
              className="min-h-24 rounded-control border border-line bg-surface-raised px-3 py-2 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand pointer-fine:text-sm"
              onChange={(event) => change('note', event.target.value)}
            />
            {fieldError('note') ? (
              <p id={`${id}-note-error`} role="alert" className="text-sm text-danger">
                {fieldError('note')}
              </p>
            ) : null}
          </div>
        </div>
      </form>
    </Dialog>
  );
}
