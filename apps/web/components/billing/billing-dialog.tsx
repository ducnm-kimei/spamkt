'use client';
// S20-01c: the chrome the order and payment dialogs share: submit once, keep the dialog open on an
// error, close with a toast on success. Mounted only while open, so its state starts fresh.
import type { UseMutationResult } from '@tanstack/react-query';
import { useId, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { useMe } from '@/lib/auth/use-me';
import { billingErrorKey } from '@/lib/billing/mutations';

const SELECT_CLASS =
  'h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm';

export function SelectField({
  label,
  ...props
}: Readonly<ComponentProps<'select'> & { label: string }>) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <select id={id} className={SELECT_CLASS} {...props} />
    </div>
  );
}

/** The user's branches; the preferred one if listed, else the first. */
export function useBranchChoice(preferred?: string) {
  const branches = useMe().data?.branches ?? [];
  const [chosen, setChosen] = useState(preferred);
  const branch = branches.find((b) => b.id === chosen) ?? branches[0];
  return { branches, branchId: branch?.id, setBranchId: setChosen };
}

export function BranchField({ choice }: Readonly<{ choice: ReturnType<typeof useBranchChoice> }>) {
  const t = useTranslations('customers.billing.form');
  if (!choice.branchId) return <Notice tone="warning">{t('noBranch')}</Notice>;
  return (
    <SelectField
      label={t('branch')}
      value={choice.branchId}
      onChange={(e) => choice.setBranchId(e.target.value)}
    >
      {choice.branches.map((b) => (
        <option key={b.id} value={b.id}>
          {b.name}
        </option>
      ))}
    </SelectField>
  );
}

export function BillingDialog<TBody>({
  title,
  description,
  submitLabel,
  savedTitle,
  invalidText,
  disabled,
  mutation,
  buildBody,
  onClose,
  errorText,
  onSaved,
  children,
}: Readonly<{
  title: string;
  description?: string;
  submitLabel: string;
  savedTitle: string;
  invalidText: string;
  disabled: boolean;
  mutation: UseMutationResult<unknown, Error, TBody>;
  /** Null when the form is not valid: nothing is sent. */
  buildBody: () => TBody | null;
  onClose: () => void;
  /** Overrides the billing error texts (the package dialogs have their own). */
  errorText?: (error: unknown) => string;
  /** Runs after a successful save, once the dialog is closed. */
  onSaved?: (data: unknown) => void;
  children: ReactNode;
}>) {
  const t = useTranslations('customers.billing');
  const common = useTranslations('common');
  const { toast } = useToast();
  const errorId = useId();
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);

  // Closing while the POST is in flight would drop its toast or error and invite a second POST.
  const close = () => {
    if (!sending.current && !mutation.isPending) onClose();
  };

  const submit = () => {
    if (disabled || sending.current) return;
    const body = buildBody();
    if (body === null) {
      setError(invalidText);
      return;
    }
    setError(null);
    sending.current = true;
    mutation.mutate(body, {
      onSuccess: (data) => {
        onClose();
        toast({ title: savedTitle, kind: 'info' });
        onSaved?.(data);
      },
      onError: (e) => setError(errorText ? errorText(e) : t(`errors.${billingErrorKey(e)}`)),
      onSettled: () => {
        sending.current = false;
      },
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      dismissible={!mutation.isPending}
      title={title}
      description={description}
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" aria-disabled={mutation.isPending} onClick={close}>
            {common('cancel')}
          </Button>
          <Button disabled={disabled} aria-disabled={mutation.isPending} onClick={submit}>
            {submitLabel}
          </Button>
        </>
      }
    >
      {children}
      {error ? <FormError id={errorId}>{error}</FormError> : null}
    </Dialog>
  );
}
