'use client';
// S20-01c2; US S19/S20, invariant 8: cancel an order or reverse a payment, always with a reason.
// The submit-once, stay-open-on-error and close guard come from BillingDialog.
import type { UseMutationResult } from '@tanstack/react-query';
import { BILLING_REASON_MAX } from '@spamkt/shared';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { BillingDialog } from '@/components/billing/billing-dialog';
import { Notice } from '@/components/ui/notice';
import { useCancelOrder, useReversePayment } from '@/lib/billing/mutations';

function ReasonDialog<TBody>({
  title,
  warning,
  confirmLabel,
  savedTitle,
  mutation,
  buildBody,
  onClose,
}: Readonly<{
  title: string;
  /** Shown above the reason field. */
  warning?: string;
  confirmLabel: string;
  savedTitle: string;
  mutation: UseMutationResult<unknown, Error, TBody>;
  /** Gets the trimmed, non-empty reason. */
  buildBody: (reason: string) => TBody;
  onClose: () => void;
}>) {
  const t = useTranslations('customers.billing.reason');
  const fieldId = useId();
  const [reason, setReason] = useState('');

  return (
    <BillingDialog
      title={title}
      submitLabel={confirmLabel}
      savedTitle={savedTitle}
      invalidText={t('invalid')}
      disabled={false}
      mutation={mutation}
      onClose={onClose}
      buildBody={() => (reason.trim() ? buildBody(reason.trim()) : null)}
    >
      {warning ? <Notice tone="info">{warning}</Notice> : null}
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={fieldId} className="text-sm font-medium">
          {t('label')}
        </label>
        <textarea
          id={fieldId}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
          maxLength={BILLING_REASON_MAX}
          required
          className="w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm"
        />
      </div>
    </BillingDialog>
  );
}

export function CancelOrderDialog({
  customerId,
  orderId,
  hasPackageLine = false,
  onClose,
}: Readonly<{
  customerId: string;
  orderId: string;
  /** The order sells a package: cancelling the order does not cancel the package. */
  hasPackageLine?: boolean;
  onClose: () => void;
}>) {
  const t = useTranslations('customers.billing.reason');
  return (
    <ReasonDialog
      title={t('cancelTitle')}
      warning={hasPackageLine ? t('cancelPackageWarning') : undefined}
      confirmLabel={t('cancelConfirm')}
      savedTitle={t('cancelSaved')}
      mutation={useCancelOrder(customerId)}
      buildBody={(reason) => ({ orderId, reason })}
      onClose={onClose}
    />
  );
}

export function ReversePaymentDialog({
  customerId,
  paymentId,
  onClose,
}: Readonly<{ customerId: string; paymentId: string; onClose: () => void }>) {
  const t = useTranslations('customers.billing.reason');
  return (
    <ReasonDialog
      title={t('reverseTitle')}
      confirmLabel={t('reverseConfirm')}
      savedTitle={t('reverseSaved')}
      mutation={useReversePayment(customerId)}
      buildBody={(reason) => ({ paymentId, reason })}
      onClose={onClose}
    />
  );
}
