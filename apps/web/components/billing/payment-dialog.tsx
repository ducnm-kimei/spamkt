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
import { orderNo, type CustomerOrder, type CustomerPayment } from '@/lib/billing/model';
import { parseVnd, useRecordPayment } from '@/lib/billing/mutations';
import { formatVnd } from '@/lib/booking/services';

export function PaymentDialog({
  customerId,
  orders,
  orderId: initialOrderId,
  suggestedVnd,
  availableCreditVnd,
  remainingByOrder,
  onClose,
}: Readonly<{
  customerId: string;
  /** Active orders that still have a balance. */
  orders: readonly CustomerOrder[];
  /** Null for a general payment. */
  orderId: string | null;
  suggestedVnd: number;
  /** Cash collected but not yet allocated to active orders. */
  availableCreditVnd: number;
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
  const creditMax = Math.min(availableCreditVnd, selectedRemaining);

  const pickOrder = (nextOrderId: string) => {
    setOrderId(nextOrderId);
    if (nextOrderId === '') {
      setUseCredit(false);
      return;
    }
    if (useCredit) {
      const max = Math.min(availableCreditVnd, remainingByOrder.get(nextOrderId) ?? 0);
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
      title={t('form.payment.title')}
      submitLabel={t('form.payment.submit')}
      savedTitle={t('form.payment.saved')}
      invalidText={t('form.payment.invalid')}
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
      {availableCreditVnd > 0 && orders.length > 0 ? (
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
                : t('form.payment.creditPickOrder')}
            </span>
          </span>
        </label>
      ) : null}
      <BranchField choice={branch} />
    </BillingDialog>
  );
}
