'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { warehouseCreateSchema, warehouseUpdateSchema } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import type { Me } from '@/lib/auth/use-me';
import { inventoryErrorKey, useInventoryErrorText } from '@/lib/inventory/errors';
import { useCreateWarehouse, useUpdateWarehouse, type Warehouse } from '@/lib/inventory/warehouses';

const CENTRAL_OPTION = '__central__';

export function WarehouseFormDialog({
  open,
  warehouse,
  branches,
  canManageAll,
  onOpenChange,
}: Readonly<{
  open: boolean;
  warehouse: Warehouse | null;
  branches: Me['branches'];
  canManageAll: boolean;
  onOpenChange: (open: boolean) => void;
}>) {
  const t = useTranslations('inventory.warehouses');
  const errorText = useInventoryErrorText();
  const { toast } = useToast();
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const [name, setName] = useState(warehouse?.name ?? '');
  const [branchValue, setBranchValue] = useState(() =>
    warehouse ? (warehouse.branchId ?? CENTRAL_OPTION) : '',
  );
  const [nameError, setNameError] = useState<string | null>(null);
  const [branchError, setBranchError] = useState(false);
  const [serverError, setServerError] = useState<unknown>(null);
  const create = useCreateWarehouse();
  const update = useUpdateWarehouse();
  const pending = create.isPending || update.isPending;
  const serverKey = serverError ? inventoryErrorKey(serverError) : null;
  const takenError = serverKey === 'warehouseNameTaken';

  useEffect(() => {
    if (!nameError && !branchError && !serverError) return;
    (
      formRef.current?.querySelector<HTMLElement>(
        'input[aria-invalid="true"]:not(:disabled), select[aria-invalid="true"]:not(:disabled)',
      ) ?? alertRef.current
    )?.focus();
  }, [branchError, nameError, serverError]);

  const validate = () => {
    const trimmedName = name.trim();
    const result = warehouse
      ? warehouseUpdateSchema.safeParse({ expectedVersion: warehouse.version, name: trimmedName })
      : warehouseCreateSchema.safeParse({
          branchId: branchValue === CENTRAL_OPTION ? null : branchValue,
          name: trimmedName,
        });
    const nameValid =
      result.success || !result.error.issues.some((issue) => issue.path[0] === 'name');
    setNameError(nameValid ? null : t('validation.name'));
    setBranchError(!warehouse && branchValue === '');
    return result.success && (warehouse !== null || branchValue !== '');
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
      title={t(warehouse ? 'form.editTitle' : 'form.createTitle')}
      description={t('form.description')}
      dismissOnBackdrop={false}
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
          if (pending || !validate()) return;
          setServerError(null);
          try {
            if (warehouse) {
              await update.mutateAsync({
                id: warehouse.id,
                body: { expectedVersion: warehouse.version, name: name.trim() },
              });
              toast({ title: t('success.updated') });
            } else {
              await create.mutateAsync({
                branchId: branchValue === CENTRAL_OPTION ? null : branchValue,
                name: name.trim(),
              });
              toast({ title: t('success.created') });
            }
            onOpenChange(false);
          } catch (error) {
            setServerError(error);
          }
        }}
      >
        {serverError && !takenError ? (
          <p
            ref={alertRef}
            role="alert"
            tabIndex={-1}
            className="rounded-control border border-danger bg-danger-soft p-3 text-sm text-danger"
          >
            {errorText(serverError)}
          </p>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-name`} className="text-sm font-medium">
            {t('form.name')}
          </label>
          <Input
            id={`${id}-name`}
            value={name}
            maxLength={100}
            required
            disabled={pending}
            aria-invalid={!!nameError || takenError}
            aria-describedby={nameError || takenError ? `${id}-name-error` : undefined}
            onChange={(event) => {
              setName(event.target.value);
              setNameError(null);
              setServerError(null);
            }}
          />
          {nameError || takenError ? (
            <p id={`${id}-name-error`} role="alert" className="text-sm text-danger">
              {takenError ? errorText(serverError) : nameError}
            </p>
          ) : null}
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-branch`} className="text-sm font-medium">
            {t('form.branch')}
          </label>
          <select
            id={`${id}-branch`}
            value={branchValue}
            disabled={pending || warehouse !== null}
            required={!warehouse}
            aria-invalid={branchError}
            aria-describedby={branchError ? `${id}-branch-error` : undefined}
            className="h-11 rounded-control border border-line bg-surface-raised px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand pointer-fine:text-sm"
            onChange={(event) => {
              setBranchValue(event.target.value);
              setBranchError(false);
              setServerError(null);
            }}
          >
            {!warehouse ? <option value="">{t('form.chooseBranch')}</option> : null}
            {branches.map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.name}
              </option>
            ))}
            {canManageAll ? <option value={CENTRAL_OPTION}>{t('central')}</option> : null}
          </select>
          {branchError ? (
            <p id={`${id}-branch-error`} role="alert" className="text-sm text-danger">
              {t('validation.branch')}
            </p>
          ) : null}
          {warehouse ? (
            <p className="text-xs text-ink-muted">{t('form.branchLockedHint')}</p>
          ) : null}
        </div>
      </form>
    </Dialog>
  );
}
