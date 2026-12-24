'use client';
// S20-01c; US S19/S20: record money taken, against one active order or as a general payment.
import { CUSTOMER_PAYMENT_METHODS, MAX_PAYMENT_VND } from '@spamkt/shared';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  BillingDialog,
  BranchField,
  SelectField,
  useBranchChoice,
} from '@/components/billing/billing-dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import {
  grantDay,
  orderNo,
  previewCreditSpend,
  type BillingGrant,
  type CustomerOrder,
  type CustomerPayment,
} from '@/lib/billing/model';
import { parseVnd, useRecordPayment } from '@/lib/billing/mutations';
import { formatVnd } from '@/lib/booking/services';

export function PaymentDialog({
  customerId,
  orders,
  orderId: initialOrderId,
  suggestedVnd,
  correction = false,
  availableCreditVnd,
  cashCreditVnd,
  grants,
  remainingByOrder,
  onClose,
}: Readonly<{
  customerId: string;
  /** Active orders that still have a balance, or only the order being corrected. */
  orders: readonly CustomerOrder[];
  /** Null for a general payment. */
  orderId: string | null;
  suggestedVnd: number;
  /** Records the right payment on a fully paid order: the order is fixed and no balance is used. */
  correction?: boolean;
  /** Cash collected but not yet allocated to active orders. */
  availableCreditVnd: number;
  /** Part of the balance that is leftover cash (the rest is grants). */
  cashCreditVnd: number;
  /** Every grant in the server's spend order; the preview walks them as given. */
  grants: readonly BillingGrant[];
  /** Outstanding balance per order id, computed from the whole payment ledger. */
  remainingByOrder: ReadonlyMap<string, number>;
  onClose: () => void;
}>) {
  const t = useTranslations('customers.billing');
  const amountId = useId();
  const initialOrder = orders.find((order) => order.id === initialOrderId);
  const [orderId, setOrderId] = useState(initialOrder?.id ?? '');
  const [amount, setAmount] = useState(suggestedVnd > 0 ? String(suggestedVnd) : '');
  const [method, setMethod] = useState<CustomerPayment['method']>('cash');
  const [useCredit, setUseCredit] = useState(false);
  const branch = useBranchChoice(initialOrder?.branchId);
  const selectedRemaining = orderId ? (remainingByOrder.get(orderId) ?? 0) : 0;
  // An order selling a voucher takes leftover cash only, never grant balance (V13).
  const isVoucherOrder = (id: string) =>
    orders.some((order) => order.id === id && order.items.some((item) => item.kind === 'voucher'));
  const creditCapFor = (id: string) =>
    Math.min(
      isVoucherOrder(id) ? cashCreditVnd : availableCreditVnd,
      remainingByOrder.get(id) ?? 0,
    );
  const voucherOrder = isVoucherOrder(orderId);
  const creditMax = orderId ? creditCapFor(orderId) : 0;
  const parsedAmount = parseVnd(amount);
  // Advisory only: the server picks the real allocation and may refuse (422) if it moved.
  const preview =
    useCredit && creditMax > 0 && parsedAmount && parsedAmount > 0
      ? previewCreditSpend(
          voucherOrder ? [] : grants,
          cashCreditVnd,
          Math.min(parsedAmount, creditMax),
        )
      : null;
  const grantById = new Map(grants.map((grant) => [grant.id, grant]));
  const grantCreditVnd = Math.max(0, availableCreditVnd - cashCreditVnd);

  const pickOrder = (nextOrderId: string) => {
    setOrderId(nextOrderId);
    if (nextOrderId === '') {
      setUseCredit(false);
      return;
    }
    if (useCredit) {
      const max = creditCapFor(nextOrderId);
      if (max > 0) setAmount(String(max));
      else setUseCredit(false);
    }
  };
  const toggleCredit = (checked: boolean) => {
    setUseCredit(checked);
    if (checked && creditMax > 0) setAmount(String(creditMax));
    else if (!checked && selectedRemaining > 0) setAmount(String(selectedRemaining));
  };

  return (
    <BillingDialog
      title={t(correction ? 'form.payment.correctTitle' : 'form.payment.title')}
      submitLabel={t('form.payment.submit')}
      savedTitle={t(correction ? 'form.payment.correctSaved' : 'form.payment.saved')}
      invalidText={t(correction ? 'form.payment.correctInvalid' : 'form.payment.invalid')}
      disabled={!branch.branchId}
      mutation={useRecordPayment(customerId)}
      onClose={onClose}
      buildBody={() => {
        if (!branch.branchId) return null;
        const amountVnd = parseVnd(amount);
        if (!amountVnd || amountVnd > MAX_PAYMENT_VND) return null;
        if (useCredit) {
          if (!orderId || amountVnd > creditMax || creditMax <= 0) return null;
          return { branchId: branch.branchId, amountVnd, method: 'credit' as const, orderId };
        }
        return { branchId: branch.branchId, amountVnd, method, orderId: orderId || null };
      }}
    >
      {correction ? <Notice tone="info">{t('form.payment.correctHint')}</Notice> : null}
      <div className="flex flex-col gap-1">
        <label htmlFor={amountId} className="text-sm font-medium">
          {t('form.payment.amount')}
        </label>
        <Input
          id={amountId}
          inputMode="numeric"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </div>
      {useCredit ? null : (
        <SelectField
          label={t('form.payment.method')}
          value={method}
          onChange={(e) => setMethod(e.target.value as CustomerPayment['method'])}
        >
          {CUSTOMER_PAYMENT_METHODS.map((value) => (
            <option key={value} value={value}>
              {t(`payments.method.${value}`)}
            </option>
          ))}
        </SelectField>
      )}
      {correction ? null : (
        <SelectField
          label={t('form.payment.order')}
          value={orderId}
          onChange={(e) => pickOrder(e.target.value)}
        >
          <option value="">{t('form.payment.general')}</option>
          {orders.map((order) => (
            <option key={order.id} value={order.id}>
              {t('form.payment.orderOption', {
                no: orderNo(order.id),
                remaining: formatVnd(remainingByOrder.get(order.id) ?? 0),
              })}
            </option>
          ))}
        </SelectField>
      )}
      {!correction && availableCreditVnd > 0 && orders.length > 0 ? (
        <label className="flex min-h-11 items-start gap-3 rounded-control border border-line bg-surface-raised p-3 text-sm">
          <input
            type="checkbox"
            checked={useCredit}
            disabled={!orderId || creditMax <= 0}
            onChange={(e) => toggleCredit(e.target.checked)}
            className="mt-0.5 size-4 shrink-0 accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          />
          <span className="flex min-w-0 flex-col gap-1">
            <span className="font-medium">
              {t('form.payment.useCredit', { amount: formatVnd(availableCreditVnd) })}
            </span>
            <span className="text-ink-muted">
              {orderId && creditMax > 0
                ? t('form.payment.creditHint', { amount: formatVnd(creditMax) })
                : voucherOrder
                  ? t('form.payment.creditVoucherOnly')
                  : t('form.payment.creditPickOrder')}
            </span>
            {preview && preview.lines.length > 0 ? (
              <ul className="flex flex-col gap-0.5">
                {preview.lines.map((line) => {
                  const expiresOn =
                    line.grantId === null ? null : (grantById.get(line.grantId)?.expiresOn ?? null);
                  const amountText = formatVnd(line.amountVnd);
                  return (
                    <li key={line.grantId ?? 'cash'}>
                      {line.grantId === null
                        ? t('form.payment.creditFromCash', { amount: amountText })
                        : expiresOn === null
                          ? t('form.payment.creditFromGrantNoExpiry', { amount: amountText })
                          : t('form.payment.creditFromGrant', {
                              date: grantDay(expiresOn),
                              amount: amountText,
                            })}
                    </li>
                  );
                })}
              </ul>
            ) : null}
            <span className="text-xs text-ink-muted">
              {t('form.payment.creditSources', {
                cash: formatVnd(cashCreditVnd),
                grant: formatVnd(grantCreditVnd),
              })}
            </span>
          </span>
        </label>
      ) : null}
      <BranchField choice={branch} />
    </BillingDialog>
  );
}
