'use client';
// S20-01c2; US S19/S20, invariant 8: cancel an order or reverse a payment, always with a reason.
// The submit-once, stay-open-on-error and close guard come from BillingDialog.
import type { UseMutationResult } from '@tanstack/react-query';
import { BILLING_REASON_MAX } from '@spamkt/shared';
import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { BillingDialog } from '@/components/billing/billing-dialog';
import { Notice } from '@/components/ui/notice';
import { formatVnd } from '@/lib/booking/services';
import { useCancelOrder, useReversePayment } from '@/lib/billing/mutations';
import { useOrderReturns } from '@/lib/billing/queries';

function ReasonDialog<TBody>({
  title,
  warning,
  extra,
  confirmLabel,
  savedTitle,
  disabled = false,
  mutation,
  buildBody,
  onClose,
}: Readonly<{
  title: string;
  /** Shown above the reason field. */
  warning?: string;
  /** Additional controls above the reason field. */
  extra?: ReactNode;
  confirmLabel: string;
  savedTitle: string;
  /** Blocks the confirm button; `extra` says why. */
  disabled?: boolean;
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
      disabled={disabled}
      mutation={mutation}
      onClose={onClose}
      buildBody={() => (reason.trim() ? buildBody(reason.trim()) : null)}
    >
      {warning ? <Notice tone="info">{warning}</Notice> : null}
      {extra}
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
  refundableVnd = 0,
  canRefund = false,
  onClose,
}: Readonly<{
  customerId: string;
  orderId: string;
  /** The order sells a package: cancelling the order does not cancel the package. */
  hasPackageLine?: boolean;
  /** Total of unreversed payments linked to this order; 0 hides the refund choice. */
  refundableVnd?: number;
  /** The caller has customer.payment; otherwise cancelling never auto-reverses payments. */
  canRefund?: boolean;
  onClose: () => void;
}>) {
  const t = useTranslations('customers.billing.reason');
  const refundId = useId();
  const canChooseRefund = refundableVnd > 0 && canRefund;
  // Callers pass the full linked total once the ledger is loaded; when shown it defaults to checked.
  const [refund, setRefund] = useState(true);
  // Display only, the server decides: while loading or after a failed read nothing is blocked.
  const returns = useOrderReturns(customerId, orderId, true);
  const blockedBy = returns.isError ? null : (returns.data?.pages[0]?.cancelBlockedBy ?? null);
  const refundChoice = canChooseRefund ? (
    <label
      htmlFor={refundId}
      className="flex min-h-11 items-start gap-3 rounded-control border border-line bg-surface-raised p-3 text-sm"
    >
      <input
        id={refundId}
        type="checkbox"
        checked={refund}
        onChange={(event) => setRefund(event.target.checked)}
        className="mt-0.5 size-4 shrink-0 accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
      />
      <span className="flex min-w-0 flex-col gap-1">
        <span className="font-medium">
          {t('refundLabel', { amount: formatVnd(refundableVnd) })}
        </span>
        <span className="text-ink-muted">{t('refundHint')}</span>
      </span>
    </label>
  ) : refundableVnd > 0 ? (
    <Notice tone="warning">{t('refundNoPermission', { amount: formatVnd(refundableVnd) })}</Notice>
  ) : undefined;
  return (
    <ReasonDialog
      title={t('cancelTitle')}
      warning={hasPackageLine && !blockedBy ? t('cancelPackageWarning') : undefined}
      extra={blockedBy ? <Notice tone="warning">{t(`blocked.${blockedBy}`)}</Notice> : refundChoice}
      disabled={blockedBy !== null}
      confirmLabel={t('cancelConfirm')}
      savedTitle={canChooseRefund && refund ? t('cancelRefundSaved') : t('cancelSaved')}
      mutation={useCancelOrder(customerId)}
      buildBody={(reason) =>
        canChooseRefund && refund ? { orderId, reason, reversePayments: true } : { orderId, reason }
      }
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
