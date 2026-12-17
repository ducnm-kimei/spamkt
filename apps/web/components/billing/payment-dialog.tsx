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
  onClose,
}: Readonly<{
  customerId: string;
  orders: readonly CustomerOrder[];
  /** Null for a general payment. */
  orderId: string | null;
  suggestedVnd: number;
  onClose: () => void;
}>) {
  const t = useTranslations('customers.billing');
  const amountId = useId();
  const active = orders.filter((order) => order.status === 'active');
  const [orderId, setOrderId] = useState(initialOrderId ?? '');
  const [amount, setAmount] = useState(suggestedVnd > 0 ? String(suggestedVnd) : '');
  const [method, setMethod] = useState<CustomerPayment['method']>('cash');
  const branch = useBranchChoice(active.find((o) => o.id === initialOrderId)?.branchId);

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
        const amountVnd = parseVnd(amount);
        if (!branch.branchId || !amountVnd || amountVnd > MAX_PAYMENT_VND) return null;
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
      <SelectField
        label={t('form.payment.order')}
        value={orderId}
        onChange={(e) => setOrderId(e.target.value)}
      >
        <option value="">{t('form.payment.general')}</option>
        {active.map((order) => (
          <option key={order.id} value={order.id}>
            {t('form.payment.orderOption', {
              no: orderNo(order.id),
              total: formatVnd(order.totalVnd),
            })}
          </option>
        ))}
      </SelectField>
      <BranchField choice={branch} />
    </BillingDialog>
  );
}
